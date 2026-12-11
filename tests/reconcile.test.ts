import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Agent, Config, Model } from "../src/config.ts";
import type { LogItem, PaseoApi, Pending, Session, Usage } from "../src/paseo.ts";
import { title, newJob, Reconciler, jobs, quota, handoffExcerpt, save } from "../src/reconcile.ts";
import { Store, exclusive } from "../src/store.ts";

const primary: Model = { provider: "claude", model: "opus", thinking: "high", mode: "default",
  priority: 1, quotaWindows: ["weekly"] };
const backup: Model = { provider: "codex", model: "sol", thinking: "xhigh", mode: "auto",
  priority: 2, quotaWindows: ["weekly"] };
class Fixture implements PaseoApi {
  sessions = new Map<string, Session>();
  settings = new Map<string, Model>();
  timeline = new Map<string, LogItem[]>();
  launches: Model[] = [];
  sends = 0;
  stops = 0;
  approvals: [string, boolean][] = [];
  heartbeat = new Map<string, { id: string; status: string }>();
  requests: Pending[] = [];
  reports: Usage[] = [];
  clock = 10_000;
  disconnect = false;
  loseReceipt = false;
  sawPrompt = "";
  async agents(root: string, label: string, archived?: boolean) {
    if (this.disconnect) throw Error("disconnected");
    const a = this.sessions.get(label.split("=")[1]);
    return a && a.cwd === root && (archived || !a.archived) ? [a] : [];
  }
  async inspect(id: string) {
    const model = this.settings.get(id)!;
    return { ...model, pendingCount: this.requests.filter(r => r.agentId === id).length };
  }
  async schedule(id: string) { return { id, status: "active" }; }
  async usage() { return this.reports; }
  async catalog(provider: string) {
    return { available: true, models: provider === "claude" ? new Map([["opus", ["high"]]]) : new Map([["sol", ["xhigh"]]]) };
  }
  supportsMode() { return true; }
  async pending() { return this.requests; }
  async permission(req: Pending, allow: boolean) {
    this.approvals.push([req.requestId, allow]);
    this.requests = this.requests.filter(r => r.requestId !== req.requestId);
  }
  async logs(id: string) { return this.timeline.get(id) ?? []; }
  renamed: string[] = [];
  async archiveWorkspace(_workspaceId: string) {}
  async renameWorkspace(_workspaceId: string, title: string) { this.renamed.push(title); }
  async create(root: string, model: Model, key: string, _title: string, prompt: string) {
    const id = "session-" + (this.launches.length + 1);
    this.launches.push(model);
    this.sessions.set(key, { id, provider: model.provider + "/" + model.model, thinking: model.thinking,
      status: "running", cwd: root, updatedAt: this.clock, archived: false });
    this.settings.set(id, model);
    this.timeline.set(id, [{ type: "user_message", text: prompt }]);
    this.sawPrompt = prompt;
    if (this.loseReceipt) throw Error("lost response");
  }
  async send(id: string, prompt: string) {
    this.sends += 1;
    this.activity(id, "running");
    this.timeline.get(id)!.push({ type: "user_message", text: prompt });
    if (this.loseReceipt) throw Error("lost response");
  }
  async stop(id: string) { this.stops += 1; this.activity(id, "idle"); }
  async archive(id: string) {
    for (const s of this.sessions.values()) if (s.id === id) s.archived = true;
  }
  async heartbeats(id: string, name: string) {
    const schedule = this.heartbeat.get(id + name);
    return schedule ? [schedule] : [];
  }
  async createHeartbeat(id: string, name: string) {
    this.heartbeat.set(id + name, { id: "schedule-1", status: "active" });
    if (this.loseReceipt) throw Error("lost response");
  }
  async deleteHeartbeat(id: string, schedule: string) {
    for (const [key, value] of this.heartbeat) if (key.startsWith(id) && value.id === schedule) this.heartbeat.delete(key);
  }
  activity(id: string, status: string) {
    for (const s of this.sessions.values()) if (s.id === id) {
      s.status = status;
      s.updatedAt = this.clock;
    }
  }
  usageAt(claude: number, codex: number) {
    this.reports = [["claude", claude], ["codex", codex]].map(([source, used]) =>
      ({ source: String(source), available: true, sampledAt: this.clock,
        windows: [{ id: "weekly", used: Number(used), reset: this.clock + 10_000 }] }));
  }
}

function setup(t: { after(fn: () => void): void }, cadence: "once" | "continuous" = "continuous") {
  const dir = mkdtempSync(join(process.cwd(), ".test-"));
  let store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const api = new Fixture();
  const a: Agent = { models: [primary, backup], permissions: { default: "deny", rules: [] },
    prompt: "Project instructions", checkpoint: "wiki/checkpoint-{job}.md", retrySeconds: 1,
    idleSeconds: 1, maxAttempts: 3, stallSeconds: 0, switchBackSeconds: 0, quotaLimitPct: 100 };
  const config: Config = { intervalSeconds: 1, quotaMaxAgeSeconds: 100,
    projects: { sample: { enabled: true, cadence, entrypoint: "chief",
      agents: { chief: a }, root: dir, maxWorkers: 3 } } };
  const engine = () => new Reconciler(config, store, api, () => {});
  api.usageAt(0, 0);
  return { api, config, agent: a, engine, tick: () => engine().tick(api.clock), get store() { return store; },
    restart() { store.close(); store = new Store(dir); }, job: () => jobs(store, "sample")[0], dir };
}

test("waits when all candidates are exhausted and selects the next exact model when available", async t => {
  const f = setup(t);
  f.api.usageAt(100, 100);
  await f.tick();
  assert.equal(f.job().phase, "waiting for available model or quota");
  assert.equal(f.api.launches.length, 0);
  f.api.clock += 20_000;
  f.api.usageAt(100, 0);
  await f.tick();
  assert.deepEqual(f.api.launches, [backup]);
  assert.match(f.api.sawPrompt, /wiki\/checkpoint-/);
  await f.tick();
  assert.equal(f.job().phase, "running");
  assert.equal(f.api.sends, 0);
});

test("recovers uncertain launch and send via label and timeline across process state reload", async t => {
  const f = setup(t);
  f.api.loseReceipt = true;
  await f.tick();
  f.restart();
  f.api.disconnect = true;
  await f.tick();
  f.api.disconnect = false;
  await f.tick();
  assert.equal(f.job().session, "session-1");
  assert.equal(f.api.launches.length, 1);
  f.api.activity("session-1", "idle");
  await f.tick();
  f.api.clock += 1100;
  await f.tick();
  f.restart();
  await f.tick();
  assert.equal(f.api.sends, 1);
  f.api.activity("session-1", "idle");
  await f.tick();
  assert.equal(f.job().phase, "idle grace");
  assert.equal(f.api.sends, 1);
});

test("recognized limit switches providers with checkpoint and previous session", async t => {
  const f = setup(t);
  await f.tick();
  f.api.timeline.get("session-1")!.push({ type: "assistant_message", text: "You've hit your 5-hour limit" });
  f.api.activity("session-1", "error");
  await f.tick();
  assert.deepEqual(f.api.launches, [primary, backup]);
  assert.match(f.api.sawPrompt, /Previous Paseo session: session-1/);
  assert.equal(f.api.sessions.values().next().value?.archived, true);
});

test("pauses without sending and stops only its own running session", async t => {
  const f = setup(t);
  await f.tick();
  f.store.set("desired/sample", "paused");
  await f.tick();
  assert.equal(f.api.stops, 0);
  assert.equal(f.api.launches.length, 1);
  f.store.set("desired/sample", "stopped");
  await f.tick();
  assert.equal(f.api.stops, 1);
  f.store.set("desired/sample", "running");
  await f.tick();
  assert.equal(f.job().finished, undefined);
  assert.equal(f.api.sends, 0);
});

test("denies only own unrecognized requests and applies exact policy", async t => {
  const f = setup(t);
  await f.tick();
  f.agent.permissions.rules = [{ request: { tool: "Read", path: "wiki/public.md" }, decision: "allow" }];
  f.api.requests = [
    { agentId: "unmanaged", requestId: "external" },
    { agentId: "session-1", requestId: "read", request: { tool: "Read", path: "wiki/public.md" } },
    { agentId: "session-1", requestId: "extra", request: { tool: "Read", path: "wiki/public.md", extra: true } },
  ];
  await f.tick();
  assert.deepEqual(f.api.approvals, [["read", true], ["extra", false]]);
});

test("one-shot completion remains complete after restart", async t => {
  const f = setup(t, "once");
  await f.tick();
  f.api.activity("session-1", "idle");
  await f.tick();
  f.restart();
  f.api.clock += 5000;
  await f.tick();
  assert.equal(f.job().finished, true);
  assert.equal(f.api.sends, 0);
});

test("native periodic cadence adopts its heartbeat after a lost receipt and disarms on pause", async t => {
  const f = setup(t);
  const p = f.config.projects.sample;
  p.cadence = "periodic";
  p.heartbeat = { cron: "*/15 * * * *", timezone: "UTC" };
  await f.tick();
  f.api.activity("session-1", "idle");
  await f.tick();
  f.api.clock += 2000;
  f.api.loseReceipt = true;
  await f.tick();
  f.restart();
  await f.tick();
  assert.equal(f.job().phase, "heartbeat armed");
  assert.equal(f.api.heartbeat.size, 1);
  assert.equal(f.api.sends, 0);
  f.store.set("desired/sample", "paused");
  await f.tick();
  assert.equal(f.api.heartbeat.size, 0);
});

test("invalid thinking is explicit and never silently defaulted", async t => {
  const f = setup(t);
  f.agent.models = [{ ...primary, thinking: "unsupported" }, backup];
  await assert.rejects(f.engine().validate(), /Invalid model or thinking/);
  await f.tick();
  assert.match(f.job().phase, /Invalid model or thinking/);
  assert.equal(f.api.launches.length, 0);
});

test("a second process cannot acquire the same exclusive SQLite lock", t => {
  const f = setup(t);
  const lock = exclusive(f.dir);
  try { assert.throws(() => exclusive(f.dir), /already owns/); }
  finally { lock.close(); }
  exclusive(f.dir).close();
});

test("expired, stale and ambiguous reports do not imply quota reset", () => {
  const u: Usage = { source: "claude", available: true, sampledAt: 100, windows: [{id: "weekly", used: 100, reset: 120}] };
  assert.equal(quota([u], primary, 150, 100).blocked, true);
  assert.equal(quota([u], primary, 250, 100).known, false);
  assert.equal(quota([u, u], primary, 110, 100).known, false);
});


test("sessions get a readable name from the role and the task heading", () => {
  const job = newJob("sample", "worker", "# Fix the funnel gap on Base\n\nDetails follow.", "parent");
  assert.equal(title(job), "worker: Fix the funnel gap on Base");
  assert.equal(title(newJob("sample", "worker", "Task (worker): rerun the drill", "p")), "worker: rerun the drill");
  assert.equal(title(newJob("sample", "chief")), "sample chief");
  assert.equal([...title(newJob("sample", "worker", "x".repeat(200), "p"))].length, 60);
});

test("a limit error in the timeline tail delays retry without latching a near-full weekly quota", async t => {
  const f = setup(t);
  await f.tick();
  f.api.timeline.set("session-1", [{ type: "tool_call" }, { type: "assistant_message",
    text: "[System Error] You’ve hit your usage limit. Upgrade to Pro or try again at 12:08 PM." }]);
  f.api.activity("session-1", "error");
  f.api.usageAt(98, 100);
  await f.tick();
  assert.equal(f.job().attempts, 0);
  assert.equal(f.job().phase, "waiting for available model or quota");
  assert.equal(f.store.get<number>("limit-retry/claude/weekly"), f.api.clock + 1000);

  // A previous version may have left a cooldown well beyond the retry deadline.
  f.store.set("cooldown/claude:weekly", f.api.clock + 3_600_000);
  f.api.clock += 1000;
  f.api.usageAt(100, 100);
  await f.tick();
  assert.equal(f.api.launches.length, 1);

  f.api.usageAt(98, 100);
  await f.tick();
  assert.equal(f.api.launches.length, 2);
  assert.equal(f.job().model?.provider, "claude");
});

test("cooldown on one provider quota bucket does not block disjoint quota buckets on the same provider", async t => {
  const f = setup(t);
  const thirdParty: Model = { provider: "antigravity", model: "claude-opus-5-5", thinking: "high", mode: "full-access",
    priority: 1, quotaWindows: ["3p-5h", "3p-weekly"] };
  const gemini: Model = { provider: "antigravity", model: "gemini-4-neon", thinking: "high", mode: "full-access",
    priority: 2, quotaWindows: ["gemini-5h", "gemini-weekly"] };
  f.agent.models = [thirdParty, gemini];
  f.api.catalog = async () => ({ available: true, models: new Map([["claude-opus-5-5", ["high"]], ["gemini-4-neon", ["high"]]]) });
  f.api.reports = [{
    source: "antigravity", available: true, sampledAt: f.api.clock,
    windows: [
      { id: "3p-5h", used: 95, reset: f.api.clock + 3_600_000 },
      { id: "3p-weekly", used: 10, reset: f.api.clock + 86_400_000 },
      { id: "gemini-5h", used: 5, reset: f.api.clock + 3_600_000 },
      { id: "gemini-weekly", used: 2, reset: f.api.clock + 86_400_000 },
    ],
  }];
  await f.tick();
  assert.equal(f.job().model?.model, "claude-opus-5-5");
  f.api.timeline.set("session-1", [{ type: "assistant_message", text: "API Error: 429 rate limit exceeded" }]);
  f.api.activity("session-1", "error");
  await f.tick();
  assert.equal(f.store.get<number>("limit-retry/antigravity/3p-5h,3p-weekly"), f.api.clock + 1000);
  assert.equal(f.job().model?.model, "gemini-4-neon");
});

test("replacement sessions receive a bounded handoff excerpt from the previous session", async t => {
  const f = setup(t);
  await f.tick();
  f.api.timeline.set("session-1", [
    { type: "user_message", text: "[orchestrator-turn 00000000-0000-0000-0000-000000000001]\nboiler" },
    { type: "user_message", text: "Focus on Patch 2 F1/F5 first." },
    { type: "reasoning", text: "Checked simulate_rpc exception path; next implementing F1/F5 in runner." },
    { type: "assistant_message", text: "Implementing F1/F5 in the runner for Patch 2." },
    { type: "assistant_message", text: "[System Error] You've hit your 5-hour limit" },
  ]);
  f.api.activity("session-1", "error");
  await f.tick();
  assert.match(f.api.sawPrompt, /Focus on Patch 2 F1\/F5 first\./);
  assert.match(f.api.sawPrompt, /Implementing F1\/F5 in the runner for Patch 2\./);
  assert.doesNotMatch(f.api.sawPrompt, /You've hit your 5-hour limit/);
  assert.doesNotMatch(f.api.sawPrompt, /boiler/);
  assert.ok(handoffExcerpt([{ type: "reasoning", text: "x".repeat(600) }], 200).length <= 600);
});

test("switchBackSeconds keeps a healthy fallback session until dwell time elapses", async t => {
  const f = setup(t);
  f.agent.switchBackSeconds = 1800;
  f.api.usageAt(100, 0);
  await f.tick();
  assert.equal(f.job().model?.model, "sol");
  // Primary recovers immediately, and fallback turn completes cleanly after 60s (< 1800s).
  f.api.clock += 60_000;
  f.api.usageAt(0, 0);
  f.api.activity("session-1", "idle");
  await f.tick();
  f.api.clock += 5_000;
  await f.tick();
  assert.equal(f.api.launches.length, 1);
  assert.equal(f.api.sends, 1);
  assert.equal(f.job().model?.model, "sol");
  // After dwell time elapses and turn settles, it promotes back to primary.
  f.api.clock += 1_800_000;
  f.api.usageAt(0, 0);
  f.api.activity("session-1", "idle");
  await f.tick();
  f.api.clock += 5_000;
  await f.tick();
  assert.equal(f.api.launches.length, 2);
  assert.equal(f.job().model?.model, "opus");
});

test("delegated job completion notifies the parent's current live session after a parent model switch", async t => {
  const f = setup(t);
  f.config.projects.sample.agents.worker = { ...f.agent };
  await f.tick();
  await f.tick();
  const parent = jobs(f.store, "sample").find(j => j.role === "chief")!;
  const oldParentSession = parent.session!;
  const worker = newJob("sample", "worker", "Do work", oldParentSession, parent.id);
  save(f.store, worker);
  // Parent hits limit and switches to session-2 while worker launches on session-3.
  f.api.timeline.set(oldParentSession, [{ type: "assistant_message", text: "API Error: 429 rate limit exceeded" }]);
  f.api.activity(oldParentSession, "error");
  await f.tick();
  await f.tick();
  const newParentSession = jobs(f.store, "sample").find(j => j.role === "chief")!.session!;
  assert.notEqual(newParentSession, oldParentSession);
  const workerJob = jobs(f.store, "sample").find(j => j.role === "worker")!;
  f.api.activity(workerJob.session!, "idle");
  await f.tick();
  assert.ok((f.api.timeline.get(newParentSession) ?? []).some(m => m.text?.includes(worker.id)));
  assert.ok(!(f.api.timeline.get(oldParentSession) ?? []).some(m => m.text?.includes(worker.id)));
});
