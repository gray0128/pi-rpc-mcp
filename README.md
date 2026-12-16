# pi-rpc-mcp

Lightweight, zero-dependency MCP server directly wrapping `pi --mode rpc` over stdio.

## Features

- **Direct `pi --mode rpc` bridge**: No ACP hop, zero external runtime dependencies (Node.js >= 20).
- **Strict LF-only JSONL framing**: Avoids `node:readline` U+2028/U+2029 corruption.
- **Multi-session & async polling**: `pi_prompt` supports `wait` (with non-destructive 12s soft timeout returning `status: "running"`, staying safely under desktop MCP client RPC cutoffs) and `poll` modes, plus incremental `pi_poll` with output truncation (`maxChars`).
- **Disk session persistence & recovery**: Persistent sessions bind `sessionId` to `pi --session-id` automatically so re-calling `pi_start_session({ cwd, sessionId })` after an MCP restart resumes the on-disk session; also supports `continueSession` (`--continue`), `session` (`--session`), and `fork` (`--fork`).
- **Headless & lifecycle safety**: Auto-resolves `extension_ui_request` dialogs (`cancelled: true`), guards stdio `EPIPE` errors, and reaps subprocess trees on `stdin` EOF/close or signals (`SIGINT`, `SIGTERM`, `SIGHUP`).
- **AEL 0.3.0 guarded**: `.ael/system.k` enforces layering, protocol invariants, and test verifiers.

## Exposed MCP Tools

| Tool | Read-Only | Purpose |
| :--- | :---: | :--- |
| `pi_start_session` | No | Start or resume `pi --mode rpc` in a target `cwd` (`sessionId`, `continueSession`, `session`, `fork`, `noSession`) |
| `pi_prompt` | No | Send a prompt (`wait` with soft timeout or `poll`) |
| `pi_poll` | Yes | Fetch incremental output/tools since `sinceSeq` |
| `pi_steer` | No | Send a live steering instruction during a run |
| `pi_abort` | No | Abort the active turn without closing the session |
| `pi_get_state` | Yes | Query live `pi` state and local session metadata |
| `pi_list_sessions` | Yes | List active managed sessions |
| `pi_close_session` | No | Orderly close (`stdin.end()`) and terminate subprocess tree |

## Gemini Desktop Local MCP Setup

- **Name**: `pi-rpc`
- **Command**:
  ```bash
  /usr/bin/env PI_COMMAND=/Users/libo/.local/bin/pi /opt/homebrew/bin/node /Users/libo/Documents/github/pi-rpc-mcp/bin/pi-rpc-mcp.js
  ```
- **Permissions**: Check **Grant full file access** so `pi` can access your repositories and `~/.pi` config across sessions.

## Environment Variables

- `PI_COMMAND`: Path to `pi` executable (default: `pi`).
- `PI_RPC_MCP_MAX_SESSIONS`: Max concurrent sessions (default: `8`).
- `PI_RPC_MCP_DEFAULT_TIMEOUT_MS`: Soft wait timeout for `pi_prompt` in ms (default: `12000`).
- `PI_RPC_MCP_UI_POLICY`: Headless `extension_ui_request` policy (`cancel` by default).

## Development & Verification

```bash
npm test
ael --no-daemon check --strict
ael --no-daemon vet
```
