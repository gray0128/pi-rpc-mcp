import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { PiRpcClient } from "../src/rpc-client.js";
import { SessionManager } from "../src/session-manager.js";
import { McpServer } from "../src/mcp-server.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_PI = resolve(__dirname, "fixtures/fake-pi.js");

function createTestServer(serverOptions = {}) {
  const manager = new SessionManager({
    clientFactory: (clientOpts) =>
      new PiRpcClient({
        ...clientOpts,
        piCommand: process.execPath,
        spawnFn: (cmd, args, spawnOpts) => spawn(cmd, [FAKE_PI, ...args], spawnOpts),
      }),
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const server = new McpServer(manager, { input, output, stderr, ...serverOptions });
  return { manager, server, input, output, stderr };
}

describe("mcp_server", () => {
  it("handles initialize, tools list, and end to end pi tool calls", async () => {
    const { manager, server } = createTestServer();

    const init = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "pi-rpc-mcp");

    const list = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    assert.equal(list.result.tools.length, 8);
    const startTool = list.result.tools.find((t) => t.name === "pi_start_session");
    assert.ok(startTool.inputSchema.properties.sessionId);
    assert.ok(startTool.inputSchema.properties.continueSession);
    assert.ok(startTool.inputSchema.properties.session);
    assert.ok(startTool.inputSchema.properties.fork);

    const pollTool = list.result.tools.find((t) => t.name === "pi_poll");
    assert.equal(pollTool.annotations.readOnlyHint, true);

    const startRes = await server.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "pi_start_session",
        arguments: { cwd: process.cwd(), noSession: true },
      },
    });
    assert.ok(!startRes.result.isError);
    const { sessionId } = JSON.parse(startRes.result.content[0].text);

    const promptRes = await server.handleRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "pi_prompt",
        arguments: { sessionId, message: "mcp ping" },
      },
    });
    const promptData = JSON.parse(promptRes.result.content[0].text);
    assert.equal(promptData.output, "echo:mcp ping");

    await server.handleRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "pi_close_session", arguments: { sessionId } },
    });
    await manager.closeAll();
  });

  it("invokes onClose and suppresses output EPIPE without crashing", async () => {
    let closeCount = 0;
    let closedPromise = null;
    const { manager, server, output } = createTestServer({
      onClose: () => {
        closeCount += 1;
        closedPromise = manager.closeAll();
        return closedPromise;
      },
    });
    server.start();

    manager.startSession({ cwd: process.cwd(), noSession: true });
    assert.equal(manager.listSessions().length, 1);

    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    assert.doesNotThrow(() => {
      output.emit("error", epipe);
    });

    await closedPromise;
    assert.equal(closeCount, 1);
    assert.equal(manager.listSessions().length, 0);
  });
});
