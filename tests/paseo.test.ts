import assert from "node:assert/strict";
import test from "node:test";
import { Paseo } from "../src/paseo.ts";

class CliFixture extends Paseo {
  async call(args: string[]) {
    if (args.join(" ") === "permit ls") {
      return [{ id: "req-1", agentId: "agent-123456", name: "Read", description: "Read project file" }];
    }
    if (args.join(" ") === "schedule ls --all") {
      return [
        { id: "owned", name: "orchestrator-epoch", target: "agent:agent-1", status: "active" },
        { id: "other", name: "orchestrator-epoch", target: "agent:agent-2", status: "active" },
        { id: "different", name: "manual", target: "agent:agent-1", status: "active" },
      ];
    }
    throw Error("Unexpected CLI command");
  }
}

test("Paseo 0.19.1 permission summaries are usable for denial, with no input for automatic allow", async () => {
  const api = new CliFixture({});
  assert.deepEqual(await api.pending(), [{ agentId: "agent-123456", requestId: "req-1", request: undefined }]);
});

test("Paseo heartbeat discovery requires both the ownership name and target agent", async () => {
  const api = new CliFixture({});
  assert.deepEqual(await api.heartbeats("agent-123456", "orchestrator-epoch"), [{ id: "owned", status: "active" }]);
});

test("Paseo supports configured provider modes including antigravity", () => {
  const api = new Paseo({});
  assert.equal(api.supportsMode("antigravity", "full-access"), true);
  assert.equal(api.supportsMode("antigravity", "auto"), true);
  assert.equal(api.supportsMode("antigravity", "bogus"), false);
});
