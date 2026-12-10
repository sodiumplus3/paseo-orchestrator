import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import type { Agent, Config, ManagedProject, Model, ObservedProject } from "./config.ts";
import type { PaseoApi, Session, Usage } from "./paseo.ts";
import type { Store } from "./store.ts";
import { needsRefresh, publishAdmission } from "./admission.ts";
import { command } from "./command.ts";
import { Notifier, severities } from "./notifier.ts";
import type { Severity } from "./notifier.ts";

export type Desired = "running" | "paused" | "stopped";
export interface Job {
  project: string;
  role: string;
  id: string;
  task?: string;
  parent?: string;
  epoch: string;
  session?: string;
  previous?: string;
  model?: Model;
  op?: { type: "create" | "send"; marker: string; acknowledged: boolean };
  attempts: number;
  finished?: boolean;
  interrupted?: boolean;
  heartbeatIntent?: boolean;
  heartbeatCheckedAt?: number;
  due: number;
  phase: string;
}
export function newJob(project: string, role: string, task?: string, parent?: string): Job {
  return { project, role, task, parent, id: randomUUID(), epoch: randomUUID(), attempts: 0, due: 0, phase: "queued" };
}
const key = (job: Job) => "job/" + job.project + "/" + job.id;
export const save = (store: Store, job: Job) => store.set(key(job), job);
export const jobs = (store: Store, project: string) => store.entries<Job>("job/" + project + "/").map(([, job]) => job);
export const main = (job: Job) => !job.parent;
const modelKey = (m: Model) => m.provider + "/" + m.model;
const terminal = (status: string) => ["closed", "error", "failed", "crashed"].includes(status);
const limitText = /^(?:error:\s*)?(?:you(?:['’]ve| have) (?:hit|reached) (?:your|the) .*limit|(?:api error:\s*)?429\b|(?:usage|rate)[_ ]limit[_ ](?:reached|exceeded)|insufficient_quota\b)/im;
const limitedAfter = (items: Awaited<ReturnType<PaseoApi["logs"]>>, index: number) =>
  index >= 0 && items.slice(index + 1).some(item => (item.type === "error" || item.type === "assistant_message")
    && limitText.test(item.message ?? item.text ?? ""));

export function quota(usage: Usage[], model: Model, now: number, maxAge: number) {
  if (!model.quotaWindows.length) return { known: true, blocked: false, until: now };
  const reports = usage.filter(u => u.source === (model.quotaSource ?? model.provider));
  const report = reports[0];
  if (reports.length !== 1 || !report.available || !Number.isFinite(report.sampledAt) || report.sampledAt < now - maxAge) {
    return { known: false, blocked: true, until: now };
  }
  const windows = model.quotaWindows.map(id => report.windows.find(w => w.id === id));
  if (windows.some(window => !window || !Number.isFinite(window.used))) return { known: false, blocked: true, until: now };
  const exhausted = windows.filter(window => window && window.used >= 100);
  return {
    known: true, blocked: exhausted.length > 0,
    until: Math.max(now, ...exhausted.map(w => w && Number.isFinite(w.reset) ? w.reset : now)),
  };
}

export class Reconciler {
  config: Config;
  store: Store;
  api: PaseoApi;
  log: (msg: string) => void;
  delegationCommand?: string;
  lastUsageRefresh = -Infinity;
  runningCommands = new Set<string>();
  constructor(config: Config, store: Store, api: PaseoApi, log: (msg: string) => void) {
    this.config = config; this.store = store; this.api = api; this.log = log;
  }
  desired(project: string, p: ManagedProject) {
    return this.store.get<Desired>("desired/" + project) ?? (p.enabled ? "running" : "stopped");
  }
  phase(job: Job, phase: string) {
    if (job.phase !== phase) {
      this.log(job.project + "/" + job.role + " " + job.id + " " + phase);
      if (["retry limit reached", "awaiting launch receipt", "awaiting turn receipt", "missing session",
        "session ownership conflict", "guarded gateway unavailable"].includes(phase)) {
        this.notice(job.project, job.epoch + ":" + phase.replaceAll(" ", "-"), "critical",
          job.project + "/" + job.role + " " + phase);
      }
    }
    job.phase = phase;
    save(this.store, job);
  }
  notice(project: string, key: string, severity: Severity, text: string) {
    const p = this.config.projects[project];
    new Notifier(this.store, p.root).enqueue(project, p.notifications, { key, severity, text });
  }
  async validate() {
    const catalog = new Map<string, Awaited<ReturnType<PaseoApi["catalog"]>>>();
    const unavailable = new Set<string>();
    for (const p of Object.values(this.config.projects)) if (p.kind === "managed") {
      for (const a of Object.values(p.agents)) for (const m of a.models) {
        if (!(await this.usable(catalog, m))) unavailable.add(m.provider);
      }
    }
    return [...unavailable];
  }
  async usable(catalog: Map<string, Awaited<ReturnType<PaseoApi["catalog"]>>>, model: Model) {
    if (!this.api.supportsMode(model.provider, model.mode)) throw Error("Unsupported mode for " + modelKey(model));
    if (!catalog.has(model.provider)) catalog.set(model.provider, await this.api.catalog(model.provider));
    const entry = catalog.get(model.provider)!;
    if (!entry.available) return false;
    if (!entry.models.get(model.model)?.includes(model.thinking)) {
      throw Error("Invalid model or thinking option for " + modelKey(model));
    }
    return true;
  }
  async tick(now = Date.now()) {
    const began = Date.now();
    const clock = () => now + (Date.now() - began);
    const catalog = new Map<string, Awaited<ReturnType<PaseoApi["catalog"]>>>();
    let usage: Promise<Usage[]> | undefined;
    const getUsage = () => usage ??= this.api.usage().catch(() => []);
    const quotaMaxAge = this.config.quotaMaxAgeSeconds * 1000;
    const admissionSources = [...new Set(Object.values(this.config.projects).flatMap(p =>
      p.kind === "observe" ? (p.admission ? p.quotaSources : []) :
        Object.values(p.agents).flatMap(a => a.models.filter(m => m.quotaWindows.length)
          .map(m => m.quotaSource ?? m.provider))))];
    const getAdmissionUsage = async () => {
      const reports = await getUsage();
      const checkedAt = clock();
      if (checkedAt - this.lastUsageRefresh >= 180_000 &&
          needsRefresh(reports, admissionSources, checkedAt, Math.min(300_000, quotaMaxAge))) {
        this.lastUsageRefresh = checkedAt;
        usage = this.api.usage(true).catch(() => reports);
        return usage;
      }
      return reports;
    };
    let pending: Promise<Awaited<ReturnType<PaseoApi["pending"]>>> | undefined;
    const getPending = () => pending ??= this.api.pending();
    for (const [name, p] of Object.entries(this.config.projects)) {
      try {
        if (p.kind === "observe") {
          const desiredState = () => this.store.get<Desired>("desired/" + name) ?? (p.enabled ? "running" : "stopped");
          const desired = desiredState();
          if (desired !== "running") {
            publishAdmission(p, desired, [], now, quotaMaxAge);
            this.store.set("status/" + name, { phase: desired, at: now });
            continue;
          }
          const [agentResults, scheduleResults, quotaResults] = await Promise.all([
            Promise.allSettled(p.labels.map(label => this.api.agents(p.root, label))),
            Promise.allSettled(p.schedules.map(id => this.api.schedule(id))),
            p.admission ? getAdmissionUsage() : p.quotaSources.length ? getUsage() : Promise.resolve([]),
          ]);
          let quotaAdmission: boolean | undefined;
          if (p.admission) {
            const history = this.store.get<Usage[][]>("usageHistory") ?? [];
            const seen = new Set(history.at(-1)?.map(r => r.source + ":" + r.sampledAt));
            if (quotaResults.some(r => r.available && !seen.has(r.source + ":" + r.sampledAt))) {
              this.store.set("usageHistory", [...history.slice(-11), quotaResults]);
            }
            quotaAdmission = publishAdmission(p, desiredState(), quotaResults, clock(), quotaMaxAge, history);
            if (quotaAdmission && desiredState() === "running") this.runCommand(name, p, clock());
          }
          const sessions = [...new Map(agentResults.flatMap(r => r.status === "fulfilled" ?
            r.value.map(s => [s.id, s] as const) : [])).values()];
          const schedules = scheduleResults.map((r, i) => r.status === "fulfilled" ? r.value :
            { id: p.schedules[i], status: "unknown" });
          const quota = p.quotaSources.map(source => {
            const matches = quotaResults.filter(report => report.source === source);
            return matches.length === 1 ? matches[0] : { source, available: false };
          });
          for (const report of quota) {
            const threshold = p.admission?.usedPct ?? 100;
            const status = !report.available ? "unknown" : "windows" in report &&
              report.windows.some(w => ["five_hour", "weekly"].includes(w.id) && w.used >= threshold) ? "limited" : "available";
            const key = "quotaStatus/" + name + "/" + report.source;
            const previous = this.store.get<string>(key);
            if (previous !== status) {
              this.store.set(key, status);
              if (previous !== undefined) this.notice(name, "quota:" + report.source + ":" + now,
                status === "available" ? "info" : "warning", name + " " + report.source + " quota " + status);
            }
          }
          const unknownLabels = p.labels.filter((_, i) => agentResults[i].status === "rejected");
          this.store.set("status/" + name, { phase: "observing", at: now, sessions, schedules, quota, unknownLabels,
            quotaAdmission });
          continue;
        }
        const desired = this.desired(name, p);
        const current = jobs(this.store, name);
        if (desired === "running" && (p.cadence !== "periodic" || p.heartbeat) && !current.some(main)) {
          const job = newJob(name, p.entrypoint);
          this.store.atomic(() => {
            if (!jobs(this.store, name).some(main)) save(this.store, job);
          });
        }
        for (const job of jobs(this.store, name)) {
          try {
            await this.reconcile(job, p, now, getAdmissionUsage, getPending, catalog);
          } catch (e) {
            this.phase(job, e instanceof Error ? e.message : "reconcile failed");
          }
        }
        this.store.set("status/" + name, { phase: desired, at: now });
      } catch (e) {
        const previous = this.store.get<{phase: string}>("status/" + name);
        const phase = e instanceof Error ? e.message : "reconcile failed";
        if (previous?.phase !== phase) this.log(name + " " + phase);
        this.store.set("status/" + name, { phase, at: now });
      } finally {
        const notifier = new Notifier(this.store, p.root);
        if (p.healthProbe && p.notifications?.enabled) {
          try {
            const result = await command(p.healthProbe, {}, p.root, 5_000);
            if (result.code === 0) {
              const alerts: unknown = JSON.parse(result.output);
              const key = "healthProbeInitialized/" + name;
              const initialized = this.store.get<boolean>(key);
              if (!initialized) this.store.set(key, true);
              if (Array.isArray(alerts)) for (const alert of alerts.slice(0, 12)) {
                if (!alert || typeof alert.key !== "string" || !/^[\w.:-]{1,180}$/.test(alert.key) ||
                    typeof alert.text !== "string" || Buffer.byteLength(alert.text) > 2048 ||
                    !severities.includes(alert.severity)) continue;
                const baseline = "healthProbeBaseline/" + name + "/" + alert.key;
                if (!initialized) this.store.set(baseline, true);
                else if (!this.store.get(baseline)) notifier.enqueue(name, p.notifications, alert);
              }
            }
          } catch {
            // Health probe data must not interrupt reconciliation.
          }
        }
        await notifier.drain(name, p.notifications);
      }
    }
  }

  runCommand(name: string, p: ObservedProject, now: number) {
    const runner = p.admission?.runner;
    const record = "runner/" + name;
    const previous = this.store.get<{ next: number; code?: number | null }>(record);
    if (!runner || this.runningCommands.has(name) || (previous?.next ?? 0) > now) return;
    const [exe, ...args] = runner.argv;
    const next = now + runner.intervalSeconds * 1000;
    this.store.set(record, { next, started: now });
    this.runningCommands.add(name);
    const child = spawn(exe, args, { cwd: p.root, detached: true, stdio: "ignore" });
    const ended = (code: number | null) => {
      this.runningCommands.delete(name);
      try { this.store.set(record, { next, started: now, finished: Date.now(), code }); }
      catch { return; } // the supervisor may already have closed its store
      if (code !== 0) {
        this.log(name + " guarded command failed (" + String(code) + ")");
        this.notice(name, "runner-failed:" + Math.floor(now / 3_600_000), "critical", name + " guarded runner failed");
      } else if (previous?.code !== undefined && previous.code !== 0) {
        this.notice(name, "runner-recovered:" + now, "info", name + " guarded runner recovered");
      }
    };
    child.once("error", () => ended(null));
    child.once("exit", ended);
    child.unref();
  }
  async reconcile(job: Job, p: ManagedProject, now: number, getUsage: () => Promise<Usage[]>,
    getPending: PaseoApi["pending"], catalog: Map<string, Awaited<ReturnType<PaseoApi["catalog"]>>>) {
    const a = Object.hasOwn(p.agents, job.role) ? p.agents[job.role] : undefined;
    if (job.finished && this.desired(job.project, p) !== "stopped") return;
    const current = (job.session || job.op)
      ? await this.api.agents(p.root, "orchestrator_job=" + job.epoch, true) : [];
    if (current.length > 1 || (job.session && current.some(s => s.id !== job.session))) {
      return this.phase(job, "session ownership conflict");
    }
    const session = current[0];
    if (session && !job.session) { job.session = session.id; save(this.store, job); }
    const desired = this.desired(job.project, p);
    const heartbeat = main(job) ? p.heartbeat : undefined;
    if (heartbeat && session && desired !== "running") await this.disarm(job, session);
    if (desired === "stopped") {
      if (session && !session.archived && (session.status === "running" || session.status === "waiting")) {
        job.interrupted = true;
        save(this.store, job);
        await this.api.stop(session.id);
      }
      return this.phase(job, "stopped");
    }
    if (desired === "paused") return this.phase(job, "paused (draining)");
    if (!a) return this.phase(job, "role removed from configuration");
    if (session && !session.archived && !terminal(session.status)) {
      const pending = await getPending();
      const relevant = pending.filter(request => request.agentId === session.id);
      if (relevant.length) {
        const exact = job.model && await this.matches(session.id, job.model);
        for (const request of relevant) {
          if (this.desired(job.project, p) !== "running") return;
          const rule = exact && request.request && a.permissions.rules.find(rule => isDeepStrictEqual(rule.request, request.request));
          const decision = rule ? rule.decision : a.permissions.default;
          if (decision !== "wait") await this.api.permission(request, decision === "allow");
          else this.notice(job.project, "approval:" + request.requestId, "warning",
            job.project + "/" + job.role + " requires an approval in Paseo (" + session.id + ")");
        }
        return this.phase(job, "permission pending");
      }
    }
    if (!session && job.op?.type === "create") return this.phase(job, "awaiting launch receipt");
    if (!session && job.session) return this.phase(job, "missing session");
    if (session?.status === "running" && !session.archived) {
      if (a.stallSeconds && now >= session.updatedAt + a.stallSeconds * 1000) {
        if (this.desired(job.project, p) !== "running") return;
        job.interrupted = true;
        save(this.store, job);
        await this.api.stop(session.id);
        return this.phase(job, "interrupting stalled turn");
      }
      return this.phase(job, "running");
    }
    if (session && !session.archived && !terminal(session.status) && session.status !== "idle") {
      return this.phase(job, "waiting for Paseo status " + session.status);
    }
    if (session && job.op) {
      const timeline = await this.api.logs(session.id);
      const markerIndex = timeline.findIndex(item => item.type === "user_message" && item.text?.startsWith(job.op!.marker + "\n"));
      const limited = limitedAfter(timeline, markerIndex);
      if (!job.op.acknowledged && markerIndex === -1 && !session.archived && !terminal(session.status)) {
        return this.phase(job, "awaiting turn receipt");
      }
      const invalid = !session.archived && !terminal(session.status) && job.model && !(await this.matches(session.id, job.model));
      if (limited || terminal(session.status) || session.archived || job.interrupted || invalid) {
        if (limited && job.model) {
          this.notice(job.project, "limit:" + job.op.marker.match(/[a-f0-9-]{36}/)?.[0], "warning",
            job.project + "/" + job.role + " hit the " + job.model.provider + " limit");
          // A textual error rarely identifies a reliable quota bucket. Wait on that provider.
          this.store.set("cooldown/" + (job.model.quotaSource ?? job.model.provider), now + a.retrySeconds * 1000);
        } else {
          if (["error", "failed", "crashed"].includes(session.status)) {
            this.notice(job.project, "stopped:" + job.op.marker.match(/[a-f0-9-]{36}/)?.[0], "warning",
              job.project + "/" + job.role + " stopped unexpectedly");
          }
          job.due = now + Math.min(3600, a.retrySeconds * 2 ** Math.min(job.attempts, 6)) * 1000;
          job.attempts += 1;
        }
        job.op = undefined;
        job.interrupted = false;
        save(this.store, job);
      } else {
        job.op = undefined;
        job.attempts = 0;
        job.due = session.updatedAt + a.idleSeconds * 1000;
        if (!main(job) || (p.cadence !== "continuous" && !heartbeat)) job.finished = true;
        return this.phase(job, job.finished ? "complete" : "idle grace");
      }
    }
    if (heartbeat && session && !job.op && !session.archived && job.heartbeatCheckedAt !== session.updatedAt) {
      const timeline = await this.api.logs(session.id);
      const newestUser = timeline.map(item => item.type).lastIndexOf("user_message");
      const scheduled = timeline[newestUser]?.text?.includes("[orchestrator-heartbeat " + job.id + "]");
      if (scheduled && limitedAfter(timeline, newestUser) && job.model) {
        this.store.set("cooldown/" + (job.model.quotaSource ?? job.model.provider), now + a.retrySeconds * 1000);
      }
      job.heartbeatCheckedAt = session.updatedAt;
      save(this.store, job);
    }
    if (job.attempts >= a.maxAttempts) return this.phase(job, "retry limit reached");
    if (now < job.due || (session?.status === "idle" && now < session.updatedAt + a.idleSeconds * 1000)) {
      return this.phase(job, "waiting before next turn");
    }
    const available: Model[] = [];
    for (const model of a.models) {
      if (!(await this.usable(catalog, model))) continue;
      if ((this.store.get<number>("cooldown/" + (model.quotaSource ?? model.provider)) ?? 0) > now) continue;
      const result = quota(model.quotaWindows.length ? await getUsage() : [], model, now, this.config.quotaMaxAgeSeconds * 1000);
      if (!result.blocked) available.push(model);
    }
    if (!available.length) {
      if (heartbeat && session) await this.disarm(job, session);
      return this.phase(job, "waiting for available model or quota");
    }
    const model = available.find(m => job.model && isDeepStrictEqual(m, job.model)) ?? available[0];
    if (p.gateway && (await command(p.gateway, { operation: "probe" }, p.root, 10_000)).code !== 0) {
      return this.phase(job, "guarded gateway unavailable");
    }
    let replace = !session || session.archived || terminal(session.status);
    if (session && !replace) {
      const actual = await this.api.inspect(session.id);
      if (actual.pendingCount) return this.phase(job, "permission pending");
      replace = actual.provider !== model.provider || actual.model !== model.model ||
        actual.thinking !== model.thinking || actual.mode !== model.mode;
    }
    if (this.desired(job.project, p) !== "running") return;
    if (heartbeat && session && !replace) {
      const name = "orchestrator-" + job.epoch;
      const schedules = await this.api.heartbeats(session.id, name);
      if (schedules.length > 1) return this.phase(job, "heartbeat ownership conflict");
      if (schedules[0]?.status === "active") {
        job.heartbeatIntent = false;
        return this.phase(job, "heartbeat armed");
      }
      if (schedules.length || job.heartbeatIntent) return this.phase(job, "awaiting heartbeat or operator action");
      if (this.desired(job.project, p) !== "running") return;
      job.heartbeatIntent = true;
      this.phase(job, "heartbeat requested");
      await this.api.createHeartbeat(session.id, name, heartbeat.cron, heartbeat.timezone,
        "[orchestrator-heartbeat " + job.id + "]\nContinue the scheduled work from your latest checkpoint.");
      return;
    }
    if (heartbeat && session) await this.disarm(job, session);
    if (replace && session && !session.archived) {
      const live = (await this.api.agents(p.root, "orchestrator_job=" + job.epoch))[0];
      if (live && live.status !== "idle" && !terminal(live.status)) return this.phase(job, "waiting for session to settle");
      await this.api.archive(session.id);
    }
    if (!replace && session) {
      const live = (await this.api.agents(p.root, "orchestrator_job=" + job.epoch))[0];
      if (!live || live.status !== "idle" || live.updatedAt !== session.updatedAt) return this.phase(job, "waiting for session to settle");
    }
    if (this.desired(job.project, p) !== "running") return;
    if (replace && session) {
      job.previous = session.id;
      job.session = undefined;
      job.epoch = randomUUID();
      job.heartbeatIntent = false;
      job.heartbeatCheckedAt = undefined;
    }
    const marker = "[orchestrator-turn " + randomUUID() + "]";
    const recovered = job.phase === "waiting for available model or quota" || job.attempts > 0;
    const prompt = [marker,
      ...(replace ? [a.prompt, job.previous ? "Previous Paseo session: " + job.previous : "Start the assigned work.",
        a.checkpoint ? "Read the project checkpoint at " + a.checkpoint.replaceAll("{job}", job.id) +
          " if present. Keep it current without secrets." : "",
        this.delegationCommand ? "Managed delegation: " + this.delegationCommand + " delegate --project " +
          job.project + " --role ROLE --key UNIQUE_KEY --task-file PATH. Use status to find worker session IDs." : "",
        "Save evidence and next steps before ending the turn."] :
        ["Continue from the last checkpoint and the latest human direction in this session."]),
      job.task && (replace || (main(job) && p.cadence !== "continuous")) ? "Assigned task:\n" + job.task : "",
      "Managed job: " + job.id,
    ].filter(Boolean).join("\n");
    job.op = { type: replace ? "create" : "send", marker, acknowledged: false };
    const previousModel = job.model;
    job.model = model;
    this.phase(job, replace ? "launch requested" : "turn requested");
    if (p.gateway) {
      const result = await command(p.gateway, { operation: job.op.type, model, epoch: job.epoch, id: session?.id,
        role: job.role, title: job.project + " / " + job.role, prompt }, p.root, 60_000);
      if (result.code === 75) {
        job.op = undefined;
        job.model = previousModel;
        job.due = now + a.retrySeconds * 1000;
        return this.phase(job, "guarded gateway deferred");
      }
      if (result.code !== 0) throw Error("Guarded gateway response unavailable");
    } else if (replace) await this.api.create(p.root, model, job.epoch, job.project + " / " + job.role, prompt);
    else if (session) await this.api.send(session.id, prompt);
    if (previousModel && modelKey(previousModel) !== modelKey(model)) {
      this.notice(job.project, "switch:" + job.epoch, "warning", job.project + "/" + job.role + " switched from " +
        modelKey(previousModel) + " to " + modelKey(model));
    }
    job.op.acknowledged = true;
    save(this.store, job);
    if (recovered) {
      this.notice(job.project, "recovered:" + marker.match(/[a-f0-9-]{36}/)?.[0], "info",
        job.project + "/" + job.role + " recovered and resumed");
    }
  }

  async matches(id: string, model: Model) {
    const actual = await this.api.inspect(id);
    return actual.provider === model.provider && actual.model === model.model &&
      actual.thinking === model.thinking && actual.mode === model.mode;
  }

  async disarm(job: Job, session: Session) {
    const schedules = await this.api.heartbeats(session.id, "orchestrator-" + job.epoch);
    if (schedules.length > 1) throw Error("heartbeat ownership conflict");
    if (schedules[0]) {
      await this.api.deleteHeartbeat(session.id, schedules[0].id);
      job.heartbeatIntent = false;
      save(this.store, job);
    }
  }
}
