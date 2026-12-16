import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { buildPiArgs, PiRpcClient } from "../src/rpc-client.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_PI = resolve(__dirname, "fixtures/fake-pi.js");

function createFakeClient(extra = {}) {
  return new PiRpcClient({
    piCommand: process.execPath,
    extraArgs: [],
    cwd: process.cwd(),
    spawnFn: (cmd, _args, opts) => {
      // Launch node fake-pi.js with the generated pi flags appended.
      return extra._spawn(cmd, [FAKE_PI, ..._args], opts);
    },
    ...extra,
  });
}

describe("rpc_client", () => {
  it("correlates commands and auto cancels headless extension ui requests", async () => {
    const events = [];
    const settled = new Promise((resolveSettled) => {
      const client = createFakeClient({
        _spawn: spawn,
        onEvent: (ev) => {
          events.push(ev);
          if (ev.type === "agent_settled") resolveSettled();
        },
      });
      client.start();

      void (async () => {
        const stateRes = await client.sendCommand("get_state", {});
        assert.equal(stateRes.success, true);
        assert.equal(stateRes.data.args[0], "--mode");
        assert.equal(stateRes.data.args[1], "rpc");

        const promptRes = await client.sendCommand("prompt", { message: "trigger-ui" });
        assert.equal(promptRes.data.disposition, "started");

        await settled;
        const msgEnd = events.find((e) => e.type === "message_end");
        assert.equal(msgEnd.message.content[0].text, "ui_resolved:cancelled");

        await client.close();
      })();
    });

    await settled;
  });

  it("builds pi CLI args for persistent session-id, continue, session, fork, and ephemeral modes", () => {
    assert.deepEqual(buildPiArgs({ noSession: true, piSessionId: "ignored" }), [
      "--mode",
      "rpc",
      "--no-session",
    ]);
    assert.deepEqual(buildPiArgs({ piSessionId: "abc12345" }), [
      "--mode",
      "rpc",
      "--session-id",
      "abc12345",
    ]);
    assert.deepEqual(buildPiArgs({ continueSession: true }), [
      "--mode",
      "rpc",
      "--continue",
    ]);
    assert.deepEqual(buildPiArgs({ session: "/tmp/s.jsonl" }), [
      "--mode",
      "rpc",
      "--session",
      "/tmp/s.jsonl",
    ]);
    assert.deepEqual(buildPiArgs({ fork: "01a27de5" }), [
      "--mode",
      "rpc",
      "--fork",
      "01a27de5",
    ]);
  });

  it("suppresses EPIPE errors on child stdin when subprocess exits abruptly", async () => {
    const client = createFakeClient({ _spawn: spawn });
    client.start();

    // Simulate EPIPE emitted directly on child.stdin before exit finishes propagating.
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    assert.doesNotThrow(() => {
      client.child.stdin.emit("error", epipe);
    });

    await client.close();
    assert.equal(client.sendRaw({ type: "ping" }), false);
  });
});
