#!/usr/bin/env node
/**
 * Scripted fake `pi --mode rpc` subprocess for deterministic offline tests.
 * Speaks strict LF JSONL over stdin/stdout matching pi RPC protocol semantics.
 */
import { JsonlLineSplitter, encodeJsonl } from "../../src/framing.js";

let activeTimer = null;
let lastSteer = null;
let lastUiResponse = null;

function send(obj) {
  process.stdout.write(encodeJsonl(obj));
}

const splitter = new JsonlLineSplitter((line) => {
  let cmd;
  try {
    cmd = JSON.parse(line);
  } catch {
    send({ type: "response", command: "parse", success: false, error: "Invalid JSON" });
    return;
  }

  if (cmd.type === "extension_ui_response") {
    lastUiResponse = cmd;
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `ui_resolved:${cmd.cancelled ? "cancelled" : "ok"}` }],
        stopReason: "end_turn",
      },
    });
    send({ type: "agent_end" });
    send({ type: "agent_settled" });
    return;
  }

  if (cmd.type === "get_state") {
    send({
      id: cmd.id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        cwd: process.cwd(),
        args: process.argv.slice(2),
        lastSteer,
        lastUiResponse,
      },
    });
    return;
  }

  if (cmd.type === "steer") {
    lastSteer = cmd.message;
    send({
      id: cmd.id,
      type: "response",
      command: "steer",
      success: true,
      data: { outcome: "injected" },
    });
    return;
  }

  if (cmd.type === "follow_up") {
    send({
      id: cmd.id,
      type: "response",
      command: "follow_up",
      success: true,
      data: { queued: true },
    });
    return;
  }

  if (cmd.type === "abort") {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    send({ id: cmd.id, type: "response", command: "abort", success: true });
    send({ type: "agent_end" });
    send({ type: "agent_settled" });
    return;
  }

  if (cmd.type === "prompt") {
    const msg = String(cmd.message || "");

    if (msg === "/handled") {
      send({
        id: cmd.id,
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "handled" },
      });
      return;
    }

    if (msg === "trigger-ui") {
      send({
        id: cmd.id,
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "started" },
      });
      send({ type: "agent_start" });
      send({
        type: "extension_ui_request",
        id: "ui-1",
        method: "confirm",
        title: "Proceed?",
      });
      return;
    }

    if (msg === "slow-task") {
      send({
        id: cmd.id,
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "started" },
      });
      send({ type: "agent_start" });
      send({ type: "message_update", delta: "working..." });
      activeTimer = setTimeout(() => {
        activeTimer = null;
        send({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "slow-done" }],
            stopReason: "end_turn",
          },
        });
        send({ type: "agent_end" });
        send({ type: "agent_settled" });
      }, 250);
      return;
    }

    send({
      id: cmd.id,
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    send({ type: "agent_start" });
    send({ type: "tool_execution_start", toolName: "bash", toolCallId: "tc-1" });
    send({ type: "tool_execution_end", toolName: "bash", toolCallId: "tc-1", isError: false });
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `echo:${msg}` }],
        stopReason: "end_turn",
      },
    });
    send({ type: "agent_end" });
    send({ type: "agent_settled" });
    return;
  }

  send({
    id: cmd.id,
    type: "response",
    command: cmd.type,
    success: false,
    error: `Unknown command: ${cmd.type}`,
  });
});

process.stdin.on("data", (chunk) => splitter.push(chunk));
process.stdin.on("end", () => {
  if (activeTimer) clearTimeout(activeTimer);
  process.exit(0);
});
