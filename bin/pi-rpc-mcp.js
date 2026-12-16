#!/usr/bin/env node
import { SessionManager } from "../src/session-manager.js";
import { McpServer } from "../src/mcp-server.js";

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function createRuntime(env = process.env) {
  const sessionManager = new SessionManager({
    piCommand: env.PI_COMMAND || "pi",
    maxSessions: parsePositiveInt(env.PI_RPC_MCP_MAX_SESSIONS, 8),
    defaultTimeoutMs: parsePositiveInt(env.PI_RPC_MCP_DEFAULT_TIMEOUT_MS, 12_000),
    uiPolicy: env.PI_RPC_MCP_UI_POLICY || "cancel",
  });
  const server = new McpServer(sessionManager);
  return { sessionManager, server };
}

const isMain =
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isMain) {
  const { sessionManager, server } = createRuntime();

  let shutdownPromise = null;
  const shutdown = (exitCode = 0) => {
    if (!shutdownPromise) {
      shutdownPromise = sessionManager
        .closeAll()
        .catch(() => {})
        .finally(() => {
          process.exit(exitCode);
        });
    }
    return shutdownPromise;
  };

  server.onClose = () => shutdown(0);
  server.start();

  process.once("SIGINT", () => void shutdown(0));
  process.once("SIGTERM", () => void shutdown(0));
  process.once("SIGHUP", () => void shutdown(0));
}
