import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { PiRpcClient } from "./rpc-client.js";

const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_WAIT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_CHARS = 12_000;
const MAX_EVENTS_PER_SESSION = 500;
const AGENT_END_FALLBACK_MS = 400;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function extractTextFromMessage(message) {
  if (!message) return "";
  if (typeof message === "string") return message;
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (part.type === "text" && typeof part.text === "string") return part.text;
          if (typeof part.content === "string") return part.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function extractDeltaText(event) {
  if (typeof event.delta === "string") return event.delta;
  if (event.delta && typeof event.delta.text === "string") return event.delta.text;
  if (event.assistantMessageEvent?.type === "text_delta" && typeof event.assistantMessageEvent.delta === "string") {
    return event.assistantMessageEvent.delta;
  }
  return "";
}

function truncateText(text, maxChars) {
  if (!text || text.length <= maxChars) {
    return { text: text || "", truncated: false };
  }
  const head = text.slice(0, maxChars);
  return {
    text: `${head}\n... [truncated ${text.length - maxChars} chars]`,
    truncated: true,
  };
}

function normalizeOptionalString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class SessionManager {
  constructor(options = {}) {
    this.piCommand = options.piCommand || process.env.PI_COMMAND || "pi";
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.defaultUiPolicy = options.uiPolicy || process.env.PI_RPC_MCP_UI_POLICY || "cancel";
    this.clientFactory =
      typeof options.clientFactory === "function"
        ? options.clientFactory
        : (clientOpts) => new PiRpcClient(clientOpts);
    this.sessions = new Map();
  }

  startSession(options = {}) {
    const noSession = Boolean(options.noSession);
    const continueSession = Boolean(options.continueSession);
    const session = normalizeOptionalString(options.session);
    const fork = normalizeOptionalString(options.fork);
    const requestedId = normalizeOptionalString(options.sessionId);

    if (requestedId && !SESSION_ID_PATTERN.test(requestedId)) {
      throw new Error(
        `Invalid sessionId '${requestedId}': must be 1-128 chars matching [A-Za-z0-9._-]`,
      );
    }

    if (noSession && (continueSession || session || fork)) {
      throw new Error("noSession cannot be combined with continueSession, session, or fork");
    }

    const recoverySelectors = [continueSession, Boolean(session), Boolean(fork)].filter(Boolean);
    if (recoverySelectors.length > 1) {
      throw new Error("Specify at most one of continueSession, session, or fork");
    }

    const resolvedCwd = resolve(options.cwd || process.cwd());
    let cwd;
    let stats;
    try {
      cwd = realpathSync(resolvedCwd);
      stats = statSync(cwd);
    } catch {
      throw new Error(`Working directory does not exist: ${resolvedCwd}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${cwd}`);
    }

    const sessionId = requestedId || randomUUID().slice(0, 8);
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (existing.client.isAlive) {
        throw new Error(`Session '${sessionId}' already exists`);
      }
      clearTimeout(existing.agentEndTimer);
      this.sessions.delete(sessionId);
    }

    if (this.sessions.size >= this.maxSessions) {
      this.#evictDeadSessions();
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new Error(`Maximum active sessions (${this.maxSessions}) reached; close an existing session first`);
    }

    let sessionMode = "session-id";
    let piSessionId = sessionId;
    if (noSession) {
      sessionMode = "ephemeral";
      piSessionId = null;
    } else if (continueSession) {
      sessionMode = "continue";
      piSessionId = null;
    } else if (fork) {
      sessionMode = "fork";
      piSessionId = null;
    } else if (session) {
      sessionMode = "session";
      piSessionId = null;
    }

    const state = {
      sessionId,
      cwd,
      status: "idle",
      persisted: !noSession,
      sessionMode,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      provider: options.provider || null,
      model: options.model || null,
      seq: 0,
      events: [],
      assistantText: "",
      streamingText: "",
      toolCalls: [],
      lastError: null,
      exitInfo: null,
      waiters: new Set(),
      agentEndTimer: null,
      client: null,
    };

    const client = this.clientFactory({
      piCommand: this.piCommand,
      cwd,
      provider: options.provider,
      model: options.model,
      name: options.name,
      noSession,
      continueSession,
      session,
      fork,
      piSessionId,
      sessionDir: options.sessionDir,
      extraArgs: options.extraArgs,
      uiPolicy: options.uiPolicy || this.defaultUiPolicy,
      onEvent: (event) => this.#handleEvent(state, event),
      onExit: (info) => this.#handleExit(state, info),
    });

    state.client = client;
    client.start();
    this.sessions.set(sessionId, state);

    return {
      sessionId,
      cwd,
      status: state.status,
      pid: client.pid,
      persisted: state.persisted,
      sessionMode: state.sessionMode,
      provider: state.provider,
      model: state.model,
    };
  }

  async prompt(sessionId, options = {}) {
    const state = this.#requireSession(sessionId);
    const message = typeof options.message === "string" ? options.message : "";
    if (!message.trim()) {
      throw new Error("prompt requires a non-empty 'message'");
    }

    const mode = options.mode === "poll" ? "poll" : "wait";
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
    const includeTools = Boolean(options.includeTools);
    const startSeq = state.seq;

    // Subscribe BEFORE sending prompt to avoid missing a fast completion.
    let settlePromise = null;
    if (mode === "wait") {
      settlePromise = this.#waitForSettled(state, timeoutMs);
    }

    state.status = "running";
    state.streamingText = "";
    state.lastError = null;
    state.updatedAt = new Date().toISOString();

    const payload = { message };
    if (options.streamingBehavior) {
      payload.streamingBehavior = options.streamingBehavior;
    }

    let response;
    try {
      response = await state.client.sendCommand("prompt", payload);
    } catch (err) {
      state.status = state.client.isAlive ? "idle" : "closed";
      state.lastError = err instanceof Error ? err.message : String(err);
      this.#notifyWaiters(state, { reason: "error" });
      throw err;
    }

    const disposition = response?.data?.disposition || "started";
    if (disposition === "handled") {
      state.status = "idle";
      this.#notifyWaiters(state, { reason: "handled" });
      return {
        sessionId,
        status: "completed",
        disposition,
        cursor: state.seq,
        output: "",
        truncated: false,
      };
    }

    if (mode === "poll") {
      return {
        sessionId,
        status: state.status,
        disposition,
        cursor: startSeq,
      };
    }

    const outcome = await settlePromise;
    const polled = this.poll(sessionId, {
      sinceSeq: startSeq,
      includeTools,
      maxChars,
    });

    return {
      ...polled,
      disposition,
      timedOut: outcome.timedOut === true,
    };
  }

  poll(sessionId, options = {}) {
    const state = this.#requireSession(sessionId);
    const sinceSeq = Number.isInteger(options.sinceSeq) ? options.sinceSeq : 0;
    const includeTools = Boolean(options.includeTools);
    const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

    const deltaEvents = state.events.filter((e) => e.seq > sinceSeq);
    const assistantChunks = [];
    const tools = [];
    const errors = [];

    for (const entry of deltaEvents) {
      if (entry.kind === "assistant_message" && entry.text) {
        assistantChunks.push(entry.text);
      } else if (entry.kind === "tool") {
        tools.push(entry.summary);
      } else if (entry.kind === "error") {
        errors.push(entry.message);
      }
    }

    const rawOutput =
      assistantChunks.length > 0
        ? assistantChunks.join("\n\n")
        : state.status === "running"
          ? state.streamingText
          : "";
    const { text: output, truncated } = truncateText(rawOutput, maxChars);

    const result = {
      sessionId,
      status: state.status === "idle" ? "completed" : state.status,
      cursor: state.seq,
      output,
      truncated,
      eventCount: deltaEvents.length,
    };

    if (includeTools) {
      result.tools = tools;
    } else if (tools.length > 0) {
      result.toolCount = tools.length;
    }

    if (errors.length > 0 || state.lastError) {
      result.errors = errors.length > 0 ? errors : [state.lastError];
    }

    return result;
  }

  async steer(sessionId, options = {}) {
    const state = this.#requireSession(sessionId);
    const message = typeof options.message === "string" ? options.message : "";
    if (!message.trim()) {
      throw new Error("steer requires a non-empty 'message'");
    }
    const response = await state.client.sendCommand("steer", { message });
    return {
      sessionId,
      status: state.status,
      response: response.data ?? null,
    };
  }

  async followUp(sessionId, options = {}) {
    const state = this.#requireSession(sessionId);
    const message = typeof options.message === "string" ? options.message : "";
    if (!message.trim()) {
      throw new Error("followUp requires a non-empty 'message'");
    }
    const response = await state.client.sendCommand("follow_up", { message });
    return {
      sessionId,
      status: state.status,
      response: response.data ?? null,
    };
  }

  async abort(sessionId) {
    const state = this.#requireSession(sessionId);
    const response = await state.client.sendCommand("abort", {});
    return {
      sessionId,
      status: state.status,
      aborted: response.success !== false,
    };
  }

  async getState(sessionId) {
    const state = this.#requireSession(sessionId);
    let piState = null;
    if (state.client.isAlive) {
      const response = await state.client.sendCommand("get_state", {});
      piState = response.data ?? null;
    }
    return {
      sessionId,
      cwd: state.cwd,
      status: state.status,
      pid: state.client.pid,
      persisted: state.persisted,
      sessionMode: state.sessionMode,
      cursor: state.seq,
      lastError: state.lastError,
      piState,
    };
  }

  listSessions() {
    return Array.from(this.sessions.values()).map((state) => ({
      sessionId: state.sessionId,
      cwd: state.cwd,
      status: state.status,
      pid: state.client.pid,
      persisted: state.persisted,
      sessionMode: state.sessionMode,
      provider: state.provider,
      model: state.model,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      cursor: state.seq,
    }));
  }

  async closeSession(sessionId) {
    const state = this.#requireSession(sessionId);
    clearTimeout(state.agentEndTimer);
    await state.client.close();
    state.status = "closed";
    this.#notifyWaiters(state, { reason: "closed" });
    this.sessions.delete(sessionId);
    return { sessionId, closed: true };
  }

  async closeAll() {
    const ids = Array.from(this.sessions.keys());
    await Promise.all(ids.map((id) => this.closeSession(id).catch(() => {})));
  }

  #evictDeadSessions() {
    for (const [id, state] of this.sessions.entries()) {
      if (!state.client.isAlive) {
        clearTimeout(state.agentEndTimer);
        this.sessions.delete(id);
      }
    }
  }

  #requireSession(sessionId) {
    if (!sessionId || !this.sessions.has(sessionId)) {
      throw new Error(`Unknown sessionId: '${sessionId}'`);
    }
    return this.sessions.get(sessionId);
  }

  #pushEvent(state, entry) {
    state.seq += 1;
    state.updatedAt = new Date().toISOString();
    state.events.push({ seq: state.seq, ts: Date.now(), ...entry });
    if (state.events.length > MAX_EVENTS_PER_SESSION) {
      state.events.splice(0, state.events.length - MAX_EVENTS_PER_SESSION);
    }
  }

  #handleEvent(state, event) {
    const type = event?.type;
    if (!type) return;

    if (type === "agent_start" || type === "turn_start") {
      clearTimeout(state.agentEndTimer);
      state.status = "running";
      return;
    }

    if (type === "message_update") {
      const delta = extractDeltaText(event);
      if (delta) {
        state.streamingText += delta;
      }
      return;
    }

    if (type === "message_end") {
      const msg = event.message;
      const role = msg?.role;
      if (!role || role === "assistant") {
        const text = extractTextFromMessage(msg) || state.streamingText;
        state.streamingText = "";
        if (text) {
          state.assistantText = text;
          this.#pushEvent(state, {
            kind: "assistant_message",
            text,
            stopReason: msg?.stopReason || null,
          });
        }
        if (msg?.stopReason === "error" && msg?.errorMessage) {
          state.lastError = msg.errorMessage;
          this.#pushEvent(state, { kind: "error", message: msg.errorMessage });
        }
      }
      return;
    }

    if (type === "tool_execution_start") {
      this.#pushEvent(state, {
        kind: "tool",
        summary: {
          phase: "start",
          toolName: event.toolName || event.name || "unknown",
          toolCallId: event.toolCallId || null,
        },
      });
      return;
    }

    if (type === "tool_execution_end") {
      this.#pushEvent(state, {
        kind: "tool",
        summary: {
          phase: "end",
          toolName: event.toolName || event.name || "unknown",
          toolCallId: event.toolCallId || null,
          isError: Boolean(event.isError),
        },
      });
      return;
    }

    if (type === "extension_error" || type === "rpc_framing_error" || type === "rpc_parse_error") {
      const message = event.error || event.message || type;
      state.lastError = String(message);
      this.#pushEvent(state, { kind: "error", message: String(message) });
      return;
    }

    if (type === "extension_ui_request") {
      this.#pushEvent(state, {
        kind: "tool",
        summary: {
          phase: "ui_request_auto_handled",
          method: event.method || "unknown",
          title: event.title || null,
        },
      });
      return;
    }

    if (type === "agent_end") {
      // Wait briefly for agent_settled (pi 1.0+); if absent (older pi), settle cleanly.
      clearTimeout(state.agentEndTimer);
      state.agentEndTimer = setTimeout(() => {
        if (state.status === "running") {
          state.status = "idle";
          this.#notifyWaiters(state, { reason: "agent_end" });
        }
      }, AGENT_END_FALLBACK_MS);
      state.agentEndTimer.unref?.();
      return;
    }

    if (type === "agent_settled") {
      clearTimeout(state.agentEndTimer);
      state.status = "idle";
      this.#notifyWaiters(state, { reason: "agent_settled" });
    }
  }

  #handleExit(state, info) {
    clearTimeout(state.agentEndTimer);
    state.exitInfo = info;
    state.status = info.code === 0 ? "closed" : "error";
    if (info.code !== 0) {
      const detail = info.error?.message || info.stderrTail?.trim() || `exit code ${info.code}`;
      state.lastError = detail;
      this.#pushEvent(state, { kind: "error", message: detail });
    }
    this.#notifyWaiters(state, { reason: "exit" });
  }

  #waitForSettled(state, timeoutMs) {
    return new Promise((resolve) => {
      const waiter = {
        resolve: (outcome) => {
          clearTimeout(timer);
          state.waiters.delete(waiter);
          resolve(outcome);
        },
      };
      const timer = setTimeout(() => {
        state.waiters.delete(waiter);
        resolve({ reason: "timeout", timedOut: true });
      }, timeoutMs);
      timer.unref?.();
      state.waiters.add(waiter);
    });
  }

  #notifyWaiters(state, outcome) {
    for (const waiter of Array.from(state.waiters)) {
      waiter.resolve(outcome);
    }
  }
}
