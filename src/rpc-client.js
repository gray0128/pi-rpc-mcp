import { spawn } from "node:child_process";
import { encodeJsonl, JsonlLineSplitter } from "./framing.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;
const MAX_STDERR_CHARS = 8_192;

export function buildPiArgs(options = {}) {
  const args = ["--mode", "rpc"];
  if (options.noSession) {
    args.push("--no-session");
  } else if (options.continueSession) {
    args.push("--continue");
  } else if (options.fork) {
    args.push("--fork", String(options.fork));
  } else if (options.session) {
    args.push("--session", String(options.session));
  } else if (options.piSessionId) {
    args.push("--session-id", String(options.piSessionId));
  }
  if (options.provider) args.push("--provider", String(options.provider));
  if (options.model) args.push("--model", String(options.model));
  if (options.name) args.push("--name", String(options.name));
  if (options.sessionDir) args.push("--session-dir", String(options.sessionDir));
  if (Array.isArray(options.extraArgs)) {
    for (const arg of options.extraArgs) {
      if (typeof arg === "string" && arg.length > 0) {
        args.push(arg);
      }
    }
  }
  return args;
}

export class PiRpcClient {
  constructor(options = {}) {
    this.piCommand = options.piCommand || process.env.PI_COMMAND || "pi";
    this.cwd = options.cwd || process.cwd();
    this.args = buildPiArgs(options);
    this.env = { ...process.env, ...(options.env || {}) };
    this.uiPolicy = options.uiPolicy || "cancel";
    this.detached = options.detached ?? process.platform !== "win32";
    this.onEvent = typeof options.onEvent === "function" ? options.onEvent : null;
    this.onExit = typeof options.onExit === "function" ? options.onExit : null;
    this.onExtensionUiRequest =
      typeof options.onExtensionUiRequest === "function"
        ? options.onExtensionUiRequest
        : null;
    this.spawnFn = typeof options.spawnFn === "function" ? options.spawnFn : spawn;

    this.child = null;
    this.closed = false;
    this.exitInfo = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrTail = "";
    this.splitter = new JsonlLineSplitter((line) => this.#handleLine(line));
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  get isAlive() {
    return this.child !== null && !this.closed && this.exitInfo === null;
  }

  start() {
    if (this.child) return this;
    const child = this.spawnFn(this.piCommand, this.args, {
      cwd: this.cwd,
      env: this.env,
      detached: this.detached,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    // Prevent unhandled stream errors (e.g. EPIPE when child exits mid-write)
    // from crashing the parent MCP server process.
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

    child.stdout.on("data", (chunk) => {
      try {
        this.splitter.push(chunk);
      } catch (err) {
        this.#emitEvent({
          type: "rpc_framing_error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_CHARS);
    });

    child.on("error", (err) => {
      this.#handleExit({ code: null, signal: null, error: err });
    });

    child.on("exit", (code, signal) => {
      this.#handleExit({ code, signal, error: null });
    });

    return this;
  }

  sendCommand(type, payload = {}, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
    if (!this.isAlive || !this.child?.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      return Promise.reject(
        new Error(
          `pi RPC process is not running${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`,
        ),
      );
    }

    const id = `req-${this.nextId++}`;
    const record = { ...payload, id, type };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi RPC command '${type}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { type, resolve, reject, timer });

      try {
        this.child.stdin.write(encodeJsonl(record));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  sendRaw(record) {
    if (!this.isAlive || !this.child?.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      return false;
    }
    try {
      this.child.stdin.write(encodeJsonl(record));
      return true;
    } catch {
      return false;
    }
  }

  async close(graceMs = DEFAULT_SHUTDOWN_GRACE_MS) {
    if (this.closed) return this.exitInfo;
    this.closed = true;

    if (!this.child || this.exitInfo !== null) {
      return this.exitInfo;
    }

    const child = this.child;
    const exitPromise = new Promise((resolve) => {
      if (this.exitInfo !== null) {
        resolve(this.exitInfo);
        return;
      }
      child.once("exit", (code, signal) => resolve({ code, signal, error: null }));
    });

    // Orderly shutdown: closing stdin lets pi --mode rpc exit 0 cleanly.
    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }

    let termTimer;
    let killTimer;
    const timeoutPromise = new Promise((resolve) => {
      termTimer = setTimeout(() => {
        if (this.exitInfo === null) {
          this.#signalProcessTree(child, "SIGTERM");
          killTimer = setTimeout(() => {
            if (this.exitInfo === null) {
              this.#signalProcessTree(child, "SIGKILL");
            }
            resolve(this.exitInfo);
          }, Math.min(1_000, graceMs));
          killTimer.unref?.();
        }
      }, graceMs);
      termTimer.unref?.();
    });

    await Promise.race([exitPromise, timeoutPromise]);
    clearTimeout(termTimer);
    clearTimeout(killTimer);
    return this.exitInfo;
  }

  #signalProcessTree(child, signal) {
    if (this.detached && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // Fall back to direct child signal if process group no longer exists.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Ignore process already gone.
    }
  }

  #handleLine(line) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      this.#emitEvent({ type: "rpc_parse_error", rawLine: line.slice(0, 500) });
      return;
    }

    if (!record || typeof record !== "object") return;

    if (record.type === "response") {
      if (record.id && this.pending.has(record.id)) {
        const entry = this.pending.get(record.id);
        this.pending.delete(record.id);
        clearTimeout(entry.timer);
        if (record.success === false) {
          const msg =
            record.error?.message ||
            (typeof record.error === "string" ? record.error : null) ||
            `pi RPC command '${entry.type}' failed`;
          const err = new Error(msg);
          err.rpcResponse = record;
          entry.reject(err);
        } else {
          entry.resolve(record);
        }
      } else {
        this.#emitEvent(record);
      }
      return;
    }

    if (record.type === "extension_ui_request") {
      this.#handleExtensionUiRequest(record);
      return;
    }

    this.#emitEvent(record);
  }

  #handleExtensionUiRequest(record) {
    this.#emitEvent(record);

    if (this.onExtensionUiRequest) {
      Promise.resolve(this.onExtensionUiRequest(record))
        .then((response) => {
          if (response && typeof response === "object") {
            this.sendRaw({
              type: "extension_ui_response",
              id: record.id,
              ...response,
            });
          }
        })
        .catch(() => {
          this.sendRaw({
            type: "extension_ui_response",
            id: record.id,
            cancelled: true,
          });
        });
      return;
    }

    if (this.uiPolicy === "cancel" && record.id) {
      // Never leave an extension waiting forever in headless MCP mode.
      this.sendRaw({
        type: "extension_ui_response",
        id: record.id,
        cancelled: true,
      });
    }
  }

  #emitEvent(event) {
    if (this.onEvent) {
      try {
        this.onEvent(event);
      } catch {
        // Isolate subscriber errors from the RPC read loop.
      }
    }
  }

  #handleExit(info) {
    if (this.exitInfo !== null) return;
    this.exitInfo = info;
    this.closed = true;

    const reason = info.error
      ? info.error.message
      : `pi RPC exited (code=${info.code}, signal=${info.signal})`;
    const suffix = this.stderrTail ? `: ${this.stderrTail.trim()}` : "";

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${reason}${suffix}`));
      this.pending.delete(id);
    }

    if (this.onExit) {
      try {
        this.onExit({ ...info, stderrTail: this.stderrTail });
      } catch {
        // Ignore exit callback error.
      }
    }
  }
}
