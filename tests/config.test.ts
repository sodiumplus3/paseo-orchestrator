import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";

test("common, project and role policies inherit scalars and replace arrays", t => {
  const dir = mkdtempSync(join(process.cwd(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
  put("guide.md", "Role instructions");
  put("config.yaml", `
defaults:
  retrySeconds: 60
  permissions:
    default: wait
    rules:
      - request: {tool: Read}
        decision: allow
  models:
    - {provider: claude, model: opus, thinking: high, mode: default, priority: 1}
    - {provider: codex, model: sol, thinking: high, mode: auto, priority: 2}
projects: {example: project.yaml}
`);
  put("project.yaml", `
root: .
entrypoint: chief
policy:
  idleSeconds: 15
  permissions: {default: deny}
agents:
  chief: {prompt: guide.md}
  worker:
    prompt: guide.md
    policy:
      models:
        - {provider: codex, model: sol, thinking: xhigh, mode: auto, priority: 4}
      permissions: {rules: []}
`);
  const config = loadConfig(join(dir, "config.yaml"));
  const p = config.projects.example;
  assert.equal(p.agents.chief.models.length, 2);
  assert.equal(p.agents.chief.permissions.rules.length, 1);
  assert.equal(p.agents.worker.models.length, 1);
  assert.equal(p.agents.worker.models[0].thinking, "xhigh");
  assert.deepEqual(p.agents.worker.permissions, { default: "deny", rules: [] });
  assert.equal(p.agents.worker.idleSeconds, 15);
  assert.equal(p.agents.worker.retrySeconds, 60);
  put("project.yaml", "root: .\nentrypoint: chief\nagents: {chief: {prompt: guide.md}}\ngateway: [x]\n");
  assert.throws(() => loadConfig(join(dir, "config.yaml")), /unknown field/);
});

test("quota window IDs may begin with a digit such as 3p-5h", t => {
  const dir = mkdtempSync(join(process.cwd(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
  put("guide.md", "Role instructions");
  put("config.yaml", `
defaults:
  models:
    - {provider: antigravity, model: claude-opus-5-5, thinking: high, mode: full-access, priority: 10, quotaWindows: [3p-5h, 3p-weekly]}
projects: {example: project.yaml}
`);
  put("project.yaml", "root: .\nentrypoint: chief\nagents: {chief: {prompt: guide.md}}\n");
  const config = loadConfig(join(dir, "config.yaml"));
  assert.deepEqual(config.projects.example.agents.chief.models[0].quotaWindows, ["3p-5h", "3p-weekly"]);
});

test("provider/model shorthand resolves order, provider defaults, and default quotaWindows", t => {
  const dir = mkdtempSync(join(process.cwd(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
  put("guide.md", "Role instructions");
  put("config.yaml", `
providers:
  claude: {mode: auto}
  antigravity: {mode: full-access}
defaults:
  thinking: high
  switchBackSeconds: 1800
projects: {example: project.yaml}
`);
  put("project.yaml", `
root: .
entrypoint: chief
agents:
  chief:
    prompt: guide.md
    models:
      - claude/claude-fable-5-2
      - antigravity/claude-opus-5-5
      - {model: antigravity/gemini-4-neon, thinking: xhigh}
`);
  const chief = loadConfig(join(dir, "config.yaml")).projects.example.agents.chief;
  assert.equal(chief.switchBackSeconds, 1800);
  assert.deepEqual(chief.models.map(m => [m.provider + "/" + m.model, m.thinking, m.mode, m.priority, m.quotaWindows]), [
    ["claude/claude-fable-5-2", "high", "auto", 10, ["five_hour", "weekly", "weekly_model_fable"]],
    ["antigravity/claude-opus-5-5", "high", "full-access", 20, ["3p-5h", "3p-weekly"]],
    ["antigravity/gemini-4-neon", "xhigh", "full-access", 30, ["gemini-5h", "gemini-weekly"]],
  ]);
  put("project.yaml", "root: .\nentrypoint: chief\nagents: {chief: {prompt: guide.md, models: [not-a-pair]}}\n");
  assert.throws(() => loadConfig(join(dir, "config.yaml")), /provider\/model/);
});
