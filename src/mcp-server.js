import { encodeJsonl, JsonlLineSplitter } from "./framing.js";

const SERVER_INFO = {
  name: "pi-rpc-mcp",
  version: "0.1.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

export function createToolDefinitions() {
  return [
    {
      name: "pi_start_session",
      description:
        "Start or resume a headless pi --mode rpc session in a target working directory. Returns sessionId for subsequent prompt, poll, steer, abort, or close calls. When noSession is false (default), sessionId is bound to pi --session-id on disk so re-calling pi_start_session with the same cwd and sessionId after an MCP restart resumes the session.",
      inputSchema: {
        type: "object",
        properties: {
          cwd: {
            type: "string",
            description: "Absolute path to the repository or working directory for pi.",
          },
          sessionId: {
            type: "string",
            description:
              "Optional session identifier ([A-Za-z0-9._-]). Generated if omitted; bound to pi --session-id in persistent mode for idempotent recovery across MCP restarts.",
          },
          continueSession: {
            type: "boolean",
            description:
              "If true, pass --continue to resume the most recent on-disk session for cwd.",
          },
          session: {
            type: "string",
            description:
              "Optional existing pi session file path or full/partial ID passed as --session.",
          },
          fork: {
            type: "string",
            description:
              "Optional existing pi session file path or full/partial ID to fork via --fork.",
          },
          provider: {
            type: "string",
            description: "Optional model provider override passed as --provider.",
          },
          model: {
            type: "string",
            description: "Optional model override passed as --model.",
          },
          name: {
            type: "string",
            description: "Optional session display name passed as --name.",
          },
          noSession: {
            type: "boolean",
            description: "If true, pass --no-session so pi does not persist session history on disk.",
          },
          sessionDir: {
            type: "string",
            description: "Optional custom --session-dir path.",
          },
        },
        required: ["cwd"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: "pi_prompt",
      description:
        "Send a prompt to an active pi session. In 'wait' mode (default), waits up to timeoutMs and returns cleanly with status='running' on soft timeout so you can continue with pi_poll. Use 'poll' mode to start asynchronously.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID from pi_start_session." },
          message: { type: "string", description: "Prompt text to send to pi." },
          mode: {
            type: "string",
            enum: ["wait", "poll"],
            description: "'wait' blocks until settled or timeoutMs; 'poll' returns immediately.",
          },
          streamingBehavior: {
            type: "string",
            enum: ["steer", "followUp"],
            description: "Required by pi if sending a prompt while a run is already streaming.",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1000,
            maximum: 600000,
            description:
              "Soft wait timeout in milliseconds (default 12000; stays below desktop MCP client hard RPC timeouts while preserving single-call completion for quick turns).",
          },
          includeTools: {
            type: "boolean",
            description: "Include tool execution summaries in the response.",
          },
          maxChars: {
            type: "integer",
            minimum: 500,
            maximum: 100000,
            description: "Maximum assistant output characters to return (default 12000).",
          },
        },
        required: ["sessionId", "message"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: "pi_poll",
      description:
        "Poll incremental output, status, and optional tool summaries from a pi session since the previous cursor.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID to inspect." },
          sinceSeq: {
            type: "integer",
            minimum: 0,
            description: "Cursor returned by the previous pi_prompt or pi_poll call.",
          },
          includeTools: {
            type: "boolean",
            description: "Include tool execution start/end summaries.",
          },
          maxChars: {
            type: "integer",
            minimum: 500,
            maximum: 100000,
            description: "Maximum output characters to return (default 12000).",
          },
        },
        required: ["sessionId"],
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "pi_steer",
      description: "Send a live steering instruction to an in-flight pi run.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID of the running pi process." },
          message: { type: "string", description: "Steering instruction." },
        },
        required: ["sessionId", "message"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: "pi_abort",
      description: "Abort the currently active turn in a pi session without closing the session.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID to abort." },
        },
        required: ["sessionId"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "pi_get_state",
      description: "Query live pi RPC state (get_state) along with local session metadata.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID to query." },
        },
        required: ["sessionId"],
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "pi_list_sessions",
      description: "List all active pi RPC sessions managed by this MCP server.",
      inputSchema: {
        type: "object",
        properties: {},
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: "pi_close_session",
      description: "Gracefully close a pi session and terminate its subprocess.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID to close." },
        },
        required: ["sessionId"],
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  ];
}

export class McpServer {
  constructor(sessionManager, options = {}) {
    this.sessionManager = sessionManager;
    this.input = options.input || process.stdin;
    this.output = options.output || process.stdout;
    this.stderr = options.stderr || process.stderr;
    this.onClose = typeof options.onClose === "function" ? options.onClose : null;
    this.tools = createToolDefinitions();
    this.splitter = new JsonlLineSplitter((line) => {
      void this.#handleLine(line);
    });
  }

  start() {
    let closed = false;
    const handleTransportClose = () => {
      if (closed) return;
      closed = true;
      if (this.onClose) {
        void this.onClose();
      } else {
        void this.sessionManager.closeAll();
      }
    };

    this.stderr.on?.("error", () => {});

    this.input.on("data", (chunk) => {
      try {
        this.splitter.push(chunk);
      } catch (err) {
        this.#logError(`Framing error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    this.input.on("end", handleTransportClose);
    this.input.on("close", handleTransportClose);
    this.input.on("error", (err) => {
      this.#logError(`Input stream error: ${err instanceof Error ? err.message : String(err)}`);
      handleTransportClose();
    });
    this.output.on("error", (err) => {
      if (err?.code !== "EPIPE" && err?.code !== "ERR_STREAM_DESTROYED") {
        this.#logError(`Output stream error: ${err instanceof Error ? err.message : String(err)}`);
      }
      handleTransportClose();
    });
    return this;
  }

  async handleRequest(message) {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: message?.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const { id, method, params } = message;
    const isNotification = id === undefined;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    try {
      if (method === "initialize") {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: SERVER_INFO,
          },
        };
      }

      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }

      if (method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: this.tools },
        };
      }

      if (method === "tools/call") {
        const name = params?.name;
        const args = params?.arguments || {};
        const toolResult = await this.#dispatchTool(name, args);
        return {
          jsonrpc: "2.0",
          id,
          result: toolResult,
        };
      }

      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  async #dispatchTool(name, args) {
    try {
      let data;
      switch (name) {
        case "pi_start_session":
          data = this.sessionManager.startSession(args);
          break;
        case "pi_prompt":
          data = await this.sessionManager.prompt(args.sessionId, args);
          break;
        case "pi_poll":
          data = this.sessionManager.poll(args.sessionId, args);
          break;
        case "pi_steer":
          data = await this.sessionManager.steer(args.sessionId, args);
          break;
        case "pi_abort":
          data = await this.sessionManager.abort(args.sessionId);
          break;
        case "pi_get_state":
          data = await this.sessionManager.getState(args.sessionId);
          break;
        case "pi_list_sessions":
          data = { sessions: this.sessionManager.listSessions() };
          break;
        case "pi_close_session":
          data = await this.sessionManager.closeSession(args.sessionId);
          break;
        default:
          return {
            isError: true,
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
          };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }

  async #handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.#writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const response = await this.handleRequest(message);
    if (response !== null) {
      this.#writeResponse(response);
    }
  }

  #writeResponse(payload) {
    if (this.output.destroyed || this.output.writableEnded) return;
    try {
      this.output.write(encodeJsonl(payload));
    } catch {
      // Output stream closed; transport close handler cleans up sessions.
    }
  }

  #logError(message) {
    if (this.stderr.destroyed || this.stderr.writableEnded) return;
    try {
      this.stderr.write(`[pi-rpc-mcp] ${message}\n`);
    } catch {
      // Ignore stderr write errors during teardown.
    }
  }
}
