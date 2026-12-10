import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parse } from "yaml";
import { severities } from "./notifier.ts";
import type { NotificationPolicy } from "./notifier.ts";

export type ObjectValue = Record<string, unknown>;
export function object(value: unknown, label: string): ObjectValue {
  if (value === null || Array.isArray(value) || typeof value !== "object") throw Error(label + " must be a mapping");
  return value as ObjectValue;
}
function fields(value: unknown, keys: string, label: string) {
  const result = object(value, label);
  for (const key of Object.keys(result)) if (!keys.split(" ").includes(key)) throw Error(label + " has unknown field " + key);
  return result;
}
export function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw Error(label + " must be a nonempty string");
  return value;
}
export function identifier(value: unknown, label: string): string {
  const id = string(value, label);
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id) || Object.hasOwn(Object.prototype, id)) throw Error("Invalid " + label);
  return id;
}
function number(value: unknown, label: string, min = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw Error("Invalid " + label);
  return value;
}
export function choice<T extends string>(value: unknown, choices: readonly T[], label: string): T {
  if (!choices.includes(value as T)) throw Error("Invalid " + label + " (expected " + choices.join(", ") + ")");
  return value as T;
}
export function list(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw Error(label + " must be an array");
  return value;
}
const yaml = (path: string) => parse(readFileSync(path, "utf8"), { maxAliasCount: 0, uniqueKeys: true });
function projectFile(root: string, base: string, value: unknown, label: string) {
  const path = realpathSync(resolve(base, string(value, label)));
  const fromRoot = relative(root, path);
  if (fromRoot.startsWith("../") || isAbsolute(fromRoot) || !statSync(path).isFile()) throw Error(label + " must be a file inside its project");
  return path;
}

export interface Model {
  provider: string;
  model: string;
  thinking: string;
  mode: string;
  priority: number;
  quotaSource?: string;
  quotaWindows: string[];
}
export interface PermissionPolicy {
  default: "deny" | "wait";
  rules: { request: ObjectValue; decision: "allow" | "deny" }[];
}
export interface Agent {
  models: Model[];
  permissions: PermissionPolicy;
  prompt: string;
  checkpoint?: string;
  idleSeconds: number;
  retrySeconds: number;
  stallSeconds: number;
  maxAttempts: number;
}
interface BaseProject { root: string; enabled: boolean; notifications?: NotificationPolicy; healthProbe?: string[] }
export interface ObservedProject extends BaseProject {
  kind: "observe";
  schedules: string[];
  labels: string[];
  quotaSources: string[];
  admission?: { file: string; usedPct: number; runner?: { argv: [string, ...string[]]; intervalSeconds: number } };
}
export interface ManagedProject extends BaseProject {
  kind: "managed";
  cadence: "once" | "continuous" | "periodic";
  entrypoint: string;
  agents: Record<string, Agent>;
  maxWorkers: number;
  heartbeat?: { cron: string; timezone: string };
  gateway?: string[];
}
export type Project = ObservedProject | ManagedProject;
export interface Config {
  intervalSeconds: number;
  quotaMaxAgeSeconds: number;
  home?: string;
  host?: string;
  projects: Record<string, Project>;
}
const policyKeys = "models permissions idleSeconds retrySeconds stallSeconds maxAttempts";
const notificationKeys = "enabled minimum retrySeconds maxAttempts destinations";
function argv(value: unknown, label: string) {
  const args = list(value, label).map(arg => string(arg, label));
  if (!args.length || args[0].startsWith("-")) throw Error(label + " requires an executable");
  return args;
}
function notifications(common: ObjectValue, specific: unknown): NotificationPolicy | undefined {
  const configured = { ...common, ...fields(specific ?? {}, notificationKeys, "notifications") };
  if (!Object.keys(configured).length) return undefined;
  const enabled = configured.enabled ?? false;
  if (typeof enabled !== "boolean") throw Error("notifications.enabled must be boolean");
  const destinations = list(configured.destinations ?? [], "notification destinations").map(value => {
    const destination = fields(value, "type argv", "notification destination");
    return { type: choice(destination.type, ["line"] as const, "notification destination type"),
      argv: argv(destination.argv, "notification argv") };
  });
  if (enabled && !destinations.length) throw Error("Enabled notifications require a destination");
  return { enabled, destinations, minimum: choice(configured.minimum ?? "warning", severities, "notification severity"),
    retrySeconds: number(configured.retrySeconds ?? 120, "notification retry seconds"),
    maxAttempts: number(configured.maxAttempts ?? 5, "notification max attempts") };
}
function policy(value: unknown): ObjectValue {
  return fields(value, policyKeys, "policy");
}
function model(value: unknown): Model {
  const m = fields(value, "provider model thinking mode priority quotaSource quotaWindows", "model");
  const name = string(m.model, "model");
  const thinking = string(m.thinking, "thinking");
  const mode = string(m.mode, "mode");
  if ([name, thinking, mode].some(x => x.startsWith("-") || /\s/.test(x))) throw Error("Invalid model, thinking or mode");
  return {
    provider: identifier(m.provider, "provider"), model: name, thinking, mode,
    priority: number(m.priority, "priority", 0),
    quotaSource: m.quotaSource === undefined ? undefined : identifier(m.quotaSource, "quotaSource"),
    quotaWindows: list(m.quotaWindows ?? ["five_hour", "weekly"], "quotaWindows").map(x => identifier(x, "quota window")),
  };
}
function permissions(value: unknown): PermissionPolicy {
  const p = fields(value ?? {}, "default rules", "permissions");
  return {
    default: choice(p.default ?? "deny", ["deny", "wait"], "permission default"),
    rules: list(p.rules ?? [], "permission rules").map(value => {
      const rule = fields(value, "request decision", "permission rule");
      const request = object(rule.request, "permission request");
      if (!Object.keys(request).length) throw Error("Permission rules require a complete normalized request");
      return { request, decision: choice(rule.decision, ["allow", "deny"], "permission decision") };
    }),
  };
}
function agent(value: unknown, defaults: ObjectValue[], root: string, base: string): Agent {
  const a = fields(value, "prompt checkpoint policy", "agent");
  const layers = [...defaults, policy(a.policy ?? {})];
  const p = Object.assign({}, ...layers) as ObjectValue;
  const permissionSettings = Object.assign({}, ...layers.map(layer => layer.permissions === undefined ? {} :
    fields(layer.permissions, "default rules", "permissions")));
  const models = list(p.models, "models").map(model).sort((a, b) => a.priority - b.priority);
  if (!models.length || new Set(models.map(m => m.priority)).size !== models.length) throw Error("Models require distinct priorities");
  if (new Set(models.map(m => m.provider + "/" + m.model)).size !== models.length) throw Error("Duplicate model candidate");
  return {
    models, permissions: permissions(permissionSettings),
    prompt: readFileSync(projectFile(root, base, a.prompt, "prompt"), "utf8"),
    // Checkpoints are read by the agent, so a new project need not have created one yet.
    checkpoint: a.checkpoint === undefined ? undefined : relative(root, resolve(root, string(a.checkpoint, "checkpoint"))),
    idleSeconds: number(p.idleSeconds ?? 90, "idleSeconds"),
    retrySeconds: number(p.retrySeconds ?? 900, "retrySeconds"),
    stallSeconds: number(p.stallSeconds ?? 0, "stallSeconds", 0),
    maxAttempts: number(p.maxAttempts ?? 3, "maxAttempts"),
  };
}
export function loadConfig(file: string): Config {
  const base = dirname(file);
  const c = fields(yaml(file), "paseo reconcileSeconds quotaMaxAgeSeconds defaults notifications projects", "config");
  const paseo = fields(c.paseo ?? {}, "home host", "paseo");
  if (paseo.home !== undefined && paseo.host !== undefined) throw Error("Choose one Paseo endpoint");
  const defaults = policy(c.defaults ?? {});
  const commonNotifications = fields(c.notifications ?? {}, notificationKeys, "notifications");
  const projects: Record<string, Project> = {};
  const roots = new Set<string>();
  for (const [name, entry] of Object.entries(object(c.projects, "projects"))) {
    identifier(name, "project name");
    const path = resolve(base, string(entry, "project config"));
    const p = fields(yaml(path), "kind root enabled entrypoint cadence policy agents maxWorkers heartbeat schedules labels quotaSources admission gateway notifications healthProbe", name);
    const root = realpathSync(resolve(dirname(path), string(p.root, "project root")));
    if (!statSync(root).isDirectory() || roots.has(root)) throw Error("Each project needs its own working directory");
    roots.add(root);
    const enabled = p.enabled ?? false;
    if (typeof enabled !== "boolean") throw Error("enabled must be boolean");
    const noticePolicy = notifications(commonNotifications, p.notifications);
    const healthProbe = p.healthProbe === undefined ? undefined : argv(p.healthProbe, "health probe");
    if (p.kind === "observe") {
      fields(p, "kind root enabled schedules labels quotaSources admission notifications healthProbe", name);
      const labels = list(p.labels ?? [], "labels").map(value => {
        const label = string(value, "label");
        if (!/^[a-z][a-z0-9_-]*=[\w.-]+$/i.test(label)) throw Error("label must be key=value");
        return label;
      });
      const quotaSources = list(p.quotaSources ?? [], "quotaSources").map(x => identifier(x, "quota source"));
      let admission: ObservedProject["admission"];
      if (p.admission !== undefined) {
        const a = fields(p.admission, "file usedPct runner", "admission");
        const file = resolve(dirname(path), string(a.file, "admission file"));
        const rel = relative(root, file);
        const usedPct = number(a.usedPct ?? 100, "admission usedPct");
        if (rel.startsWith("../") || isAbsolute(rel) || !rel || !quotaSources.length || usedPct > 100) {
          throw Error("Admission requires a file inside the project, quota sources and a threshold up to 100%");
        }
        admission = { file, usedPct };
        if (a.runner !== undefined) {
          const runner = fields(a.runner, "argv intervalSeconds", "admission runner");
          const [exe, ...args] = list(runner.argv, "runner argv").map(item => string(item, "runner argument"));
          if (!exe || exe.startsWith("-")) throw Error("Runner requires an executable");
          admission.runner = { argv: [exe, ...args],
            intervalSeconds: number(runner.intervalSeconds ?? 120, "runner intervalSeconds") };
        }
      }
      projects[name] = { kind: "observe", root, enabled, labels, quotaSources, admission,
        notifications: noticePolicy, healthProbe, schedules: list(p.schedules ?? [], "schedules")
        .map(x => string(x, "schedule ID")).map(id => {
          if (!/^[a-f0-9-]{8,36}$/i.test(id)) throw Error("Invalid schedule ID");
          return id;
        }) };
      continue;
    }
    choice(p.kind, ["managed"], "kind");
    fields(p, "kind root enabled cadence policy entrypoint agents maxWorkers heartbeat gateway notifications healthProbe", name);
    const entrypoint = identifier(p.entrypoint, "entrypoint");
    const agents: Record<string, Agent> = {};
    for (const [key, value] of Object.entries(object(p.agents, "agents"))) {
      identifier(key, "role");
      const a = agent(value, [defaults, policy(p.policy ?? {})], root, dirname(path));
      if (a.checkpoint !== undefined && (!a.checkpoint || a.checkpoint.startsWith("../"))) throw Error("Checkpoint must be inside its project");
      agents[key] = a;
    }
    if (!Object.hasOwn(agents, entrypoint)) throw Error("entrypoint is missing from agents");
    const cadence = choice(p.cadence ?? "continuous", ["once", "continuous", "periodic"], "cadence");
    let heartbeat: ManagedProject["heartbeat"];
    if (p.heartbeat !== undefined) {
      if (cadence !== "periodic") throw Error("heartbeat requires periodic cadence");
      const h = fields(p.heartbeat, "cron timezone", "heartbeat");
      const cron = string(h.cron, "cron").trim().replace(/\s+/g, " ");
      if (cron.split(" ").length !== 5) throw Error("heartbeat expects five cron fields");
      const timezone = string(h.timezone ?? "UTC", "timezone");
      new Intl.DateTimeFormat("en", { timeZone: timezone });
      heartbeat = { cron, timezone };
    }
    const gateway = p.gateway === undefined ? undefined : argv(p.gateway, "gateway");
    if (gateway && heartbeat) throw Error("A guarded project must route each turn through its gateway");
    projects[name] = { kind: "managed", root, enabled, entrypoint, agents, cadence, heartbeat,
      gateway, notifications: noticePolicy, healthProbe,
      maxWorkers: number(p.maxWorkers ?? 4, "maxWorkers", 0) };
  }
  return { projects, home: paseo.home === undefined ? undefined : resolve(base, string(paseo.home, "home")),
    host: paseo.host === undefined ? undefined : string(paseo.host, "host"),
    intervalSeconds: number(c.reconcileSeconds ?? 30, "reconcileSeconds"),
    quotaMaxAgeSeconds: number(c.quotaMaxAgeSeconds ?? 900, "quotaMaxAgeSeconds") };
}
