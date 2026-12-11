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
function quotaWindow(value: unknown): string {
  const id = string(value, "quota window");
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || Object.hasOwn(Object.prototype, id)) throw Error("Invalid quota window");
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
  switchBackSeconds: number;
  maxAttempts: number;
  quotaLimitPct: number;
}
export interface Project {
  root: string;
  enabled: boolean;
  notifications?: NotificationPolicy;
  cadence: "once" | "continuous" | "periodic";
  entrypoint: string;
  agents: Record<string, Agent>;
  maxWorkers: number;
  heartbeat?: { cron: string; timezone: string };
}
export type ManagedProject = Project;
export interface Config {
  intervalSeconds: number;
  quotaMaxAgeSeconds: number;
  home?: string;
  host?: string;
  projects: Record<string, Project>;
}
const policyKeys = "models permissions idleSeconds retrySeconds stallSeconds switchBackSeconds maxAttempts quotaLimitPct thinking mode";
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
    const destination = fields(value, "argv", "notification destination");
    return { argv: argv(destination.argv, "notification argv") };
  });
  if (enabled && !destinations.length) throw Error("Enabled notifications require a destination");
  return { enabled, destinations, minimum: choice(configured.minimum ?? "warning", severities, "notification severity"),
    retrySeconds: number(configured.retrySeconds ?? 120, "notification retry seconds"),
    maxAttempts: number(configured.maxAttempts ?? 5, "notification max attempts") };
}
function policy(value: unknown): ObjectValue {
  return fields(value, policyKeys, "policy");
}
function defaultQuotaWindows(provider: string, modelName: string): string[] {
  if (provider === "antigravity") {
    return modelName.startsWith("gemini-") ? ["gemini-5h", "gemini-weekly"] : ["3p-5h", "3p-weekly"];
  }
  if (provider === "claude" && modelName.includes("fable")) {
    return ["five_hour", "weekly", "weekly_model_fable"];
  }
  return ["five_hour", "weekly"];
}
interface ProviderDefaults { mode?: string; thinking?: string; quotaSource?: string }
function parseProviders(value: unknown): Record<string, ProviderDefaults> {
  const result: Record<string, ProviderDefaults> = {};
  for (const [id, entry] of Object.entries(object(value ?? {}, "providers"))) {
    const provider = identifier(id, "provider");
    const d = fields(entry, "mode thinking quotaSource", "providers." + provider);
    const mode = d.mode === undefined ? undefined : string(d.mode, "providers." + provider + ".mode");
    const thinking = d.thinking === undefined ? undefined : string(d.thinking, "providers." + provider + ".thinking");
    if ([mode, thinking].some(x => x !== undefined && (x.startsWith("-") || /\s/.test(x)))) {
      throw Error("Invalid mode or thinking in providers." + provider);
    }
    result[provider] = {
      mode, thinking,
      quotaSource: d.quotaSource === undefined ? undefined : identifier(d.quotaSource, "providers." + provider + ".quotaSource"),
    };
  }
  return result;
}
function splitSpec(spec: string): { provider: string; model: string } {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1 || spec.indexOf("/", slash + 1) !== -1) {
    throw Error("Model string must be in provider/model form (got " + spec + ")");
  }
  return { provider: identifier(spec.slice(0, slash), "provider"), model: string(spec.slice(slash + 1), "model") };
}
function model(value: unknown, index: number, providers: Record<string, ProviderDefaults>,
  fallback: { thinking?: string; mode?: string }): Model {
  let provider: string;
  let name: string;
  let thinkingVal: unknown;
  let modeVal: unknown;
  let priorityVal: unknown;
  let quotaSourceVal: unknown;
  let quotaWindowsVal: unknown;
  if (typeof value === "string") {
    ({ provider, model: name } = splitSpec(string(value, "model")));
  } else {
    const m = fields(value, "provider model thinking mode priority quotaSource quotaWindows", "model");
    const rawModel = string(m.model, "model");
    if (m.provider === undefined) {
      ({ provider, model: name } = splitSpec(rawModel));
    } else {
      provider = identifier(m.provider, "provider");
      name = rawModel;
    }
    thinkingVal = m.thinking;
    modeVal = m.mode;
    priorityVal = m.priority;
    quotaSourceVal = m.quotaSource;
    quotaWindowsVal = m.quotaWindows;
  }
  const pd = providers[provider];
  const thinkingRaw = thinkingVal ?? pd?.thinking ?? fallback.thinking;
  const modeRaw = modeVal ?? pd?.mode ?? fallback.mode;
  if (thinkingRaw === undefined) throw Error("thinking is required for " + provider + "/" + name);
  if (modeRaw === undefined) throw Error("mode is required for " + provider + "/" + name);
  const thinking = string(thinkingRaw, "thinking");
  const mode = string(modeRaw, "mode");
  if ([name, thinking, mode].some(x => x.startsWith("-") || /\s/.test(x))) throw Error("Invalid model, thinking or mode");
  const quotaSource = quotaSourceVal === undefined ? pd?.quotaSource : identifier(quotaSourceVal, "quotaSource");
  return {
    provider, model: name, thinking, mode,
    priority: priorityVal === undefined ? (index + 1) * 10 : number(priorityVal, "priority", 0),
    quotaSource,
    quotaWindows: quotaWindowsVal === undefined
      ? defaultQuotaWindows(provider, name)
      : list(quotaWindowsVal, "quotaWindows").map(quotaWindow),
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
function limitPct(value: unknown) {
  const pct = number(value, "quotaLimitPct");
  if (pct > 100) throw Error("Invalid quotaLimitPct");
  return pct;
}
function agent(value: unknown, defaults: ObjectValue[], root: string, base: string,
  providers: Record<string, ProviderDefaults>): Agent {
  const a = fields(value, "prompt checkpoint models policy", "agent");
  const agentPolicy = policy(a.policy ?? {});
  if (a.models !== undefined && agentPolicy.models !== undefined) {
    throw Error("Specify models either on the agent or under agent.policy, not both");
  }
  const layers = [...defaults, a.models !== undefined ? { ...agentPolicy, models: a.models } : agentPolicy];
  const p = Object.assign({}, ...layers) as ObjectValue;
  const permissionSettings = Object.assign({}, ...layers.map(layer => layer.permissions === undefined ? {} :
    fields(layer.permissions, "default rules", "permissions")));
  const fallback = {
    thinking: p.thinking === undefined ? undefined : string(p.thinking, "thinking"),
    mode: p.mode === undefined ? undefined : string(p.mode, "mode"),
  };
  const models = list(p.models, "models").map((entry, index) => model(entry, index, providers, fallback))
    .sort((a, b) => a.priority - b.priority);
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
    switchBackSeconds: number(p.switchBackSeconds ?? 0, "switchBackSeconds", 0),
    maxAttempts: number(p.maxAttempts ?? 3, "maxAttempts"),
    quotaLimitPct: limitPct(p.quotaLimitPct ?? 100),
  };
}
export function loadConfig(file: string): Config {
  const base = dirname(file);
  const c = fields(yaml(file), "paseo reconcileSeconds quotaMaxAgeSeconds providers defaults notifications projects", "config");
  const paseo = fields(c.paseo ?? {}, "home host", "paseo");
  if (paseo.home !== undefined && paseo.host !== undefined) throw Error("Choose one Paseo endpoint");
  const commonProviders = parseProviders(c.providers);
  const defaults = policy(c.defaults ?? {});
  const commonNotifications = fields(c.notifications ?? {}, notificationKeys, "notifications");
  const projects: Record<string, Project> = {};
  const roots = new Set<string>();
  for (const [name, entry] of Object.entries(object(c.projects, "projects"))) {
    identifier(name, "project name");
    const path = resolve(base, string(entry, "project config"));
    const p = fields(yaml(path), "root enabled entrypoint cadence providers policy agents maxWorkers heartbeat notifications", name);
    const root = realpathSync(resolve(dirname(path), string(p.root, "project root")));
    if (!statSync(root).isDirectory() || roots.has(root)) throw Error("Each project needs its own working directory");
    roots.add(root);
    const enabled = p.enabled ?? false;
    if (typeof enabled !== "boolean") throw Error("enabled must be boolean");
    const noticePolicy = notifications(commonNotifications, p.notifications);
    const entrypoint = identifier(p.entrypoint, "entrypoint");
    const projectProviders = parseProviders(p.providers);
    const providers: Record<string, ProviderDefaults> = { ...commonProviders };
    for (const [id, pd] of Object.entries(projectProviders)) {
      providers[id] = { ...providers[id], ...pd };
    }
    const agents: Record<string, Agent> = {};
    for (const [key, value] of Object.entries(object(p.agents, "agents"))) {
      identifier(key, "role");
      const a = agent(value, [defaults, policy(p.policy ?? {})], root, dirname(path), providers);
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
    projects[name] = { root, enabled, entrypoint, agents, cadence, heartbeat, notifications: noticePolicy,
      maxWorkers: number(p.maxWorkers ?? 4, "maxWorkers", 0) };
  }
  return { projects, home: paseo.home === undefined ? undefined : resolve(base, string(paseo.home, "home")),
    host: paseo.host === undefined ? undefined : string(paseo.host, "host"),
    intervalSeconds: number(c.reconcileSeconds ?? 30, "reconcileSeconds"),
    quotaMaxAgeSeconds: number(c.quotaMaxAgeSeconds ?? 900, "quotaMaxAgeSeconds") };
}
