import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Notifier } from "../src/notifier.ts";
import type { NotificationPolicy } from "../src/notifier.ts";
import { Store } from "../src/store.ts";

test("standalone LINE transport filters severity, retries failures, and deduplicates across restart", async t => {
  const dir = mkdtempSync(join(process.cwd(), ".test-"));
  let store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const script = join(dir, "fake-line.mjs");
  const count = join(dir, "requests");
  writeFileSync(script, `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const path = process.argv[2];
const retry = existsSync(path);
const notice = JSON.parse(readFileSync(0, "utf8"));
appendFileSync(path, notice.key + "\\n");
process.exit(retry ? 0 : 1);
`);
  const policy: NotificationPolicy = { enabled: true, minimum: "warning", retrySeconds: 1, maxAttempts: 3,
    destinations: [{ type: "line", argv: [process.execPath, script, count] }] };
  const notice = { key: "fill-anomaly", severity: "critical" as const, text: "A simulated bot error" };
  let notifier = new Notifier(store, dir);
  assert.deepEqual(notifier.enqueue("bot", policy, { ...notice, severity: "info" }, 1000), []);
  const keys = notifier.enqueue("bot", policy, notice, 1000);
  await Promise.all([notifier.drain("bot", policy, 1000), notifier.drain("bot", policy, 1000)]);
  assert.equal(notifier.sent(keys), false);
  assert.equal(readFileSync(count, "utf8"), "fill-anomaly\n");
  store.close();
  store = new Store(dir);
  notifier = new Notifier(store, dir);
  assert.deepEqual(notifier.enqueue("bot", policy, notice, 61_000), keys);
  await notifier.drain("bot", policy, 61_000);
  assert.equal(notifier.sent(keys), true);
  await notifier.drain("bot", policy, 121_000);
  assert.equal(readFileSync(count, "utf8"), "fill-anomaly\nfill-anomaly\n");
});
