import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { needsRefresh, publishAdmission } from "../src/admission.ts";
import type { ObservedProject } from "../src/config.ts";

test("publishes filtered quota, fails closed on missing samples, and requests a refresh at reset", t => {
  const root = mkdtempSync(join(process.cwd(), ".test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "run", "admission.json");
  const project: ObservedProject = {
    root, kind: "observe", enabled: true, labels: [], schedules: [],
    quotaSources: ["claude", "codex"], admission: { file, usedPct: 97 },
  };
  const reports = [{ source: "claude", available: true, sampledAt: 10_000, windows: [
    { id: "five_hour", used: 10, reset: 50_000 },
    { id: "weekly", used: 97, reset: 60_000 },
  ] }];
  assert.equal(needsRefresh(reports, ["claude"], 49_000, 100_000), false);
  assert.equal(needsRefresh(reports, ["claude"], 50_000, 100_000), true);
  publishAdmission(project, "running", reports, 50_000, 100_000);
  const snapshot = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(snapshot.sources[0].windows.map((w: { blocked: boolean }) => w.blocked), [true, true]);
  assert.deepEqual(snapshot.sources[1], { source: "codex", available: false });
  publishAdmission(project, "paused", [], 51_000, 100_000);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).desired, "paused");
});
