#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { formatAuditReport, runAudit, runInit } from './audit.js';
import type { ProtocolPreference } from './protocol/mcp.js';
import { DEFAULT_MAX_DESC_CHARS } from './pruner.js';
import { runProxy } from './proxy.js';
import { parseTokenizerModel } from './tokenizer.js';
import { runTopDashboard } from './tui.js';
import { createStyler, formatNumber, shouldUseColor } from './ui.js';

const VERSION = '0.1.0';
const KNOWN_SUBCOMMANDS = new Set(['audit', 'proxy', 'top', 'init', 'help']);

function parseCommaList(value?: string): string[] | undefined {
  if (!value) return undefined;
  const items = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parsePositiveInt(value: string, flagName: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`Invalid value for ${flagName}: expected positive integer, got '${value}'`);
  }
  return parsed;
}

function collectHeader(value: string, prev: Record<string, string>): Record<string, string> {
  const colonIdx = value.indexOf(':');
  if (colonIdx <= 0) {
    throw new Error(`Invalid --header '${value}'. Expected format 'Key:Value'`);
  }
  const key = value.slice(0, colonIdx).trim();
  const val = value.slice(colonIdx + 1).trim();
  return { ...prev, [key]: val };
}

function parseProtocol(value: string): ProtocolPreference {
  if (
    value === 'auto' ||
    value === '2026-07-28' ||
    value === '2025-11-25' ||
    value === '2025-03-26'
  ) {
    return value;
  }
  throw new Error(
    `Invalid --protocol '${value}'. Supported values: auto, 2026-07-28, 2025-11-25, 2025-03-26`,
  );
}

/**
 * Splits argv at the first `--` delimiter so upstream MCP command flags
 * (e.g. `npx -y @org/server --stdio`) are never intercepted by Commander.
 * Also routes default `mcp-xray [flags] -- <cmd>` syntax to the `proxy` subcommand.
 */
export function prepareCliArgs(rawArgs: readonly string[]): {
  commanderArgs: string[];
  upstreamCommand?: string;
  upstreamArgs: string[];
} {
  const dashIndex = rawArgs.indexOf('--');
  const left = dashIndex === -1 ? [...rawArgs] : rawArgs.slice(0, dashIndex);
  const right = dashIndex === -1 ? [] : rawArgs.slice(dashIndex + 1);

  const upstreamCommand = right[0];
  const upstreamArgs = right.slice(1);

  // If `-- <cmd>` was provided and no known subcommand appears at the front, default to `proxy`
  if (upstreamCommand) {
    const first = left[0];
    if (!first || !KNOWN_SUBCOMMANDS.has(first)) {
      return {
        commanderArgs: ['proxy', ...left],
        upstreamCommand,
        upstreamArgs,
      };
    }
  }

  return {
    commanderArgs: left,
    upstreamCommand,
    upstreamArgs,
  };
}

export function buildProgram(upstreamCommand?: string, upstreamArgs: string[] = []): Command {
  const program = new Command();

  program
    .name('mcp-xray')
    .description(
      'MCP Token Spy & Schema Pruner — inspect, benchmark, and cut Model Context Protocol token overhead by up to 80%.',
    )
    .version(VERSION, '-v, --version', 'Display version number')
    .addHelpText(
      'after',
      `
Examples:
  $ mcp-xray audit .mcp.json
  $ mcp-xray audit -- npx -y @modelcontextprotocol/server-filesystem .
  $ mcp-xray --prune-schemas --deny delete_* -- npx -y @modelcontextprotocol/server-github
  $ mcp-xray top
  $ mcp-xray init
`,
    );

  // 1. audit
  program
    .command('audit [config-path]')
    .description('Benchmark MCP tool schema token bills from a config file, stdio command, or URL')
    .option('--url <url>', 'Audit a Streamable HTTP MCP server directly')
    .option('--header <Key:Value>', 'Custom HTTP header (repeatable)', collectHeader, {})
    .option('--server <name>', 'Audit only a specific server entry from the config file')
    .option('--model <model>', 'Tokenizer model: o200k | cl100k | claude', 'o200k')
    .option('--context-window <n>', 'Context window size for percentage calculation', '200000')
    .option(
      '--max-desc-chars <n>',
      'Max description characters for pruning savings estimate',
      String(DEFAULT_MAX_DESC_CHARS),
    )
    .option(
      '--strip-optional-descriptions',
      'Include optional self-explanatory parameter stripping in savings estimate',
      false,
    )
    .option('--top-tools <n>', 'Number of heaviest individual tools to display', '10')
    .option('--timeout <ms>', 'Per-server connection/list timeout in ms', '15000')
    .option('--protocol <version>', 'MCP protocol preference: auto | 2026-07-28 | 2025-11-25 | 2025-03-26', 'auto')
    .option('--json', 'Emit machine-readable JSON output for CI/automation', false)
    .action(async (configPath: string | undefined, opts) => {
      const model = parseTokenizerModel(opts.model);
      const contextWindow = parsePositiveInt(opts.contextWindow, '--context-window');
      const maxDescChars = parsePositiveInt(opts.maxDescChars, '--max-desc-chars');
      const topToolsLimit = Number.parseInt(opts.topTools, 10);
      const timeoutMs = parsePositiveInt(opts.timeout, '--timeout');
      const protocol = parseProtocol(opts.protocol);

      const report = await runAudit({
        configPath,
        command: upstreamCommand,
        args: upstreamArgs,
        url: opts.url,
        headers: Object.keys(opts.header ?? {}).length > 0 ? opts.header : undefined,
        serverFilter: opts.server,
        model,
        contextWindow,
        maxDescChars,
        stripOptionalDescriptions: Boolean(opts.stripOptionalDescriptions),
        topToolsLimit: Number.isFinite(topToolsLimit) ? Math.max(0, topToolsLimit) : 10,
        timeoutMs,
        protocol,
      });

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(formatAuditReport(report));
      }

      if (report.totals.succeededServers === 0 && report.totals.failedServers > 0) {
        process.exitCode = 1;
      }
    });

  // 2. proxy (also default when invoked as `mcp-xray -- <cmd> [args...]`)
  program
    .command('proxy')
    .description('Transparently proxy a stdio (or Streamable HTTP) MCP server with live token telemetry & pruning')
    .option('--name <serverName>', 'Server name for telemetry and mcp-xray.json lookup')
    .option('--url <url>', 'Bridge local stdio client to a Streamable HTTP MCP server')
    .option('--header <Key:Value>', 'Custom HTTP header for --url (repeatable)', collectHeader, {})
    .option('--allow <tools>', 'Comma-separated tool allowlist (supports * and ? globs)')
    .option('--deny <tools>', 'Comma-separated tool denylist (supports * and ? globs)')
    .option('--prune-schemas', 'Deterministically minify inputSchema and descriptions on tools/list')
    .option('--max-desc-chars <n>', 'Max characters per description when pruning')
    .option(
      '--strip-optional-descriptions',
      'Drop descriptions on optional self-explanatory primitive parameters',
    )
    .option('--max-response-tokens <n>', 'Truncate oversized tools/call responses to N tokens')
    .option('--model <model>', 'Tokenizer model: o200k | cl100k | claude')
    .option('--config <path>', 'Load per-server rules from a mcp-xray.json file')
    .option('--session-dir <dir>', 'Directory for JSONL session telemetry logs')
    .option('--quiet', 'Suppress diagnostic startup banner on stderr', false)
    .action(async (opts) => {
      if (!upstreamCommand && !opts.url) {
        throw new Error(
          'Missing upstream MCP server. Usage: mcp-xray [options] -- <command> [args...] (or --url <http-url>)',
        );
      }

      const summary = await runProxy({
        command: upstreamCommand,
        args: upstreamArgs,
        url: opts.url,
        headers: Object.keys(opts.header ?? {}).length > 0 ? opts.header : undefined,
        serverName: opts.name,
        allow: parseCommaList(opts.allow),
        deny: parseCommaList(opts.deny),
        pruneSchemas: opts.pruneSchemas === true ? true : undefined,
        maxDescChars: opts.maxDescChars
          ? parsePositiveInt(opts.maxDescChars, '--max-desc-chars')
          : undefined,
        stripOptionalDescriptions:
          opts.stripOptionalDescriptions === true ? true : undefined,
        maxResponseTokens: opts.maxResponseTokens
          ? parsePositiveInt(opts.maxResponseTokens, '--max-response-tokens')
          : undefined,
        model: opts.model ? parseTokenizerModel(opts.model) : undefined,
        configPath: opts.config,
        sessionDir: opts.sessionDir,
        quiet: Boolean(opts.quiet),
      });

      if (summary.exitCode !== 0) {
        process.exitCode = summary.exitCode;
      }
    });

  // 3. top
  program
    .command('top')
    .description('Live terminal dashboard tailing ~/.mcp-xray/sessions/ token burn and savings')
    .option('--session-dir <dir>', 'Override session telemetry directory')
    .option('--refresh <ms>', 'Dashboard refresh interval in milliseconds', '500')
    .option('--context-window <n>', 'Context window size for usage bar', '200000')
    .option('--once', 'Render a single snapshot frame and exit', false)
    .action(async (opts) => {
      await runTopDashboard({
        sessionDir: opts.sessionDir,
        refreshMs: parsePositiveInt(opts.refresh, '--refresh'),
        contextWindow: parsePositiveInt(opts.contextWindow, '--context-window'),
        once: Boolean(opts.once),
      });
    });

  // 4. init
  program
    .command('init [config-path]')
    .description('Scan MCP client configs and generate a starter mcp-xray.json pruning profile')
    .option('-o, --output <path>', 'Output file path', 'mcp-xray.json')
    .option('-f, --force', 'Overwrite existing mcp-xray.json', false)
    .option('--no-audit', 'Skip live server inspection and generate static template')
    .option('--model <model>', 'Tokenizer model for live profiling: o200k | cl100k | claude', 'o200k')
    .option('--timeout <ms>', 'Per-server timeout during live profiling in ms', '10000')
    .action(async (configPath: string | undefined, opts) => {
      const styler = createStyler(shouldUseColor());
      const result = await runInit({
        configPath,
        outputPath: opts.output,
        force: Boolean(opts.force),
        audit: opts.audit !== false,
        model: parseTokenizerModel(opts.model),
        timeoutMs: parsePositiveInt(opts.timeout, '--timeout'),
      });

      process.stdout.write('\n');
      process.stdout.write(
        `${styler.bold(styler.white('MCP-XRAY'))} ${styler.blue('INIT')}  ${styler.gray('│')}  ` +
          `Wrote ${styler.white(result.outputPath)}\n`,
      );
      if (result.discoveredSources.length > 0) {
        process.stdout.write(
          `  ${styler.dim('Discovered configs:')} ${result.discoveredSources.join(', ')}\n`,
        );
      } else {
        process.stdout.write(
          `  ${styler.dim('No existing client configs found — generated starter profile.')}\n`,
        );
      }

      if (result.auditReport && result.auditReport.totals.totalTokens > 0) {
        const t = result.auditReport.totals;
        process.stdout.write(
          `  ${styler.dim('Projected savings:')} ${styler.gold(
            `-${formatNumber(t.savedTokens)} tokens (-${t.savingsPercent.toFixed(1)}%)`,
          )} across ${t.succeededServers} server(s) (${t.toolCount} tools)\n`,
        );
      }

      process.stdout.write('\n');
      process.stdout.write(`  ${styler.dim('Drop-in MCP client wrapper:')}\n`);
      process.stdout.write(
        `  ${styler.blue('"command": "npx", "args": ["-y", "mcp-xray", "--", "<original-cmd>", ...]')}\n\n`,
      );
    });

  return program;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const { commanderArgs, upstreamCommand, upstreamArgs } = prepareCliArgs(argv);
  const program = buildProgram(upstreamCommand, upstreamArgs);

  try {
    await program.parseAsync(commanderArgs, { from: 'user' });
  } catch (err) {
    const styler = createStyler(shouldUseColor(process.stderr));
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${styler.red('mcp-xray error:')} ${message}\n`);
    process.exitCode = 1;
  }
}

// Only auto-execute when invoked directly as CLI entry point (handles npm/npx symlinks cleanly)
const isDirectExecution = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(entry);
    if (selfPath === entryPath) return true;
  } catch {
    // Fall back to basename check
  }
  const normalizedEntry = entry.replace(/\\/g, '/');
  return (
    normalizedEntry.endsWith('/cli.js') ||
    normalizedEntry.endsWith('/cli.ts') ||
    normalizedEntry.endsWith('/mcp-xray')
  );
})();

if (isDirectExecution) {
  void main();
}
