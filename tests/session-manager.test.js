import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { PiRpcClient } from "../src/rpc-client.js";
import { SessionManager } from "../src/session-manager.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_PI = resolve(__dirname, "fixtures/fake-pi.js");

function createTestManager(opts = {}) {
  return new SessionManager({
    clientFactory: (clientOpts) =>
      new PiRpcClient({
        ...clientOpts,
        piCommand: process.execPath,
        spawnFn: (cmd, args, spawnOpts) => spawn(cmd, [FAKE_PI, ...args], spawnOpts),
      }),
    ...opts,
  });
}

describe("session_manager", () => {
  it("handles wait mode, handled disposition, steer, and orderly close", async () => {
    const manager = createTestManager();
    const started = manager.startSession({ cwd: process.cwd(), noSession: true });
    assert.ok(started.sessionId);
    assert.equal(started.persisted, false);
    assert.equal(started.sessionMode, "ephemeral");

    const res = await manager.prompt(started.sessionId, {
      message: "hello pi",
      includeTools: true,
    });
    assert.equal(res.status, "completed");
    assert.equal(res.output, "echo:hello pi");
    assert.equal(res.tools.length, 2);

    const handled = await manager.prompt(started.sessionId, { message: "/handled" });
    assert.equal(handled.disposition, "handled");
    assert.equal(handled.status, "completed");

    const steerRes = await manager.steer(started.sessionId, { message: "pivot" });
    assert.equal(steerRes.response.outcome, "injected");

    const state = await manager.getState(started.sessionId);
    assert.equal(state.piState.lastSteer, "pivot");

    await manager.closeSession(started.sessionId);
    assert.equal(manager.listSessions().length, 0);
  });

  it("returns running on soft timeout and completes via incremental poll", async () => {
    const manager = createTestManager();
    assert.equal(manager.defaultTimeoutMs, 12_000);
    const { sessionId } = manager.startSession({ cwd: process.cwd() });

    const soft = await manager.prompt(sessionId, {
      message: "slow-task",
      mode: "wait",
      timeoutMs: 50,
    });
    assert.equal(soft.status, "running");
    assert.equal(soft.timedOut, true);

    await new Promise((r) => setTimeout(r, 320));
    const finalPoll = manager.poll(sessionId, { sinceSeq: soft.cursor });
    assert.equal(finalPoll.status, "completed");
    assert.equal(finalPoll.output, "slow-done");

    await manager.closeAll();
  });

  it("binds sessionId to --session-id, validates recovery flags, and evicts dead sessions", async () => {
    const manager = createTestManager({ maxSessions: 1 });

    assert.throws(
      () => manager.startSession({ cwd: process.cwd(), sessionId: "../bad" }),
      /Invalid sessionId/,
    );
    assert.throws(
      () => manager.startSession({ cwd: process.cwd(), noSession: true, continueSession: true }),
      /noSession cannot be combined/,
    );
    assert.throws(
      () => manager.startSession({ cwd: process.cwd(), continueSession: true, session: "abc" }),
      /Specify at most one/,
    );

    const first = manager.startSession({ cwd: process.cwd(), sessionId: "resume-01" });
    assert.equal(first.sessionId, "resume-01");
    assert.equal(first.persisted, true);
    assert.equal(first.sessionMode, "session-id");

    const firstState = await manager.getState("resume-01");
    assert.deepEqual(firstState.piState.args.slice(0, 4), [
      "--mode",
      "rpc",
      "--session-id",
      "resume-01",
    ]);

    // Simulate unexpected subprocess death; dead entry remains readable until capacity/restart evicts it.
    const internal = manager.sessions.get("resume-01");
    internal.client.child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(internal.client.isAlive, false);

    // Re-starting at maxSessions=1 evicts the dead session automatically and allows reusing the same sessionId.
    const resumed = manager.startSession({ cwd: process.cwd(), sessionId: "resume-01" });
    assert.equal(resumed.sessionId, "resume-01");
    assert.equal(manager.listSessions().length, 1);

    await manager.closeAll();
  });
});
