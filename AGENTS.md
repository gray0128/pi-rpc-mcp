# AGENTS.md — pi-rpc-mcp

Lightweight zero-dependency MCP server directly wrapping `pi --mode rpc`.

## Architecture & AEL Contract
- Layers flow strictly downward: `entry` (`bin/pi-rpc-mcp.js`) -> `mcp` (`src/mcp-server.js`) -> `session` (`src/session-manager.js`) -> `rpc` (`src/rpc-client.js`) -> `framing` (`src/framing.js`).
- Before editing a source file, inspect its AEL contract: `ael --no-daemon contract <file>`.
- After editing, run `npm test` and `ael --no-daemon check --strict`.
- Do NOT run `ael pin` or `git commit`/`git push` without explicit user authorization.

## Hard Rules
- Never use `node:readline` for JSONL framing (breaks on U+2028/U+2029).
- Never write logs or diagnostics to `stdout` (MCP JSON-RPC stream only); use `stderr`.
- Keep runtime dependencies at zero (Node.js >= 20 built-ins only).
