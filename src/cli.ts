#!/usr/bin/env node
import { spawn } from "node:child_process";
import { closeSync, readFileSync, realpathSync } from "node:fs";
import { resolve, dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { choice, loadConfig, object, string } from "./config.ts";
import type { Config, ManagedProject } from "./config.ts";
import { Paseo } from "./paseo.ts";
import { Reconciler, jobs, main, newJob, save } from "./reconcile.ts";
import type { Desired } from "./reconcile.ts";
import { Store, exclusive, openLog } from "./store.ts";
import { Notifier, severities } from "./notifier.ts";

const parsed = parseArgs({ allowPositionals: true, options: {
  config: { type: "string" }, project: { type: "string" }, parent: { type: "string" }, role: { type: "string" },
  "task-file": { type: "string" }, key: { type: "string" }, job: { type: "string" },
} });
const [command = "help", ...extra] = parsed.positionals;
const args = parsed.values;
const defaultConfig = fileURLToPath(new URL("../config.yaml", import.meta.url));
const file = realpathSync(resolve(args.config ?? defaultConfig));
const dir = join(dirname(file), ".runtime", basename(file));
const log = (msg: string) => console.log(new Date().toISOString() + " " + msg);
const emit = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const commandLine = ["node", fileURLToPath(import.meta.url), "--config", file].map(shellQuote).join(" ");
type Service = { pid: number; at: number; intervalMs: number };
const live = (s: Service | undefined) => !!s && Date.now() - s.at < Math.max(120_000, s.intervalMs * 3);

function ownsLock() {
  try {
    exclusive(dir).close();
    return false;
  } catch { return true; }
}

function topology(config: Config) {
  return JSON.stringify({ home: config.home, host: config.host,
    projects: Object.entries(config.projects).sort(([a], [b]) => a.localeCompare(b))
      .map(([name, p]) => [name, p.root, p.cadence, p.entrypoint, p.heartbeat]) });
}

async function supervise(store: Store) {
  const lock = exclusive(dir);
  let terminating = false;
  const shutdown = () => { terminating = true; };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  const beat = (intervalMs: number) => store.set<Service>("service", { pid: process.pid, at: Date.now(), intervalMs });
  const shutdownRevision = store.get<number>("shutdown") ?? 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    let config = loadConfig(file);
    const saved = store.get<string>("topology");
    if (saved && saved !== topology(config)) throw Error("Config topology changed. Use a separate config/state directory.");
    store.set("topology", topology(config));
    let reconcile = new Reconciler(config, store, new Paseo(config), log);
    reconcile.delegationCommand = commandLine;
    let revision = store.get<number>("activeRevision") ?? 0;
    let nextTick = 0;
    beat(config.intervalSeconds * 1000);
    timer = setInterval(() => beat(config.intervalSeconds * 1000), 5000);
    log("supervisor started");
    while (!terminating && shutdownRevision === (store.get<number>("shutdown") ?? 0)) {
      const requested = store.get<number>("reload") ?? 0;
      if (requested !== revision) {
        try {
          const next = loadConfig(file);
          if (topology(next) !== topology(config)) throw Error("Config topology changed. Use a separate config/state directory.");
          const candidate = new Reconciler(next, store, new Paseo(next), log);
          const unavailable = await candidate.validate();
          candidate.delegationCommand = commandLine;
          candidate.lastUsageRefresh = reconcile.lastUsageRefresh;
          candidate.runningCommands = reconcile.runningCommands;
          config = next;
          reconcile = candidate;
          nextTick = 0;
          store.set("reloadResult", { revision: requested, status: "applied", unavailable });
          log("configuration reloaded");
        } catch (error) {
          const status = error instanceof Error ? error.message : "invalid config";
          store.set("reloadResult", { revision: requested, status });
          log("configuration reload failed");
        }
        revision = requested;
        store.set("activeRevision", revision);
      }
      const control = store.get<number>("control") ?? 0;
      if (Date.now() >= nextTick || control !== store.get<number>("observedControl")) {
        await reconcile.tick();
        store.set("observedControl", control);
        nextTick = Date.now() + config.intervalSeconds * 1000;
      }
      await sleep(500);
    }
  } finally {
    if (timer) clearInterval(timer);
    store.set<Service>("service", { pid: process.pid, at: 0, intervalMs: 0 });
    lock.close();
    log("supervisor stopped");
  }
}

function managed(config: Config, name: string): ManagedProject {
  const p = Object.hasOwn(config.projects, name) ? config.projects[name] : undefined;
  if (!p) throw Error("Unknown project");
  return p;
}

function enqueue(store: Store, config: Config, name: string) {
  const p = managed(config, name);
  const token = string(args.key, "idempotency key");
  if (!/^[a-z0-9][a-z0-9_.:-]{0,119}$/i.test(token)) throw Error("Invalid idempotency key");
  const task = args["task-file"] === undefined ? undefined : readFileSync(resolve(args["task-file"]), "utf8").trim();
  if (task !== undefined && (!task || Buffer.byteLength(task) > 16_384)) throw Error("Task must contain 1–16384 bytes");
  const requestKey = "request/" + name + "/" + token;
  const previous = store.get<{ id: string; parent?: string; role: string; task?: string }>(requestKey);
  const parent = command === "delegate" ? string(args.parent ?? process.env.PASEO_AGENT_ID, "parent session") : undefined;
  const role = command === "delegate" ? string(args.role, "role") : p.entrypoint;
  if (previous) {
    if (previous.parent !== parent || previous.role !== role || previous.task !== task) throw Error("Idempotency key already used for a different request");
    return previous.id;
  }
  if ((store.get<Desired>("desired/" + name) ?? (p.enabled ? "running" : "stopped")) !== "running") {
    throw Error("Project is paused or stopped");
  }
  const current = jobs(store, name);
  let job;
  if (command === "trigger") {
    if (p.cadence === "continuous") throw Error("trigger is for periodic or once projects");
    if (p.heartbeat) throw Error("This project is scheduled through its Paseo Heartbeat");
    const entry = current.find(main);
    if (entry && !entry.finished) throw Error("An entrypoint turn is already pending or running");
    job = entry ? { ...entry, finished: false, phase: "queued", due: 0, task } : newJob(name, role, task);
  } else {
    if (role === p.entrypoint || !Object.hasOwn(p.agents, role)) throw Error("Role must identify a configured non-entrypoint agent");
    const parentRecord = current.find(job => job.session === parent && !job.finished);
    if (!parentRecord) throw Error("Parent must be an active managed session in this project");
    if (current.filter(job => !main(job) && !job.finished).length >= p.maxWorkers) throw Error("Project worker limit reached");
    if (!task) throw Error("delegate requires --task-file");
    job = newJob(name, role, task, parent, parentRecord.id);
  }
  save(store, job);
  store.set(requestKey, { id: job.id, parent, role, task });
  return job.id;
}

async function run() {
  if (extra.length) throw Error("Unexpected positional arguments");
  if (command === "help") {
    console.log("paseo-orchestrator [--config file] <start|serve|stop|pause|resume|status|reload|logs|validate|shutdown|delegate|trigger|retry|notify> [--project id]");
    return;
  }
  const config = loadConfig(file);
  process.umask(0o077);
  if (command === "validate") {
    const store = new Store(dir);
    let unavailable;
    try { unavailable = await new Reconciler(config, store, new Paseo(config), log).validate(); }
    finally { store.close(); }
    emit({
      projects: Object.fromEntries(Object.entries(config.projects).map(([name, p]) => [name,
        Object.fromEntries(Object.entries(p.agents).map(([role, a]) => [role,
          a.models.map(m => `${m.provider}/${m.model} (${m.thinking}, ${m.mode}, quota: ${m.quotaWindows.join("+") || "none"})`)]))])),
      status: "validated",
      unavailable,
    });
    return;
  }
  const store = new Store(dir);
  const name = args.project;
  if (name && !Object.hasOwn(config.projects, name)) throw Error("Unknown project " + name);
  try {
    switch (command) {
      case "serve": await supervise(store); return;
      case "start": {
        if (!ownsLock()) {
          store.set<Service>("service", { pid: 0, at: 0, intervalMs: 0 });
          const fd = openLog(dir);
          try {
            const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "serve", "--config", file], {
              detached: true, stdio: ["ignore", fd, fd],
            });
            child.unref();
          } finally { closeSync(fd); }
        }
        for (let attempt = 0; attempt < 50 && !live(store.get<Service>("service")); attempt++) await sleep(100);
        if (!live(store.get<Service>("service"))) throw Error("Supervisor did not start responding. Check logs.");
        if (name) store.atomic(() => {
          store.set<Desired>("desired/" + name, "running");
          store.set("control", (store.get<number>("control") ?? 0) + 1);
        });
        emit(store.get("service"));
        return;
      }
      case "shutdown": store.atomic(() => store.set("shutdown", (store.get<number>("shutdown") ?? 0) + 1)); return;
      case "pause":
      case "resume":
      case "stop":
        store.atomic(() => {
          const desired: Desired = command === "pause" ? "paused" : command === "resume" ? "running" : "stopped";
          for (const project of name ? [name] : Object.keys(config.projects)) store.set("desired/" + project, desired);
          store.set("control", (store.get<number>("control") ?? 0) + 1);
        });
        return;
      case "reload": {
        const revision = store.atomic(() => {
          const next = (store.get<number>("reload") ?? 0) + 1;
          store.set("reload", next);
          return next;
        });
        emit({ requested: revision });
        return;
      }
      case "status": {
        const service = store.get<Service>("service");
        emit({ supervisor: ownsLock() ? (live(service) ? service : "unresponsive") : "offline", reload: store.get("reloadResult"),
          projects: Object.fromEntries(Object.entries(config.projects).filter(([n]) => !name || name === n).map(([n, p]) =>
            [n, { desired: store.get("desired/" + n) ?? (p.enabled ? "running" : "stopped"), observed: store.get("status/" + n),
              jobs: jobs(store, n).map(({ id, role, session, phase, finished, model, parent }) =>
                ({ id, role, session, phase, finished, model, parent })) }])),
        });
        return;
      }
      case "logs": console.log(readFileSync(join(dir, "orchestrator.log"), "utf8").trimEnd().split("\n").slice(-100).join("\n")); return;
      case "notify": {
        const project = string(name, "project");
        const p = config.projects[project];
        const input = object(JSON.parse(readFileSync(0, "utf8")), "notification");
        const key = string(input.key, "notification key");
        const text = string(input.text, "notification text");
        if (!/^[\w.:-]{1,180}$/.test(key) || Buffer.byteLength(text) > 16_384) throw Error("Invalid notification");
        const notice = { key, text, severity: choice(input.severity, severities, "severity"),
          card: input.card === undefined ? undefined : object(input.card, "card") };
        const notifier = new Notifier(store, p.root);
        const keys = notifier.enqueue(project, p.notifications, notice);
        await notifier.drain(project, p.notifications);
        emit({ sent: notifier.sent(keys), queued: keys.length > 0 });
        return;
      }
      case "delegate":
      case "trigger": {
        const project = string(name, "project");
        const id = store.atomic(() => {
          const id = enqueue(store, config, project);
          store.set("control", (store.get<number>("control") ?? 0) + 1);
          return id;
        });
        emit({ id });
        return;
      }
      case "retry": {
        const project = string(name, "project");
        store.atomic(() => {
          const job = jobs(store, project).find(job => job.id === args.job);
          if (!job || job.phase !== "retry limit reached") throw Error("retry requires a job at its retry limit");
          save(store, { ...job, attempts: 0, due: 0, phase: "queued" });
          store.set("control", (store.get<number>("control") ?? 0) + 1);
        });
        return;
      }
      default: throw Error("Unknown command " + command);
    }
  } finally { store.close(); }
}
run().catch(error => {
  console.error(error instanceof Error ? error.message : "Orchestrator failed");
  process.exitCode = 1;
});
