# mcp-xray

[![CI](https://github.com/hatimbenayad/mcp-xray/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/hatimbenayad/mcp-xray/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-3b82f6?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-d4af37?style=flat-square)](./LICENSE)

**MCP Token Spy & Schema Pruner** — inspect, benchmark, and cut Model Context Protocol token overhead by up to 80%.

![mcp-xray token audit and schema pruning benchmark](docs/demo.png)

`mcp-xray` is a zero-config, 100% local-first CLI and transparent proxy that sits between any MCP coding agent (**Claude Code**, **Cursor**, **Codex**, **OpenCode**) and its `stdio` or **Streamable HTTP** MCP servers. It measures the exact token bill of `tools/list` definitions and `tools/call` responses in real time, prunes unused tools, strips bloated JSON Schema boilerplate deterministically, and trims oversized tool outputs — with **zero cloud APIs**, **zero telemetry**, and **zero changes to upstream MCP servers**.

---

## Why `mcp-xray`?

Connecting just 3–5 MCP servers to a coding agent routinely burns **20,000–60,000+ context tokens** on every single turn before you type a prompt — mostly from verbose JSON Schema boilerplate (`$schema`, redundant `additionalProperties: false`, multi-paragraph tool descriptions, embedded examples, and dozens of tools you never invoke) plus unclipped `tools/call` dumps.

`mcp-xray` fixes this locally in milliseconds:

- **Zero-Friction Drop-In:** Wrap any MCP command with `npx -y mcp-xray-cli -- <cmd> [args...]`.
- **100% Local & Deterministic:** Local BPE tokenizers (`o200k`, `cl100k`, and calibrated local `claude`) and strict JSON-Schema-preserving pruning. Zero LLM calls.
- **Protocol-Safe:** Strict newline-delimited JSON-RPC 2.0 over `stdio` (all diagnostics written strictly to `stderr` so `stdout` is never corrupted). Supports both the **`2026-07-28` stateless MCP spec** (`server/discover`, `_meta`) and backwards-compatible **`2025-11-25` / `2025-03-26`** stateful handshakes, plus **Streamable HTTP** (`application/json` & SSE `text/event-stream`).
- **Live Observability (`mcp-xray top`):** Appends lightweight JSONL telemetry to `~/.mcp-xray/sessions/` so a separate terminal can watch live session token burn and savings without touching `stdio`.

---

## Quick Start

> **Install from source (until published to npm):**
> ```bash
> git clone https://github.com/hatimbenayad/mcp-xray.git && cd mcp-xray && npm ci && npm run build && npm link
> ```

### 1. Audit your current MCP token bill

Inspect an existing MCP config file (`.mcp.json`, `.cursor/mcp.json`, `claude_desktop_config.json`, `~/.claude.json`) or any single server command:

```bash
# Audit an MCP config file
npx -y mcp-xray-cli audit .mcp.json

# Audit a single stdio MCP server directly
npx -y mcp-xray-cli audit -- npx -y @modelcontextprotocol/server-filesystem .

# Audit a Streamable HTTP MCP server
npx -y mcp-xray-cli audit --url https://mcp.example.com/mcp

# Machine-readable JSON for CI budgets, with Claude token estimates
npx -y mcp-xray-cli audit .mcp.json --model claude --strip-optional-descriptions --json
```

Example output:

```text
MCP-XRAY AUDIT  │  model: o200k  ·  context: 200,000  ·  source: .mcp.json
───────────────────────────────────────────────────────────────────────────────────────────────────
SERVER                TOOLS TOTAL TOKENS   HEAVIEST TOOL               % OF 200K     PRUNED SAVINGS
───────────────────────────────────────────────────────────────────────────────────────────────────
github                   42       18,420   create_pull_request (940)        9.2%     -8,650 (-47%)
filesystem               14        4,180   edit_file (610)                  2.1%     -1,820 (-44%)
───────────────────────────────────────────────────────────────────────────────────────────────────
TOTAL (2 srv)            56       22,600   pruned -> 12,130 tok            11.3%   -10,470 (-46.3%)
```

### 2. Drop-in transparent proxy & live pruning

Wrap any server in `.mcp.json`, `.cursor/mcp.json`, or `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-xray-cli",
        "--name", "github",
        "--prune-schemas",
        "--strip-optional-descriptions",
        "--deny", "delete_*,admin_*",
        "--max-response-tokens", "2000",
        "--",
        "npx", "-y", "@modelcontextprotocol/server-github"
      ]
    }
  }
}
```

Or run directly from the shell (`proxy` is the default subcommand whenever `-- <cmd>` is given):

```bash
npx -y mcp-xray --prune-schemas --deny delete_* --max-response-tokens 2000 -- <your-mcp-cmd>
```

Oversized `tools/call` responses are trimmed cleanly (JSON-aware array/field shrinking first, then token-exact boundary slicing) with an explicit inline marker:

```text
[mcp-xray: truncated 14,200 -> 2,000 tokens]
```

### 3. Watch live token burn in another terminal (`top`)

```bash
npx -y mcp-xray top
```

Tails `~/.mcp-xray/sessions/*.jsonl` in real time to display:
- Active MCP servers (`LIVE` / `IDLE`) and cumulative schema vs. tool-call token burn
- Cumulative before/after savings counter
- Top 10 heaviest tools (with pruned/dropped impact)
- Live `tools/call` feed with latency and token delta

Use `mcp-xray top --once` for a single non-interactive snapshot.

### 4. Generate a declarative pruning profile (`init`)

```bash
npx -y mcp-xray init
```

Scans project and standard client config paths (`.mcp.json`, `.cursor/mcp.json`, `~/.cursor/mcp.json`, `~/.claude.json`, Claude Desktop), profiles live tool schemas, and generates a starter `mcp-xray.json`:

```json
{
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

---

## CLI Reference

| Command | Description |
| --- | --- |
| `mcp-xray audit [config-path] [-- <cmd> [args...]]` | Benchmark MCP tool schema token bills and projected pruning savings (`--json`, `--model <o200k\|cl100k\|claude>`, `--url`, `--protocol`, `--context-window`, `--strip-optional-descriptions`) |
| `mcp-xray [proxy] [options] -- <cmd> [args...]` | Transparent `stdio` (or `--url` Streamable HTTP) proxy with `--allow`, `--deny`, `--prune-schemas`, `--max-desc-chars`, `--strip-optional-descriptions`, `--max-response-tokens`, `--config` |
| `mcp-xray top [--once] [--refresh <ms>]` | Live terminal dashboard tailing `~/.mcp-xray/sessions/*.jsonl` |
| `mcp-xray init [config-path] [--no-audit] [--force]` | Discover MCP configs and generate a starter `mcp-xray.json` profile |

---

## Deterministic Schema Pruner Guarantees

`src/pruner.ts` strictly preserves JSON Schema validity and all required parameter constraints:

1. Strips `$schema`, `$id`, `$comment`, `examples`, empty `description: ""`, empty `required: []`, redundant `title` duplicates, and redundant `additionalProperties: false` on object schemas with explicit `properties` (schema-valued `additionalProperties` are preserved).
2. Strips repetitive boilerplate lead-ins (`"This tool allows you to "`, `"Use this tool to "`, `"A tool that "`, etc.) and fenced code blocks / redundant example clauses.
3. Collapses excessive whitespace and clamps descriptions cleanly on sentence/word boundaries (`--max-desc-chars`, default `160`).
4. Optional `--strip-optional-descriptions` removes descriptions on non-required, self-explanatory primitive parameters (`id`, `limit`, `offset`, `query`, `path`, `url`, etc.) while keeping `type`, `enum`, `default`, `format`, and bounds intact.
5. Enforces `--allow` / `--deny` glob policies on both `tools/list` (and `2026-07-28` `server/discover`) AND blocks unauthorized `tools/call` attempts locally with JSON-RPC `-32601`.

---

## Architecture & Development

See [SPEC.md](./SPEC.md) for the complete architecture, protocol matrix, and telemetry JSONL specification.

```bash
npm install
npm run build
npm test
npm run typecheck
```

### Project Layout

```text
src/
├── cli.ts              # CLI entry point (audit, proxy, top, init)
├── protocol/
│   ├── jsonrpc.ts      # Safe newline-delimited JSON-RPC 2.0 framer & parser
│   └── mcp.ts          # MCP types (2026-07-28 + 2025-11-25/03-26) & stdio/HTTP clients
├── tokenizer.ts        # Local BPE token counter (o200k, cl100k, calibrated claude)
├── pruner.ts           # Deterministic tools/list schema minifier & glob tool filter
├── truncator.ts        # Smart JSON-aware tools/call response token limiter
├── proxy.ts            # Transparent stdio/HTTP proxy + JSONL session telemetry writer
├── audit.ts            # Multi-format MCP config parser, live auditor, table & init
├── tui.ts              # Live `mcp-xray top` ANSI terminal dashboard
├── config.ts           # mcp-xray.json validator, discovery & policy resolver
├── ui.ts               # Minimalist monochrome + steel-blue/gold ANSI styling helpers
└── index.ts            # Programmatic exports
```

---

## License

MIT — see [LICENSE](./LICENSE).
