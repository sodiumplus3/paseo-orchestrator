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
kind: managed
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
  assert.equal(p.kind, "managed");
  if (p.kind !== "managed") return;
  assert.equal(p.agents.chief.models.length, 2);
  assert.equal(p.agents.chief.permissions.rules.length, 1);
  assert.equal(p.agents.worker.models.length, 1);
  assert.equal(p.agents.worker.models[0].thinking, "xhigh");
  assert.deepEqual(p.agents.worker.permissions, { default: "deny", rules: [] });
  assert.equal(p.agents.worker.idleSeconds, 15);
  assert.equal(p.agents.worker.retrySeconds, 60);
  put("project.yaml", "kind: observe\nroot: .\nenabled: true\nlabels: [role=chief]\nschedules: []\nunknown: true\n");
  assert.throws(() => loadConfig(join(dir, "config.yaml")), /unknown field/);
});
