import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  discoverClientConfigs,
  inferServerName,
  parseMcpClientConfig,
  writeConfigFile,
  type McpXrayConfig,
  type McpXrayRuleConfig,
  type ParsedMcpServerEntry,
} from './config.js';
import {
  McpHttpClient,
  McpStdioClient,
  type McpTool,
  type ProtocolPreference,
} from './protocol/mcp.js';
import { DEFAULT_MAX_DESC_CHARS, pruneTools } from './pruner.js';
import {
  DEFAULT_TOKENIZER_MODEL,
  countJsonTokens,
  countToolTokens,
  type TokenizerModel,
} from './tokenizer.js';
import {
  createStyler,
  formatDurationMs,
  formatNumber,
  formatPercent,
  padLeft,
  padRight,
  renderBar,
  shouldUseColor,
  truncatePlain,
} from './ui.js';

export const DEFAULT_CONTEXT_WINDOW = 200_000;

export interface AuditedTool {
  server: string;
  name: string;
  tokens: number;
  prunedTokens: number;
  savedTokens: number;
  savingsPercent: number;
}

export interface AuditedServerResult {
  server: string;
  transport: 'stdio' | 'http';
  source: string;
  protocolVersion?: string;
  stateless?: boolean;
  latencyMs: number;
  toolCount: number;
  totalTokens: number;
  contextPercent: number;
  heaviestTool?: { name: string; tokens: number };
  prunedTokens: number;
  savedTokens: number;
  savingsPercent: number;
  tools: AuditedTool[];
  error?: string;
}

export interface AuditReport {
  generatedAt: string;
  model: TokenizerModel;
  contextWindow: number;
  maxDescChars: number;
  stripOptionalDescriptions: boolean;
  sourceLabel: string;
  servers: AuditedServerResult[];
  topTools: AuditedTool[];
  totals: {
    serverCount: number;
    succeededServers: number;
    failedServers: number;
    toolCount: number;
    totalTokens: number;
    contextPercent: number;
    prunedTokens: number;
    savedTokens: number;
    savingsPercent: number;
  };
}

export interface AuditOptions {
  configPath?: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  serverFilter?: string;
  model?: TokenizerModel;
  contextWindow?: number;
  maxDescChars?: number;
  stripOptionalDescriptions?: boolean;
  timeoutMs?: number;
  protocol?: ProtocolPreference;
  topToolsLimit?: number;
  cwd?: string;
}

export async function auditSingleTarget(
  entry: ParsedMcpServerEntry,
  options: {
    model: TokenizerModel;
    contextWindow: number;
    maxDescChars: number;
    stripOptionalDescriptions: boolean;
    timeoutMs: number;
    protocol: ProtocolPreference;
  },
): Promise<AuditedServerResult> {
  const startedAt = Date.now();

  const client =
    entry.transport === 'http'
      ? new McpHttpClient({
          url: entry.url,
          headers: entry.headers,
          timeoutMs: options.timeoutMs,
        })
      : new McpStdioClient({
          command: entry.command,
          args: entry.args,
          cwd: entry.cwd,
          env: entry.env,
          timeoutMs: options.timeoutMs,
        });

  try {
    const conn = await client.connect(options.protocol);
    const tools: McpTool[] = await client.listTools();
    const latencyMs = Date.now() - startedAt;

    const totalTokens = countJsonTokens(tools, options.model);
    const pruned = pruneTools(tools, {
      pruneSchemas: true,
      maxDescChars: options.maxDescChars,
      stripOptionalDescriptions: options.stripOptionalDescriptions,
      model: options.model,
    });

    const auditedTools: AuditedTool[] = tools.map((tool, index) => {
      const reportItem = pruned.perTool[index];
      const tokens = reportItem?.tokensBefore ?? countToolTokens(tool, options.model);
      const prunedTokens = reportItem?.tokensAfter ?? tokens;
      const savedTokens = Math.max(0, tokens - prunedTokens);
      return {
        server: entry.name,
        name: tool.name,
        tokens,
        prunedTokens,
        savedTokens,
        savingsPercent: tokens > 0 ? (savedTokens / tokens) * 100 : 0,
      };
    });

    auditedTools.sort((a, b) => b.tokens - a.tokens);
    const heaviest = auditedTools[0];

    return {
      server: entry.name,
      transport: entry.transport,
      source: entry.sourcePath,
      protocolVersion: conn.protocolVersion,
      stateless: conn.stateless,
      latencyMs,
      toolCount: tools.length,
      totalTokens,
      contextPercent: (totalTokens / options.contextWindow) * 100,
      heaviestTool: heaviest ? { name: heaviest.name, tokens: heaviest.tokens } : undefined,
      prunedTokens: pruned.tokensAfter,
      savedTokens: pruned.tokensSaved,
      savingsPercent: pruned.percentSaved,
      tools: auditedTools,
    };
  } catch (err) {
    return {
      server: entry.name,
      transport: entry.transport,
      source: entry.sourcePath,
      latencyMs: Date.now() - startedAt,
      toolCount: 0,
      totalTokens: 0,
      contextPercent: 0,
      prunedTokens: 0,
      savedTokens: 0,
      savingsPercent: 0,
      tools: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await client.close();
  }
}

export async function runAudit(options: AuditOptions): Promise<AuditReport> {
  const cwd = options.cwd ?? process.cwd();
  const model = options.model ?? DEFAULT_TOKENIZER_MODEL;
  const contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const maxDescChars = options.maxDescChars ?? DEFAULT_MAX_DESC_CHARS;
  const stripOptionalDescriptions = options.stripOptionalDescriptions ?? false;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const protocol = options.protocol ?? 'auto';
  const topToolsLimit = options.topToolsLimit ?? 10;

  let targets: ParsedMcpServerEntry[] = [];
  let sourceLabel = '';

  if (options.url) {
    const hostname = new URL(options.url).hostname;
    targets = [
      {
        name: options.serverFilter ?? hostname,
        transport: 'http',
        url: options.url,
        headers: options.headers,
        sourcePath: options.url,
      },
    ];
    sourceLabel = options.url;
  } else if (options.command) {
    const args = options.args ?? [];
    targets = [
      {
        name: options.serverFilter ?? inferServerName(options.command, args),
        transport: 'stdio',
        command: options.command,
        args,
        cwd,
        sourcePath: `${options.command} ${args.join(' ')}`.trim(),
      },
    ];
    sourceLabel = `${options.command} ${args.join(' ')}`.trim();
  } else if (options.configPath) {
    const resolved = path.resolve(cwd, options.configPath);
    targets = parseMcpClientConfig(resolved, cwd);
    sourceLabel = resolved;
  } else {
    const discovered = discoverClientConfigs(cwd);
    if (discovered.length === 0) {
      throw new Error(
        'No MCP servers found. Pass a config path (`mcp-xray audit .mcp.json`), `-- <cmd> [args...]`, or `--url <http-url>`.',
      );
    }
    const merged = new Map<string, ParsedMcpServerEntry>();
    for (const file of discovered) {
      for (const s of file.servers) {
        if (!merged.has(s.name)) {
          merged.set(s.name, s);
        }
      }
    }
    targets = Array.from(merged.values());
    sourceLabel = discovered.map((d) => d.label).join(', ');
  }

  if (options.serverFilter && !options.command && !options.url) {
    const filterLower = options.serverFilter.toLowerCase();
    targets = targets.filter((t) => t.name.toLowerCase() === filterLower);
    if (targets.length === 0) {
      throw new Error(`Server '${options.serverFilter}' not found in ${sourceLabel}`);
    }
  }

  if (targets.length === 0) {
    throw new Error(`No enabled MCP servers found in ${sourceLabel}`);
  }

  // Audit servers concurrently (bounded concurrency of 4 to avoid CPU spikes)
  const results: AuditedServerResult[] = [];
  const concurrency = 4;
  for (let i = 0; i < targets.length; i += concurrency) {
    const batch = targets.slice(i, i + concurrency);
    const settled = await Promise.all(
      batch.map((entry) =>
        auditSingleTarget(entry, {
          model,
          contextWindow,
          maxDescChars,
          stripOptionalDescriptions,
          timeoutMs,
          protocol,
        }),
      ),
    );
    results.push(...settled);
  }

  // Rank descending by totalTokens (failed servers last)
  results.sort((a, b) => {
    if (Boolean(a.error) !== Boolean(b.error)) return a.error ? 1 : -1;
    return b.totalTokens - a.totalTokens;
  });

  const allTools = results.flatMap((r) => r.tools).sort((a, b) => b.tokens - a.tokens);
  const topTools = topToolsLimit > 0 ? allTools.slice(0, topToolsLimit) : [];

  const succeeded = results.filter((r) => !r.error);
  const totalTools = succeeded.reduce((sum, r) => sum + r.toolCount, 0);
  const totalTokens = succeeded.reduce((sum, r) => sum + r.totalTokens, 0);
  const prunedTokens = succeeded.reduce((sum, r) => sum + r.prunedTokens, 0);
  const savedTokens = Math.max(0, totalTokens - prunedTokens);

  return {
    generatedAt: new Date().toISOString(),
    model,
    contextWindow,
    maxDescChars,
    stripOptionalDescriptions,
    sourceLabel,
    servers: results,
    topTools,
    totals: {
      serverCount: results.length,
      succeededServers: succeeded.length,
      failedServers: results.length - succeeded.length,
      toolCount: totalTools,
      totalTokens,
      contextPercent: (totalTokens / contextWindow) * 100,
      prunedTokens,
      savedTokens,
      savingsPercent: totalTokens > 0 ? (savedTokens / totalTokens) * 100 : 0,
    },
  };
}

export function formatAuditReport(
  report: AuditReport,
  options?: { color?: boolean; showTopTools?: boolean },
): string {
  const styler = createStyler(options?.color ?? shouldUseColor());
  const lines: string[] = [];

  const ctxLabel =
    report.contextWindow >= 1000
      ? `${Math.round(report.contextWindow / 1000)}k`
      : String(report.contextWindow);

  // Header
  const tableWidth = 99;
  const rule = styler.gray('─'.repeat(tableWidth));
  lines.push('');
  lines.push(
    `${styler.bold(styler.white('MCP-XRAY'))} ${styler.blue('AUDIT')}  ${styler.gray('│')}  ` +
      `${styler.dim('model:')} ${styler.white(report.model)}  ${styler.gray('·')}  ` +
      `${styler.dim('context:')} ${styler.white(formatNumber(report.contextWindow))}  ${styler.gray('·')}  ` +
      `${styler.dim('source:')} ${styler.dim(truncatePlain(report.sourceLabel, 50))}`,
  );
  lines.push(rule);

  // Server Token Bill Table (total width = 99)
  const colServer = 20;
  const colTools = 6;
  const colTokens = 12;
  const colHeaviest = 26;
  const colPct = 10;
  const colSavings = 18;

  const headerRow = [
    padRight(styler.dim('SERVER'), colServer),
    padLeft(styler.dim('TOOLS'), colTools),
    padLeft(styler.dim('TOTAL TOKENS'), colTokens),
    '  ' + padRight(styler.dim('HEAVIEST TOOL'), colHeaviest),
    padLeft(styler.dim(`% OF ${ctxLabel.toUpperCase()}`), colPct),
    padLeft(styler.dim('PRUNED SAVINGS'), colSavings),
  ].join(' ');

  lines.push(headerRow);
  lines.push(rule);

  for (const srv of report.servers) {
    if (srv.error) {
      const nameCell = padRight(styler.red(truncatePlain(srv.server, colServer)), colServer);
      lines.push(
        `${nameCell}  ${styler.red('ERR')} ${styler.dim(truncatePlain(srv.error, 70))}`,
      );
      continue;
    }

    const rawName = truncatePlain(srv.server, colServer);
    const heaviestStr = srv.heaviestTool
      ? `${truncatePlain(srv.heaviestTool.name, colHeaviest - 9)} (${formatNumber(srv.heaviestTool.tokens)})`
      : '—';

    const pctText = `${srv.contextPercent.toFixed(1)}%`;
    const pctColored =
      srv.contextPercent >= 10
        ? styler.gold(pctText)
        : srv.contextPercent >= 5
          ? styler.white(pctText)
          : styler.dim(pctText);

    const savingsText =
      srv.savedTokens > 0
        ? `-${formatNumber(srv.savedTokens)} (-${srv.savingsPercent.toFixed(0)}%)`
        : '0 (0%)';
    const savingsColored = srv.savedTokens > 0 ? styler.gold(savingsText) : styler.gray(savingsText);

    const row = [
      padRight(styler.white(rawName), colServer),
      padLeft(styler.dim(String(srv.toolCount)), colTools),
      padLeft(styler.bold(styler.white(formatNumber(srv.totalTokens))), colTokens),
      '  ' + padRight(styler.dim(heaviestStr), colHeaviest),
      padLeft(pctColored, colPct),
      padLeft(savingsColored, colSavings),
    ].join(' ');
    lines.push(row);
  }

  // Summary Footer
  lines.push(rule);
  const totalSavingsStr = `-${formatNumber(report.totals.savedTokens)} (-${report.totals.savingsPercent.toFixed(1)}%)`;
  const totalRow = [
    padRight(styler.bold(styler.white(`TOTAL (${report.totals.succeededServers} srv)`)), colServer),
    padLeft(styler.bold(String(report.totals.toolCount)), colTools),
    padLeft(styler.bold(styler.blue(formatNumber(report.totals.totalTokens))), colTokens),
    '  ' + padRight(styler.dim(`pruned -> ${formatNumber(report.totals.prunedTokens)} tok`), colHeaviest),
    padLeft(styler.bold(styler.gold(`${report.totals.contextPercent.toFixed(1)}%`)), colPct),
    padLeft(styler.bold(styler.gold(totalSavingsStr)), colSavings),
  ].join(' ');
  lines.push(totalRow);

  // Context budget visual bar
  const ratio = report.totals.totalTokens / report.contextWindow;
  const prunedRatio = report.totals.prunedTokens / report.contextWindow;
  lines.push('');
  lines.push(
    `  ${styler.dim('Context bill:')} ${renderBar(ratio, 28, styler)} ` +
      `${styler.white(formatPercent(ratio))} before  ${styler.gray('→')}  ` +
      `${styler.blue(formatPercent(prunedRatio))} after schema pruning`,
  );

  // Top heaviest individual tools breakdown (total width = 99)
  if (options?.showTopTools !== false && report.topTools.length > 0) {
    lines.push('');
    lines.push(styler.blue(`TOP ${report.topTools.length} HEAVIEST TOOLS`));
    lines.push(rule);
    lines.push(
      [
        padRight(styler.dim('TOOL'), 34),
        padRight(styler.dim('SERVER'), 20),
        padLeft(styler.dim('BEFORE'), 12),
        padLeft(styler.dim('AFTER'), 12),
        padLeft(styler.dim('SAVED'), 17),
      ].join(' '),
    );
    for (const tool of report.topTools) {
      const savedStr =
        tool.savedTokens > 0
          ? styler.gold(`-${formatNumber(tool.savedTokens)} (-${tool.savingsPercent.toFixed(0)}%)`)
          : styler.gray('0 (0%)');
      lines.push(
        [
          padRight(styler.white(truncatePlain(tool.name, 34)), 34),
          padRight(styler.dim(truncatePlain(tool.server, 20)), 20),
          padLeft(styler.white(formatNumber(tool.tokens)), 12),
          padLeft(styler.blue(formatNumber(tool.prunedTokens)), 12),
          padLeft(savedStr, 17),
        ].join(' '),
      );
    }
  }

  // Actionable recommendation
  const topServer = report.servers.find((s) => !s.error);
  if (topServer && report.totals.savedTokens > 0) {
    lines.push('');
    lines.push(
      `${styler.dim('Tip:')} Wrap your MCP server with ` +
        styler.blue('npx -y mcp-xray --prune-schemas --strip-optional-descriptions -- <cmd>'),
    );
    lines.push(
      `${styler.dim('     ')} Run ${styler.white('mcp-xray init')} to generate a declarative ` +
        `${styler.white('mcp-xray.json')} pruning profile (${formatDurationMs(topServer.latencyMs)} audit).`,
    );
  }
  lines.push('');

  return lines.join('\n');
}

export interface InitOptions {
  configPath?: string;
  outputPath?: string;
  force?: boolean;
  audit?: boolean;
  model?: TokenizerModel;
  timeoutMs?: number;
  cwd?: string;
}

export interface InitResult {
  outputPath: string;
  discoveredSources: string[];
  serverCount: number;
  config: McpXrayConfig;
  auditReport?: AuditReport;
}

const DESTRUCTIVE_TOOL_PREFIXES = /^(?:delete|remove|drop|destroy|purge|truncate|wipe|reset)_/i;

export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  const cwd = options.cwd ?? process.cwd();
  const outputPath = path.resolve(cwd, options.outputPath ?? 'mcp-xray.json');
  const model = options.model ?? DEFAULT_TOKENIZER_MODEL;

  if (existsSync(outputPath) && !options.force) {
    throw new Error(
      `${outputPath} already exists. Pass --force to overwrite or --output <path> to choose another file.`,
    );
  }

  let discoveredSources: string[] = [];
  let entries: ParsedMcpServerEntry[] = [];

  if (options.configPath) {
    const resolved = path.resolve(cwd, options.configPath);
    entries = parseMcpClientConfig(resolved, cwd);
    discoveredSources = [resolved];
  } else {
    const discovered = discoverClientConfigs(cwd);
    discoveredSources = discovered.map((d) => d.path);
    const map = new Map<string, ParsedMcpServerEntry>();
    for (const file of discovered) {
      for (const s of file.servers) {
        if (!map.has(s.name)) map.set(s.name, s);
      }
    }
    entries = Array.from(map.values());
  }

  let auditReport: AuditReport | undefined;
  const serversConfig: Record<string, McpXrayRuleConfig> = {};

  if (entries.length > 0 && options.audit !== false) {
    auditReport = await runAudit({
      configPath: options.configPath,
      model,
      timeoutMs: options.timeoutMs ?? 10_000,
      stripOptionalDescriptions: true,
      cwd,
    });

    for (const srv of auditReport.servers) {
      if (srv.error) {
        serversConfig[srv.server] = {
          pruneSchemas: true,
          maxDescChars: 160,
          maxResponseTokens: 4000,
        };
        continue;
      }

      // Suggest denying obviously destructive tools only if server has many tools (> 12)
      const destructiveNames = srv.tools
        .filter((t) => DESTRUCTIVE_TOOL_PREFIXES.test(t.name))
        .map((t) => t.name);

      const rule: McpXrayRuleConfig = {
        pruneSchemas: true,
        maxDescChars: srv.totalTokens > 8000 ? 120 : 160,
        stripOptionalDescriptions: srv.totalTokens > 4000,
        maxResponseTokens: 4000,
      };

      if (srv.toolCount >= 12 && destructiveNames.length > 0) {
        rule.deny = destructiveNames.slice(0, 6);
      }

      serversConfig[srv.server] = rule;
    }
  } else {
    for (const entry of entries) {
      serversConfig[entry.name] = {
        pruneSchemas: true,
        maxDescChars: 160,
        stripOptionalDescriptions: true,
        maxResponseTokens: 4000,
      };
    }
  }

  // Provide an illustrative starter server block if zero client configs exist yet
  if (Object.keys(serversConfig).length === 0) {
    serversConfig['example-server'] = {
      deny: ['delete_*'],
      pruneSchemas: true,
      maxDescChars: 160,
      stripOptionalDescriptions: true,
      maxResponseTokens: 4000,
    };
  }

  const config: McpXrayConfig = {
    model,
    defaults: {
      pruneSchemas: true,
      maxDescChars: 160,
      stripOptionalDescriptions: false,
      maxResponseTokens: 4000,
    },
    servers: serversConfig,
  };

  writeConfigFile(outputPath, config);

  return {
    outputPath,
    discoveredSources,
    serverCount: entries.length,
    config,
    auditReport,
  };
}
