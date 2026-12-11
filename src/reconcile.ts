import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Config, ManagedProject, Model } from "./config.ts";
import type { PaseoApi, LogItem, Session, Usage } from "./paseo.ts";
import type { Store } from "./store.ts";
import { needsRefresh } from "./quota.ts";
import { Notifier } from "./notifier.ts";
import type { Severity } from "./notifier.ts";

export type Desired = "running" | "paused" | "stopped";
export interface Job {
  project: string;
  role: string;
  id: string;
  task?: string;
  parent?: string;
  parentJob?: string;
  epoch: string;
  session?: string;
  previous?: string;
  startedAt?: number;
  model?: Model;
  op?: { type: "create" | "send"; marker: string; acknowledged: boolean };
  attempts: number;
  finished?: boolean;
  interrupted?: boolean;
  heartbeatIntent?: boolean;
  heartbeatCheckedAt?: number;
  named?: string;
  due: number;
  phase: string;
}
export function newJob(project: string, role: string, task?: string, parent?: string, parentJob?: string): Job {
  return { project, role, task, parent, parentJob, id: randomUUID(), epoch: randomUUID(), attempts: 0, due: 0, phase: "queued" };
}
const key = (job: Job) => "job/" + job.project + "/" + job.id;
export const save = (store: Store, job: Job) => store.set(key(job), job);
export const jobs = (store: Store, project: string) => store.entries<Job>("job/" + project + "/").map(([, job]) => job);
export const main = (job: Job) => !job.parent;
// Shown in Paseo for the agent and its workspace: the role, plus the task's first line for delegated work.
export function title(job: Job) {
  const subject = job.task?.split("\n").map(line => line.replace(/^[#\s>*-]+/, "")
    .replace(/^task\s*(\([^)]*\))?\s*[:：-]\s*/i, "").trim()).find(Boolean);
  const text = subject ? job.role + ": " + subject : job.project + " " + job.role;
  return [...text].length > 60 ? [...text].slice(0, 59).join("") + "…" : text;
}
const modelKey = (m: Model) => m.provider + "/" + m.model;
const cooldownScope = (m: Model) => (m.quotaSource ?? m.provider) +
  (m.quotaWindows.length ? "/" + [...m.quotaWindows].sort().join(",") : "");
const terminal = (status: string) => ["closed", "error", "failed", "crashed"].includes(status);
const limitText = /^(?:\[[\w ]*error\]\s*)?(?:error:\s*)?(?:you(?:['’]ve| have) (?:hit|reached) (?:your|the) .*limit|(?:api error:\s*)?429\b|(?:usage|rate)[_ ]limit[_ ](?:reached|exceeded)|insufficient_quota\b)/im;
// A long turn pushes its opening message out of the fetched tail (index -1): the whole tail then belongs to that turn
// unless a later user message is in it.
const limitedAfter = (items: Awaited<ReturnType<PaseoApi["logs"]>>, index: number) =>
  items.slice((index >= 0 ? index : items.map(item => item.type).lastIndexOf("user_message")) + 1).some(item => (item.type === "error" || item.type === "assistant_message")
    && limitText.test(item.message ?? item.text ?? ""));

// Extract a bounded handoff summary from the previous session's recent timeline so a replacement session can
// continue mid-turn work and see recent human/delegation messages instead of starting blind.
export function handoffExcerpt(items: LogItem[], maxChars = 2400): string {
  const entries: string[] = [];
  for (const item of items) {
    const raw = (item.message ?? item.text ?? "").trim();
    if (!raw) continue;
    let label: string | undefined;
    if (item.type === "user_message") {
      if (raw.startsWith("[orchestrator-turn ") || raw.startsWith("[orchestrator-heartbeat ")) continue;
      label = "user";
    } else if (item.type === "assistant_message") {
      if (limitText.test(raw)) continue;
      label = "assistant";
    } else if (item.type === "reasoning") {
      label = "reasoning";
    } else if (item.type === "error") {
      if (limitText.test(raw)) continue;
      label = "error";
    }
    if (!label) continue;
    const single = raw.replace(/\s+/g, " ");
    const clipped = single.length > 480 ? single.slice(0, 479) + "…" : single;
    entries.push("- [" + label + "] " + clipped);
  }
  const picked: string[] = [];
  let total = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = entries[i];
    if (picked.length && total + line.length + 1 > maxChars) break;
    picked.push(line);
    total += line.length + 1;
    if (total >= maxChars) break;
  }
  return picked.reverse().join("\n");
}

export function quota(usage: Usage[], model: Model, now: number, maxAge: number, limitPct = 100) {
  if (!model.quotaWindows.length) return { known: true, blocked: false, until: now };
  const reports = usage.filter(u => u.source === (model.quotaSource ?? model.provider));
  const report = reports[0];
  if (reports.length !== 1 || !report.available || !Number.isFinite(report.sampledAt) || report.sampledAt < now - maxAge) {
    return { known: false, blocked: true, until: now };
  }
  const windows = model.quotaWindows.map(id => report.windows.find(w => w.id === id));
  if (windows.some(window => !window || !Number.isFinite(window.used))) return { known: false, blocked: true, until: now };
  const exhausted = windows.filter(window => window && window.used >= limitPct);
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
        "session ownership conflict"].includes(phase)) {
        this.notice(job.project, job.epoch + ":" + phase.replaceAll(" ", "-"), "critical",
          job.project + "/" + job.role + " " + phase);
      }
    }
    job.phase = phase;
    save(this.store, job);
  }
  // Severity policy: info = handled automatically (limit hit, model switch, recovery, a failed turn that is retried);
  // warning = a person may want to look (approval left waiting); critical = the job is stuck until someone acts.
  notice(project: string, key: string, severity: Severity, text: string) {
    const p = this.config.projects[project];
    new Notifier(this.store, p.root).enqueue(project, p.notifications, { key, severity, text });
  }
  async validate() {
    const catalog = new Map<string, Awaited<ReturnType<PaseoApi["catalog"]>>>();
    const unavailable = new Set<string>();
    for (const p of Object.values(this.config.projects)) {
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
    const quotaSources = [...new Set(Object.values(this.config.projects).flatMap(p =>
      Object.values(p.agents).flatMap(a => a.models.filter(m => m.quotaWindows.length)
        .map(m => m.quotaSource ?? m.provider))))];
    const getAdmissionUsage = async () => {
      const reports = await getUsage();
      const checkedAt = clock();
      if (checkedAt - this.lastUsageRefresh >= 180_000 &&
          needsRefresh(reports, quotaSources, checkedAt, Math.min(300_000, quotaMaxAge))) {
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
        const desired = this.desired(name, p);
        const current = jobs(this.store, name);
        if (desired === "running" && (p.cadence !== "periodic" || p.heartbeat) && !current.some(main)) {
          const job = newJob(name, p.entrypoint);
          this.store.atomic(() => {
            if (!jobs(this.store, name).some(main)) save(this.store, job);
          });
        }
        for (const job of jobs(this.store, name).sort((a, b) => Number(main(b)) - Number(main(a)))) {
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
        await notifier.drain(name, p.notifications);
      }
    }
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
    if (session && !job.session) { job.session = session.id; job.startedAt ??= now; save(this.store, job); }
    if (session?.workspaceId && !session.archived && job.named !== session.id + ":" + title(job)) {
      // Paseo names a new workspace after the branch, which makes every session look alike.
      job.named = session.id + ":" + title(job);
      save(this.store, job);
      await this.api.renameWorkspace(session.workspaceId, title(job)).catch(() => {});
    }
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
      // Settings that drifted during a finished turn are corrected before the next turn by replacing the session.
      if (limited || terminal(session.status) || session.archived || job.interrupted) {
        if (limited && job.model) {
          this.notice(job.project, "limit:" + job.op.marker.match(/[a-f0-9-]{36}/)?.[0], "info",
            job.project + "/" + job.role + " hit the " + job.model.provider + " limit");
          // A textual error rarely identifies a reliable quota bucket. Wait on the exhausted windows of this model
          // when the usage report shows them, otherwise cool down this model's quota bucket for the retry interval.
          this.coolDown(job.model, await getUsage(), now, a.retrySeconds);
        } else {
          if (["error", "failed", "crashed"].includes(session.status)) {
            this.notice(job.project, "stopped:" + job.op.marker.match(/[a-f0-9-]{36}/)?.[0], "info",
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
        if (job.finished && (job.parent || job.parentJob) && this.desired(job.project, p) === "running") {
          // Resolve to the parent job's current live session so model switches on the parent do not drop notifications.
          const projectJobs = jobs(this.store, job.project);
          const parentRecord = (job.parentJob ? projectJobs.find(j => j.id === job.parentJob) : undefined)
            ?? projectJobs.find(j => j.session === job.parent)
            ?? projectJobs.find(j => j.previous === job.parent)
            ?? projectJobs.find(main);
          const target = (parentRecord && !parentRecord.finished ? parentRecord.session : undefined) ?? job.parent;
          if (target) {
            await this.api.send(target, "[orchestrator] Delegated " + job.role + " job " + job.id + " finished (session " +
              session.id + ")." + (a.checkpoint ? " Result: " + a.checkpoint.replaceAll("{job}", job.id) : "")).catch(() => {});
          }
        }
        return this.phase(job, job.finished ? "complete" : "idle grace");
      }
    }
    if (heartbeat && session && !job.op && !session.archived && job.heartbeatCheckedAt !== session.updatedAt) {
      const timeline = await this.api.logs(session.id);
      const newestUser = timeline.map(item => item.type).lastIndexOf("user_message");
      const scheduled = timeline[newestUser]?.text?.includes("[orchestrator-heartbeat " + job.id + "]");
      if (scheduled && limitedAfter(timeline, newestUser) && job.model) {
        this.store.set("cooldown/" + cooldownScope(job.model), now + a.retrySeconds * 1000);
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
      if (this.isCooledDown(model, now)) continue;
      const result = quota(model.quotaWindows.length ? await getUsage() : [], model, now, this.config.quotaMaxAgeSeconds * 1000,
        a.quotaLimitPct);
      if (!result.blocked) available.push(model);
    }
    if (!available.length) {
      if (heartbeat && session) await this.disarm(job, session);
      return this.phase(job, "waiting for available model or quota");
    }
    // Prefer the highest-priority available candidate, but keep a healthy idle session on its current available model
    // until switchBackSeconds has elapsed so frequent quota recoveries do not churn conversation context every turn.
    let model = available[0];
    let replace = !session || session.archived || terminal(session.status);
    if (session && !replace) {
      const actual = await this.api.inspect(session.id);
      if (actual.pendingCount) return this.phase(job, "permission pending");
      const currentCandidate = available.find(m =>
        actual.provider === m.provider && actual.model === m.model &&
        actual.thinking === m.thinking && actual.mode === m.mode);
      if (currentCandidate && modelKey(currentCandidate) !== modelKey(model) &&
          a.switchBackSeconds > 0 && now < (job.startedAt ?? session.updatedAt) + a.switchBackSeconds * 1000) {
        model = currentCandidate;
      }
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
    let handoff = "";
    if (replace && session) {
      handoff = handoffExcerpt(await this.api.logs(session.id).catch(() => []));
    }
    if (replace && session && !session.archived) {
      const live = (await this.api.agents(p.root, "orchestrator_job=" + job.epoch))[0];
      if (live && live.status !== "idle" && !terminal(live.status)) return this.phase(job, "waiting for session to settle");
      await this.api.archive(session.id);
      // The replaced session had its own workspace; leaving it open clutters Paseo with look-alike entries.
      if (session.workspaceId) await this.api.archiveWorkspace(session.workspaceId).catch(() => {});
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
    if (replace) job.startedAt = now;
    const marker = "[orchestrator-turn " + randomUUID() + "]";
    const recovered = job.phase === "waiting for available model or quota" || job.attempts > 0;
    const prompt = [marker,
      ...(replace ? [a.prompt, job.previous ? "Previous Paseo session: " + job.previous : "Start the assigned work.",
        handoff ? "Recent context from previous session before handover (verify against files/git/worktree and continue without redoing finished work):\n" + handoff : "",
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
    if (replace) await this.api.create(p.root, model, job.epoch, title(job), prompt);
    else if (session) await this.api.send(session.id, prompt);
    if (previousModel && modelKey(previousModel) !== modelKey(model)) {
      this.notice(job.project, "switch:" + job.epoch, "info", job.project + "/" + job.role + " switched from " +
        modelKey(previousModel) + " to " + modelKey(model));
    }
    job.op.acknowledged = true;
    save(this.store, job);
    if (recovered) {
      this.notice(job.project, "recovered:" + marker.match(/[a-f0-9-]{36}/)?.[0], "info",
        job.project + "/" + job.role + " recovered and resumed");
    }
  }

  coolDown(model: Model, usage: Usage[], now: number, retrySeconds: number) {
    const source = model.quotaSource ?? model.provider;
    const reports = usage.filter(u => u.source === source);
    const exhausted = reports.length === 1 ? reports[0].windows
      .filter(w => (!model.quotaWindows.length || model.quotaWindows.includes(w.id)) &&
        w.used >= 90 && Number.isFinite(w.reset) && w.reset > now) : [];
    const floor = now + retrySeconds * 1000;
    if (exhausted.length && model.quotaWindows.length) {
      for (const w of exhausted) this.store.set("cooldown/" + source + ":" + w.id, Math.max(floor, w.reset));
      return;
    }
    this.store.set("cooldown/" + cooldownScope(model), Math.max(floor, ...exhausted.map(w => w.reset)));
  }

  isCooledDown(model: Model, now: number) {
    const source = model.quotaSource ?? model.provider;
    if ((this.store.get<number>("cooldown/" + source) ?? 0) > now) return true;
    if ((this.store.get<number>("cooldown/" + cooldownScope(model)) ?? 0) > now) return true;
    return model.quotaWindows.some(w => (this.store.get<number>("cooldown/" + source + ":" + w) ?? 0) > now);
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
