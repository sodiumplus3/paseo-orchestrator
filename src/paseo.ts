import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { list, object, string } from "./config.ts";
import type { Config, Model, ObjectValue } from "./config.ts";

const exec = promisify(execFile);
const modes: Record<string, string[]> = {
  claude: ["plan", "default", "acceptEdits", "auto", "bypassPermissions"],
  codex: ["auto", "auto-review", "full-access"],
  antigravity: ["default", "accept-edits", "auto", "plan", "full-access"],
};

export interface Session {
  id: string;
  provider: string;
  thinking: string;
  status: string;
  cwd: string;
  updatedAt: number;
  archived: boolean;
  workspaceId?: string;
}
export interface Pending { agentId: string; requestId: string; request?: ObjectValue }
export interface Usage {
  source: string;
  available: boolean;
  sampledAt: number;
  windows: { id: string; used: number; reset: number }[];
}
export interface LogItem { type: string; text?: string; message?: string }
export interface PaseoApi {
  agents(root: string, label: string, archived?: boolean): Promise<Session[]>;
  inspect(id: string): Promise<{ provider: string; model: string; thinking: string; mode: string; pendingCount: number | undefined }>;
  schedule(id: string): Promise<ObjectValue>;
  usage(refresh?: boolean): Promise<Usage[]>;
  catalog(provider: string): Promise<{ available: boolean; models: Map<string, string[]> }>;
  supportsMode(provider: string, mode: string): boolean;
  pending(): Promise<Pending[]>;
  permission(req: Pending, allow: boolean): Promise<void>;
  logs(id: string): Promise<LogItem[]>;
  create(root: string, model: Model, key: string, title: string, prompt: string): Promise<void>;
  send(id: string, prompt: string): Promise<void>;
  stop(id: string): Promise<void>;
  archive(id: string): Promise<void>;
  renameWorkspace(workspaceId: string, title: string): Promise<void>;
  archiveWorkspace(workspaceId: string): Promise<void>;
  heartbeats(id: string, name: string): Promise<{ id: string; status: string }[]>;
  createHeartbeat(id: string, name: string, cron: string, timezone: string, prompt: string): Promise<void>;
  deleteHeartbeat(id: string, schedule: string): Promise<void>;
}

export class Paseo implements PaseoApi {
  endpoint: string[];
  constructor(config: Pick<Config, "home" | "host">) {
    this.endpoint = config.home ? ["--home", config.home] : config.host ? ["--host", config.host] : [];
  }
  async call(args: string[], cwd?: string, agentId?: string): Promise<unknown> {
    // CLI must behave as an operator, even if daemons were started from a Paseo terminal.
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("PASEO_")) delete env[key];
    if (agentId) env.PASEO_AGENT_ID = agentId;
    try {
      // Options after "--" are prompt text, so --json has to precede it.
      const end = args.indexOf("--");
      const argv = end < 0 ? [...args, "--json"] : [...args.slice(0, end), "--json", ...args.slice(end)];
      const { stdout } = await exec("paseo", [...this.endpoint, ...argv], {
        env, cwd, timeout: 25_000, maxBuffer: 8 * 1024 * 1024,
      });
      // The CLI may print notices (for example "Created workspace ...") before the JSON document.
      const start = stdout.search(/^[\[{]/m);
      return JSON.parse(start < 0 ? stdout : stdout.slice(start)) as unknown;
    } catch {
      // CLI output can include full prompts or provider diagnostics.
      throw Error("Paseo CLI failed (" + args.slice(0, ["provider", "permit", "usage", "schedule"].includes(args[0]) ? 2 : 1).join(" ") + ")");
    }
  }
  async agents(root: string, label: string, archived = false): Promise<Session[]> {
    const result = await this.call(["ls", ...(archived ? ["--all"] : []), "--label", label], root);
    return list(result, "Paseo agents").map(value => {
      const a = object(value, "Paseo agent");
      const cwd = string(a.cwd, "Paseo cwd");
      const labels = object(a.labels, "Paseo labels");
      const [key, expected] = label.split("=");
      if (labels[key] !== expected) throw Error("Paseo returned an agent outside the requested label");
      if (!Object.hasOwn(a, "archivedAt") || !Number.isFinite(Date.parse(String(a.updatedAt)))) throw Error("Unsupported Paseo agent format");
      return { id: string(a.id, "Paseo agent ID"), provider: string(a.provider, "Paseo provider"),
        thinking: typeof a.thinking === "string" ? a.thinking : "", status: string(a.status, "Paseo status"),
        cwd: resolve(cwd.startsWith("~/") ? homedir() + cwd.slice(1) : cwd),
        updatedAt: Date.parse(String(a.updatedAt)), archived: a.archivedAt !== null,
        workspaceId: typeof a.workspaceId === "string" ? a.workspaceId : undefined };
    }).filter(a => a.cwd === root);
  }
  async inspect(id: string) {
    const data = object(await this.call(["inspect", id]), "Paseo inspect");
    if (data.Id !== id) throw Error("Paseo returned a different agent");
    const pending = data.PendingPermissions;
    return { provider: String(data.Provider), model: String(data.Model), thinking: String(data.Thinking),
      mode: String(data.Mode), pendingCount: Array.isArray(pending) ? pending.length :
        typeof pending === "number" ? pending : undefined };
  }
  async schedule(id: string) {
    const s = object(await this.call(["schedule", "inspect", id]), "schedule");
    return { id: s.id, status: s.status, nextRunAt: s.nextRunAt, lastRunAt: s.lastRunAt };
  }
  async usage(refresh = false) {
    return list(await this.call(["usage", "ls", ...(refresh ? ["--refresh"] : [])]), "Paseo usage reports").map(value => {
      const data = object(value, "usage report envelope");
      const report = object(data.report, "usage report");
      return {
        source: string(data.sourceId, "usage source"), available: report.status === "available",
        sampledAt: Date.parse(String(data.successfulAt ?? data.fetchedAt)),
        windows: list(report.windows ?? [], "usage windows").map(value => {
          const window = object(value, "usage window");
          return { id: string(window.id, "usage window id"),
            used: typeof window.usedPct === "number" ? window.usedPct : NaN,
            reset: Date.parse(String(window.resetsAt)) };
        }),
      };
    });
  }
  async catalog(provider: string) {
    const providers = list(await this.call(["provider", "ls"]), "Paseo providers")
      .map(value => object(value, "Paseo provider"));
    const entry = providers.find(p => p.provider === provider);
    if (!entry) throw Error("Unknown provider " + provider);
    const available = entry.status === "available" && entry.enabled === "Enabled";
    const models = new Map<string, string[]>();
    if (available) for (const value of list(await this.call(["provider", "models", provider]), "Paseo models")) {
      const model = object(value, "Paseo model");
      models.set(string(model.id, "model ID"), list(model.thinkingOptionIds ?? [], "available thinking options")
        .map(value => string(value, "thinking option")));
    }
    return { available, models };
  }
  supportsMode(provider: string, mode: string) {
    return modes[provider]?.includes(mode) ?? false;
  }
  async pending() {
    return list(await this.call(["permit", "ls"]), "pending permissions").map(value => {
      const p = object(value, "pending permission");
      return { agentId: string(p.agentId, "permission agent ID"),
        requestId: string(p.id ?? p.requestId, "permission request ID"),
        request: p.request === undefined ? undefined : object(p.request, "permission request payload") };
    });
  }
  async permission(req: Pending, allow: boolean) {
    await this.call(["permit", allow ? "allow" : "deny", req.agentId, req.requestId]);
  }
  async logs(id: string) {
    const response = object(await this.call(["logs", id, "--tail", "60"]), "Paseo logs");
    if (response.agentId !== id) throw Error("Paseo returned logs of a different agent");
    return list(response.items, "Paseo timeline").map(value => {
      const item = object(value, "timeline item");
      return { type: string(item.type, "timeline type"), text: typeof item.text === "string" ? item.text : undefined,
        message: typeof item.message === "string" ? item.message : undefined };
    });
  }
  async create(root: string, m: Model, key: string, title: string, prompt: string) {
    await this.call(["run", "--no-wait", "--cwd", root, "--title", title, "--provider", m.provider + "/" + m.model,
      "--thinking", m.thinking, "--mode", m.mode, "--label", "orchestrator_job=" + key, "--", prompt], root);
  }
  async send(id: string, prompt: string) {
    await this.call(["send", id, "--behavior", "queue", "--no-wait", "--prompt", prompt]);
  }
  async stop(id: string) { await this.call(["stop", id]); }
  async archive(id: string) { await this.call(["archive", id]); }
  async archiveWorkspace(workspaceId: string) { await this.call(["workspace", "archive", workspaceId]); }
  async renameWorkspace(workspaceId: string, title: string) { await this.call(["workspace", "rename", workspaceId, "--", title]); }
  async heartbeats(id: string, name: string) {
    return list(await this.call(["schedule", "ls", "--all"]), "Paseo schedules")
      .map(value => object(value, "Paseo schedule"))
      .filter(s => s.name === name && s.target === "agent:" + id.slice(0, 7))
      .map(s => ({ id: string(s.id, "schedule id"), status: string(s.status, "schedule status") }));
  }
  async createHeartbeat(id: string, name: string, cron: string, timezone: string, prompt: string) {
    await this.call(["heartbeat", "create", "--name", name, "--cron", cron, "--timezone", timezone, "--", prompt], undefined, id);
  }
  async deleteHeartbeat(id: string, schedule: string) {
    await this.call(["heartbeat", "delete", schedule], undefined, id);
  }
}
