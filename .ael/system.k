import ael
import ael.impl
import ael.ref

# ============================================================================
# Decisions
# ============================================================================

ael.Decision("direct_rpc_over_acp") {
    title = "Wrap pi --mode rpc directly without an ACP hop"
    statement = "The MCP server spawns pi --mode rpc directly over stdio instead of chaining MCP -> ACP -> pi-acp -> pi --mode rpc."
    governs = [ref.component("rpc"), ref.interface("pi_rpc_wire")]
    rationale = "Eliminates a redundant protocol translation layer, preserves native pi RPC semantics (disposition, steer, agent_settled, extension_ui_request), and keeps zero external runtime dependencies."
    rejected_alternatives = {
        "mcacp + pi-acp": "Adds two protocol translation layers and adapter version skew.",
        "one-shot pi -p": "Loses multi-turn session state, live steering, and incremental polling."
    }
}

ael.Decision("strict_lf_framing") {
    title = "Split JSONL strictly on 0x0A LF bytes"
    statement = "All stdio JSONL streams for both pi --mode rpc and MCP use a byte-level LF splitter and never Node.js readline."
    governs = [ref.component("framing"), ref.invariant("lf_only_jsonl")]
    rationale = "Node.js readline treats Unicode U+2028 and U+2029 as line breaks even though both are valid inside JSON string literals, corrupting protocol frames."
    rejected_alternatives = {
        "node:readline": "Splits on U+2028 and U+2029 inside valid JSON string literals."
    }
}

ael.Decision("layer_isolation") {
    title = "Enforce acyclic downward layering from entry to framing"
    statement = "Dependencies flow strictly downward: entry -> mcp -> session -> rpc -> framing. mcp must not bypass session to touch rpc directly."
    governs = [ref.component("framing"), ref.component("rpc"), ref.component("session"), ref.component("mcp"), ref.component("entry")]
    rationale = "Keeps subprocess lifecycle, event buffering, and soft-timeout coordination centralized in SessionManager while isolating MCP JSON-RPC transport concerns."
    rejected_alternatives = {
        "direct rpc in mcp": "Scatters session state and risks leaking subprocess handles on soft timeout."
    }
}

# ============================================================================
# Interfaces
# ============================================================================

ael.Interface("pi_rpc_wire") {
    title = "pi --mode rpc JSONL Wire Protocol"
    mechanism = "wire"
    statement = "Bidirectional LF-delimited JSONL over child stdin/stdout supporting id-correlated commands, async session events, and extension_ui_request/extension_ui_response."
    preserves = [ref.invariant("lf_only_jsonl"), ref.invariant("headless_ui_never_deadlocks")]
}

ael.Interface("mcp_stdio_tools") {
    title = "MCP JSON-RPC 2.0 Stdio Tool Surface"
    mechanism = "wire"
    statement = "Newline-delimited JSON-RPC 2.0 over process stdin/stdout exposing 8 pi session tools with read-only annotations; stdout carries protocol frames only and diagnostics go to stderr."
    preserves = [ref.invariant("lf_only_jsonl")]
}

# ============================================================================
# Components
# ============================================================================

ael.Component("framing") {
    title = "Strict JSONL Framing"
    statement = "Byte-level LF-only JSONL encoder and line splitter shared by the pi RPC client and MCP server."
    preserves = [ref.invariant("lf_only_jsonl")]
    forbids = [
        ael.Forbid(ref.component("rpc")) {
            reason = "Framing is the leaf protocol primitive."
            per = [ref.decision("layer_isolation")]
        }
        ael.Forbid(ref.component("session")) {
            reason = "Framing must remain independent of session state."
            per = [ref.decision("layer_isolation")]
        }
        ael.Forbid(ref.component("mcp")) {
            reason = "Framing must remain independent of MCP dispatch."
            per = [ref.decision("layer_isolation")]
        }
        ael.Forbid(ref.component("entry")) {
            reason = "Framing must never depend on the CLI entrypoint."
            per = [ref.decision("layer_isolation")]
        }
    ]
}

ael.Component("rpc") {
    title = "Pi RPC Subprocess Client"
    statement = "Spawns pi --mode rpc, correlates command IDs, streams session events, auto-resolves headless extension_ui_request dialogs, and performs orderly stdin-close shutdown."
    implements = [ref.interface("pi_rpc_wire")]
    uses = [
        ael.Use(ref.component("framing")) {
            purpose = "Encodes outgoing RPC commands and splits child stdout strictly on LF."
        }
    ]
    forbids = [
        ael.Forbid(ref.component("session")) {
            reason = "RPC client owns one subprocess and must not depend on multi-session orchestration."
            per = [ref.decision("layer_isolation")]
        }
        ael.Forbid(ref.component("mcp")) {
            reason = "RPC client must remain MCP-agnostic."
            per = [ref.decision("layer_isolation")]
        }
        ael.Forbid(ref.component("entry")) {
            reason = "RPC client must not depend on the CLI entrypoint."
            per = [ref.decision("layer_isolation")]
        }
    ]
}

ael.Component("session") {
    title = "Stateful Pi Session Manager"
    statement = "Manages concurrent pi RPC sessions, bounded incremental event cursors, soft-timeout wait/poll switching, handled-disposition short-circuiting, and output truncation."
    uses = [
        ael.Use(ref.component("rpc")) {
            purpose = "Creates and drives PiRpcClient subprocesses."
        }
    ]
    forbids = [
        ael.Forbid(ref.component("mcp")) {
            reason = "Session management must remain transport-independent."
            per = [ref.decision("layer_isolation")]
        }
        ael.Forbid(ref.component("entry")) {
            reason = "Session management must not depend on the CLI entrypoint."
            per = [ref.decision("layer_isolation")]
        }
    ]
}

ael.Component("mcp") {
    title = "MCP Stdio Server"
    statement = "Zero-dependency MCP JSON-RPC 2.0 server over stdin/stdout dispatching tool calls to SessionManager and annotating read-only tools."
    implements = [ref.interface("mcp_stdio_tools")]
    uses = [
        ael.Use(ref.component("framing")) {
            purpose = "Frames MCP JSON-RPC messages strictly on LF."
        }
    ]
    forbids = [
        ael.Forbid(ref.component("rpc")) {
            reason = "MCP layer must route all subprocess interaction through SessionManager."
            per = [ref.decision("layer_isolation")]
        }
        ael.Forbid(ref.component("entry")) {
            reason = "MCP server must not depend on the CLI entrypoint."
            per = [ref.decision("layer_isolation")]
        }
    ]
}

ael.Component("entry") {
    title = "CLI Entrypoint"
    statement = "Parses environment configuration, wires SessionManager and McpServer, and handles SIGINT/SIGTERM graceful shutdown."
    uses = [
        ael.Use(ref.component("session")) {
            purpose = "Instantiates SessionManager with environment limits."
        }
        ael.Use(ref.component("mcp")) {
            purpose = "Starts McpServer on process stdio."
        }
    ]
}

# ============================================================================
# Operations
# ============================================================================

ael.Operation(ref.component("rpc"), "send_command") {
    title = "Send Correlated RPC Command"
    statement = "Writes one id-tagged JSONL command to pi stdin and resolves or rejects when the matching response arrives or times out."
}

ael.Operation(ref.component("session"), "prompt_and_poll") {
    title = "Prompt with Soft-Timeout and Incremental Poll"
    statement = "Subscribes before sending prompt, short-circuits disposition='handled', and returns status='running' on soft timeout so callers continue via incremental poll."
    preserves = [ref.invariant("soft_timeout_preserves_running_session")]
}

ael.Operation(ref.component("mcp"), "handle_request") {
    title = "Dispatch MCP JSON-RPC Request"
    statement = "Handles initialize, ping, tools/list, and tools/call while keeping stdout strictly valid JSON-RPC."
}

# ============================================================================
# Invariants
# ============================================================================

ael.Invariant("lf_only_jsonl") {
    title = "Strict LF JSONL Splitting"
    category = "safety"
    statement = "Unicode U+2028 and U+2029 inside JSON strings never split frames, CRLF is tolerated, and lines exceeding maxLineBytes throw immediately."
    scope = [ref.component("framing")]
}

ael.Invariant("headless_ui_never_deadlocks") {
    title = "Headless Extension UI Auto-Resolution"
    category = "liveness"
    statement = "Under default uiPolicy='cancel', any extension_ui_request from pi RPC immediately receives extension_ui_response { id, cancelled: true } so headless runs never hang."
    scope = [ref.component("rpc")]
}

ael.Invariant("soft_timeout_preserves_running_session") {
    title = "Soft Timeout Preserves Running Session"
    category = "liveness"
    statement = "When pi_prompt in wait mode hits timeoutMs while pi is still running, it returns status='running' and timedOut=true without killing the subprocess so pi_poll can collect completion."
    scope = [ref.component("session")]
}

# ============================================================================
# Bindings
# ============================================================================

impl.Bind(ref.component("framing")) {
    owns = [impl.glob("src/framing.js")]
    code = [
        impl.symbol("JsonlLineSplitter")
        impl.symbol("encodeJsonl")
    ]
}

impl.Bind(ref.component("rpc")) {
    owns = [impl.glob("src/rpc-client.js")]
    code = [
        impl.symbol("PiRpcClient")
        impl.symbol("buildPiArgs")
    ]
}

impl.Bind(ref.component("session")) {
    owns = [impl.glob("src/session-manager.js")]
    code = [
        impl.symbol("SessionManager")
    ]
}

impl.Bind(ref.component("mcp")) {
    owns = [impl.glob("src/mcp-server.js")]
    code = [
        impl.symbol("McpServer")
        impl.symbol("createToolDefinitions")
    ]
}

impl.Bind(ref.component("entry")) {
    owns = [impl.glob("bin/pi-rpc-mcp.js")]
    code = [
        impl.symbol("createRuntime")
    ]
}

impl.Bind(ref.component("rpc").operation("send_command")) {
    code = [impl.symbol("PiRpcClient::sendCommand", file = "src/rpc-client.js")]
    verified_by = [
        impl.symbol("rpc_client::correlates_commands_and_auto_cancels_headless_extension_ui_requests", file = "tests/rpc-client.test.js")
    ]
}

impl.Bind(ref.component("session").operation("prompt_and_poll")) {
    code = [
        impl.symbol("SessionManager::prompt", file = "src/session-manager.js")
        impl.symbol("SessionManager::poll", file = "src/session-manager.js")
    ]
    verified_by = [
        impl.symbol("session_manager::handles_wait_mode_handled_disposition_steer_and_orderly_close", file = "tests/session-manager.test.js")
        impl.symbol("session_manager::returns_running_on_soft_timeout_and_completes_via_incremental_poll", file = "tests/session-manager.test.js")
    ]
}

impl.Bind(ref.component("mcp").operation("handle_request")) {
    code = [impl.symbol("McpServer::handleRequest", file = "src/mcp-server.js")]
    verified_by = [
        impl.symbol("mcp_server::handles_initialize_tools_list_and_end_to_end_pi_tool_calls", file = "tests/mcp-server.test.js")
    ]
}

impl.Bind(ref.invariant("lf_only_jsonl")) {
    verified_by = [
        impl.symbol("framing::preserves_unicode_line_separators_inside_json_strings", file = "tests/framing.test.js")
        impl.symbol("framing::strips_crlf_and_rejects_oversized_lines", file = "tests/framing.test.js")
    ]
}

impl.Bind(ref.invariant("headless_ui_never_deadlocks")) {
    verified_by = [
        impl.symbol("rpc_client::correlates_commands_and_auto_cancels_headless_extension_ui_requests", file = "tests/rpc-client.test.js")
    ]
}

impl.Bind(ref.invariant("soft_timeout_preserves_running_session")) {
    verified_by = [
        impl.symbol("session_manager::returns_running_on_soft_timeout_and_completes_via_incremental_poll", file = "tests/session-manager.test.js")
    ]
}
