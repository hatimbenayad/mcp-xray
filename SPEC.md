# `mcp-xray` — Architecture & Specification (`SPEC.md`)

> Zero-config, 100% local-first **MCP Token Spy & Schema Pruner** CLI and transparent proxy for Model Context Protocol (`stdio` and Streamable HTTP) servers.

---

## 1. Non-Negotiable Constraints

1. **100% Local-First & Deterministic**
   - Zero cloud calls, zero LLM calls, zero external telemetry, zero paid APIs.
   - Token counting, schema pruning, tool filtering, and response truncation run deterministically in-process in milliseconds.
2. **Zero-Friction Drop-In**
   - Any existing MCP client configuration can wrap an upstream server without modifying the server:
     ```bash
     npx -y mcp-xray -- <existing-mcp-command> [args...]
     ```
   - Supports direct CLI flags as well as declarative `mcp-xray.json` profiles.
3. **Protocol-Safe & Wire-Transparent**
   - `stdio` transport uses strict newline-delimited UTF-8 JSON-RPC 2.0 over `stdin`/`stdout` (tolerating `\r\n` on input, emitting `\n` on output).
   - **Stdout sanctity:** All `mcp-xray` diagnostics, banners, and warnings are written exclusively to `stderr` so JSON-RPC frames on `stdout` are never corrupted.
   - **MCP Spec Compatibility:**
     - Supports **`2026-07-28`** stateless MCP features (`_meta` propagation, `server/discover`, stateless `tools/list` / `tools/call` without requiring an `initialize` round-trip).
     - Maintains full backwards compatibility with **`2025-11-25`** and **`2025-03-26`** stateful `initialize` -> `notifications/initialized` handshakes and `nextCursor` pagination.
     - Supports **Streamable HTTP** (`http://` / `https://`) servers via JSON and `text/event-stream` (SSE) responses with `MCP-Protocol-Version` and `MCP-Session-Id` header handling.
   - Unmodified frames are forwarded verbatim; modified frames preserve `jsonrpc`, `id`, and `_meta` fields.
4. **Minimalist Terminal Aesthetic**
   - High-contrast monochrome primary typography with subtle steel-blue accents and muted gold highlights for savings/warnings.
   - Respects `NO_COLOR`, `FORCE_COLOR`, and non-TTY streams.

---

## 2. Architecture & Data Flow

```text
┌────────────────────┐      JSON-RPC 2.0 (stdio)      ┌──────────────────────────────┐
│  MCP Client        │ ─────────────────────────────▶ │          mcp-xray            │
│  (Claude Code,     │ ◀───────────────────────────── │  ┌────────────────────────┐  │
│   Cursor, Codex,   │   pruned tools/list & trimmed  │  │ JsonRpcLineFramer      │  │
│   OpenCode)        │   tools/call responses         │  │ Tokenizer (local BPE)  │  │
└────────────────────┘                                │  │ SchemaPruner           │  │
                                                      │  │ ResponseTruncator      │  │
                                                      │  └───────────┬────────────┘  │
                                                      │              │ JSONL events  │
                                                      │              ▼               │
                                                      │  ~/.mcp-xray/sessions/*.jsonl│
                                                      └──────┬───────▲───────────────┘
                                                             │       │
                                            stdio / HTTP     ▼       │    tail (read-only)
                                                      ┌──────┴───────┴───────┐  ┌──────────────┐
                                                      │ Upstream MCP Server  │  │ mcp-xray top │
                                                      └──────────────────────┘  └──────────────┘
```

### Module Layout (`src/`)

| Module | Responsibility |
| --- | --- |
| `src/cli.ts` | CLI entry point (`audit`, `proxy`, `top`, `init`) + default `mcp-xray -- <cmd>` routing |
| `src/protocol/jsonrpc.ts` | Incremental newline-delimited JSON-RPC 2.0 framer, parser, serializer, and type guards |
| `src/protocol/mcp.ts` | MCP types (`2026-07-28`, `2025-11-25`, `2025-03-26`), `stdio` client, and Streamable HTTP client |
| `src/tokenizer.ts` | Local BPE token counter (`o200k`, `cl100k`, and calibrated local `claude` model) with bounded caching |
| `src/pruner.ts` | Deterministic `tools/list` & `server/discover` schema minifier, glob allow/deny filter, and savings metrics |
| `src/truncator.ts` | Token-budget `tools/call` response limiter with JSON-aware shrinking and standardized notice |
| `src/proxy.ts` | Transparent bidirectional `stdio` (and Streamable HTTP bridge) proxy + JSONL session telemetry writer |
| `src/audit.ts` | Multi-format MCP config loader (`.mcp.json`, Claude Desktop, Cursor) + Token Bill table & JSON reporter |
| `src/tui.ts` | Live `mcp-xray top` ANSI terminal dashboard tailing `~/.mcp-xray/sessions/` |
| `src/config.ts` | `mcp-xray.json` schema validation, discovery, rule merging, and `init` profile generator |

---

## 3. CLI Interface Specification

### 3.1 `mcp-xray audit [config-path] [-- <cmd> [args...]]`
Inspects one server (`-- <cmd> [args...]`, or `--url <http-url>`) or all servers declared in an MCP config file (`.mcp.json`, `claude_desktop_config.json`, `.cursor/mcp.json`, `~/.claude.json`).

- **Flags:**
  - `--url <url>` — Audit a Streamable HTTP MCP server directly.
  - `--header <Key:Value>` — Repeatable custom HTTP header for Streamable HTTP servers.
  - `--server <name>` — Filter to a specific server name from the config file.
  - `--model <cl100k|o200k|claude>` — Tokenizer model (default: `o200k`).
  - `--context-window <n>` — Context window denominator for `% Context` column (default: `200000`).
  - `--max-desc-chars <n>` — Max description length used for projected pruning savings (default: `160`).
  - `--strip-optional-descriptions` — Include optional primitive parameter description stripping in savings estimate.
  - `--top-tools <n>` — Display top N heaviest individual tools across audited servers (default: `10`).
  - `--timeout <ms>` — Per-server handshake/list timeout (default: `15000`).
  - `--protocol <auto|2026-07-28|2025-11-25|2025-03-26>` — Protocol negotiation mode (default: `auto`).
  - `--json` — Emit deterministic structured JSON report to `stdout` for CI/automation.
- **Output Table Columns (ranked descending by Total Tokens):**
  - `Server` | `Tools` | `Total Tokens` | `Heaviest Tool` | `% of 200k` | `Pruned Est. (Savings)`

### 3.2 `mcp-xray proxy [options] -- <cmd> [args...]`
Also invoked as default when running `mcp-xray [options] -- <cmd> [args...]`.

- **Flags:**
  - `--name <name>` — Display/config name for the upstream server (inferred from command if omitted).
  - `--url <url>` — Proxy local `stdio` client to an upstream Streamable HTTP MCP server.
  - `--header <Key:Value>` — Repeatable HTTP header when using `--url`.
  - `--allow <globs>` — Comma-separated tool allowlist (`*` and `?` globs).
  - `--deny <globs>` — Comma-separated tool denylist (`*` and `?` globs; takes precedence over `--allow`).
  - `--prune-schemas` — Enable deterministic schema & description minification on `tools/list` and `server/discover`.
  - `--max-desc-chars <n>` — Max characters per description when pruning (default: `160`).
  - `--strip-optional-descriptions` — Strip descriptions on self-explanatory optional primitive parameters.
  - `--max-response-tokens <n>` — Truncate oversized `tools/call` responses above `n` tokens.
  - `--model <cl100k|o200k|claude>` — Tokenizer model (default: `o200k`).
  - `--config <path>` — Path to `mcp-xray.json` (auto-loads `./mcp-xray.json` if present).
  - `--session-dir <dir>` — Telemetry output directory (default: `~/.mcp-xray/sessions`).
  - `--quiet` — Suppress startup summary line on `stderr`.
- **Policy Enforcement:**
  - Filtered tools are omitted from `tools/list` and `server/discover` results.
  - If a client invokes a denied tool via `tools/call`, the proxy returns a JSON-RPC error (`code: -32601`, `"Tool '<name>' is blocked by mcp-xray policy"`) rather than forwarding it upstream.

### 3.3 `mcp-xray top [options]`
Live read-only terminal dashboard tailing `~/.mcp-xray/sessions/*.jsonl`.

- **Flags:**
  - `--session-dir <dir>` — Override session log directory.
  - `--refresh <ms>` — Poll/render interval in ms (default: `500`).
  - `--once` — Render a single frame to `stdout` and exit (non-interactive snapshot).
- **Dashboard Sections:**
  1. **Active MCP Servers:** server name, session status (`LIVE` / `IDLE`), protocol, tool count, schema tokens, call tokens, total burn, and cumulative tokens saved.
  2. **Top 10 Heaviest Tools:** ranked by token impact (schema cost + call volume), showing original vs. pruned footprint.
  3. **Recent `tools/call` Feed:** timestamp, server, tool name, latency (ms), request/response token delta, and `[TRUNC]` / `[ERR]` indicators.
- **Keybindings (interactive TTY):** `q` / `Ctrl+C` quit, `r` force reload.

### 3.4 `mcp-xray init [config-path]`
Scans the current directory and standard client paths (`.mcp.json`, `.cursor/mcp.json`, `~/.cursor/mcp.json`, `~/.claude.json`, Claude Desktop config) and writes a starter `mcp-xray.json`.

- **Flags:**
  - `--output <path>` — Output file path (default: `./mcp-xray.json`).
  - `--force` — Overwrite existing `mcp-xray.json`.
  - `--no-audit` — Skip live server inspection and generate static template from discovered server names.
  - `--model <cl100k|o200k|claude>` — Tokenizer for live profiling (default: `o200k`).
  - `--timeout <ms>` — Per-server timeout during discovery audit (default: `10000`).

---

## 4. Deterministic Schema Pruner (`src/pruner.ts`)

All transformations MUST keep every tool `inputSchema` valid JSON Schema and preserve every `required` parameter's name, type, constraints, and semantic intent:

1. **Tool Filtering:**
   - Glob matching (`*` matches any sequence, `?` matches one character, case-sensitive by default).
   - If `allow` is specified and non-empty, keep only matching tools.
   - If `deny` is specified and non-empty, drop any matching tools (`deny` wins on conflict).
2. **Schema Boilerplate Removal:**
   - Remove `$schema`, `$id`, and `$comment`.
   - Remove redundant `additionalProperties: false` on object schemas that declare explicit `properties` (preserve non-boolean `additionalProperties` schemas and `additionalProperties: true`).
   - Remove empty or whitespace-only `description` fields and empty `required: []` arrays.
   - Remove redundant `title` fields when they merely restate the property key (case/separator-insensitive match, e.g. `user_id` -> `"User Id"`).
   - Preserve `$defs`, `definitions`, `$ref`, `type`, `properties`, `required`, `items`, `enum`, `const`, `default`, `format`, `anyOf`, `oneOf`, `allOf`, `not`, `minimum`, `maximum`, `minLength`, `maxLength`, `pattern`, `minItems`, `maxItems`, `uniqueItems`.
3. **Description Compaction:**
   - Strip repetitive boilerplate lead-ins iteratively (case-insensitive):
     - `"This tool allows you to "`, `"This tool enables you to "`, `"This tool lets you "`, `"Use this tool to "`, `"Use this tool when you want to "`, `"A tool that "`, `"A tool to "`, `"Tool that "`, `"Tool to "`, `"Tool for "`, `"Allows you to "`, `"Enables you to "`.
   - Strip inline example tails (`"Example: ..."`, `"For example, ..."`, `"e.g., ..."`, fenced markdown code blocks) when the description exceeds `maxDescChars` or contains verbose multi-line examples.
   - Collapse repeated whitespace/newlines into single spaces and capitalize the leading character after lead-in removal.
   - Clamp cleanly to `maxDescChars` (default `160`) on a sentence or word boundary with an ellipsis (`…`).
4. **Optional Primitive Parameter Descriptions (`--strip-optional-descriptions`):**
   - For any property **not** listed in its parent object's `required` array, whose schema `type` is primitive (`string`, `number`, `integer`, `boolean`), and whose key matches a curated self-explanatory set (`id`, `limit`, `offset`, `query`, `path`, `url`, `page`, `cursor`, `count`, `sort`, `order`, `format`, `timeout`, `verbose`, `debug`, `file`, `dir`, `name`, `key`):
     - Drop `description` while preserving `type`, `enum`, `default`, `format`, and numeric/string bounds.
5. **Metrics Reporting:**
   - Compute exact `tokensBefore`, `tokensAfter`, `tokensSaved`, and `percentSaved` per tool and across the full `tools/list` payload.

---

## 5. Smart Response Truncator (`src/truncator.ts`)

When `--max-response-tokens <n>` is active on `tools/call` responses:

1. Measure total tokens of `result` (all text/resource content blocks and `structuredContent` if present).
2. If `totalTokens <= maxResponseTokens`, forward untouched.
3. Otherwise:
   - Append a standardized notice:
     ```text
     [mcp-xray: truncated 14,200 -> 2,000 tokens]
     ```
     (numbers formatted with `en-US` thousands separators).
   - Reserve token budget for the notice first.
   - If a text block contains valid JSON (object or array), shrink large arrays (keeping leading items + truncation marker) and oversized string fields first before falling back to binary-search token-exact prefix slicing on a newline/word boundary.
   - Guarantee final serialized content token count `<= maxResponseTokens` (accounting for the notice itself).

---

## 6. Session Telemetry Format (`~/.mcp-xray/sessions/<id>.jsonl`)

Each line is a self-contained UTF-8 JSON object:

```json
{
  "ts": "2026-12-29T03:05:12.140Z",
  "sessionId": "20261229-030512-a1b2c3",
  "pid": 14820,
  "server": "github",
  "event": "tools_list | tools_call | server_discover | session_start | session_end | rpc_error",
  "method": "tools/list",
  "protocolVersion": "2026-07-28",
  "tool": "search_code",
  "requestTokens": 42,
  "tokensBefore": 18420,
  "tokensAfter": 6120,
  "tokensSaved": 12300,
  "bytesBefore": 72100,
  "bytesAfter": 23980,
  "bytesSaved": 48120,
  "toolCountBefore": 42,
  "toolCountAfter": 18,
  "latencyMs": 114,
  "pruned": true,
  "truncated": false,
  "tools": [{ "name": "search_code", "tokensBefore": 640, "tokensAfter": 210 }]
}
```

- Telemetry writes are asynchronous/non-blocking and fail-safe (I/O errors on log writes never break or stall MCP proxying).

---

## 7. Declarative Configuration (`mcp-xray.json`)

```json
{
  "$schema": "./mcp-xray.schema.json",
  "model": "o200k",
  "defaults": {
    "pruneSchemas": true,
    "maxDescChars": 160,
    "stripOptionalDescriptions": false,
    "maxResponseTokens": 4000
  },
  "servers": {
    "github": {
      "allow": ["get_*", "list_*", "search_*", "create_pull_request"],
      "deny": ["delete_*"],
      "pruneSchemas": true,
      "maxDescChars": 140,
      "stripOptionalDescriptions": true,
      "maxResponseTokens": 3000
    }
  }
}
```

CLI flags always override `servers.<name>` rules, which override `defaults`.

---

## 8. Tokenizer Models (`src/tokenizer.ts`)

| `--model` | Implementation | Notes |
| --- | --- | --- |
| `o200k` | Exact `o200k_base` BPE (`gpt-tokenizer`) | Default; matches GPT-4o / o-series / Codex |
| `cl100k` | Exact `cl100k_base` BPE (`gpt-tokenizer`) | Matches GPT-4 / GPT-3.5 / legacy OpenAI |
| `claude` | Local deterministic `cl100k_base` BPE + structural JSON calibration (`1.06x` on schema/punctuation density) | 100% offline, deterministic, sub-millisecond approximation for Claude 3.5/4 |
