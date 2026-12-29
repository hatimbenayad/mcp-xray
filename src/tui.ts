import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { getDefaultSessionDir } from './config.js';
import type { TelemetryRecord } from './proxy.js';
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
  visibleLength,
} from './ui.js';

export interface ServerStats {
  server: string;
  sessionIds: Set<string>;
  active: boolean;
  protocolVersion: string;
  toolCount: number;
  schemaTokensBefore: number;
  schemaTokensAfter: number;
  schemaTokensSaved: number;
  callCount: number;
  callTokensBefore: number;
  callTokensAfter: number;
  callTokensSaved: number;
  lastSeenMs: number;
}

export interface ToolImpactStats {
  server: string;
  name: string;
  schemaTokensBefore: number;
  schemaTokensAfter: number;
  schemaTokensSaved: number;
  kept: boolean;
  callCount: number;
  callTokensAfter: number;
  callTokensSaved: number;
  tokensSaved: number;
  totalImpactTokens: number;
}

export interface RecentCallEntry {
  ts: string;
  server: string;
  tool: string;
  latencyMs: number;
  requestTokens: number;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  truncated: boolean;
  error?: string;
}

export interface DashboardState {
  servers: ServerStats[];
  topTools: ToolImpactStats[];
  recentCalls: RecentCallEntry[];
  totals: {
    activeSessions: number;
    totalSessions: number;
    schemaTokensBefore: number;
    schemaTokensAfter: number;
    callTokensBefore: number;
    callTokensAfter: number;
    totalTokensBefore: number;
    totalTokensAfter: number;
    totalTokensSaved: number;
    callCount: number;
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function computeDashboardState(
  records: readonly TelemetryRecord[],
  options?: { checkPidLiveness?: boolean },
): DashboardState {
  const checkLiveness = options?.checkPidLiveness ?? true;
  const sessionMeta = new Map<
    string,
    { server: string; pid: number; ended: boolean; lastSeenMs: number }
  >();
  const serversMap = new Map<string, ServerStats>();
  const toolsMap = new Map<string, ToolImpactStats>();
  const recentCalls: RecentCallEntry[] = [];

  const getOrCreateServer = (name: string): ServerStats => {
    let existing = serversMap.get(name);
    if (!existing) {
      existing = {
        server: name,
        sessionIds: new Set(),
        active: false,
        protocolVersion: '—',
        toolCount: 0,
        schemaTokensBefore: 0,
        schemaTokensAfter: 0,
        schemaTokensSaved: 0,
        callCount: 0,
        callTokensBefore: 0,
        callTokensAfter: 0,
        callTokensSaved: 0,
        lastSeenMs: 0,
      };
      serversMap.set(name, existing);
    }
    return existing;
  };

  for (const rec of records) {
    const tsMs = Date.parse(rec.ts) || Date.now();
    const srv = getOrCreateServer(rec.server);
    srv.sessionIds.add(rec.sessionId);
    srv.lastSeenMs = Math.max(srv.lastSeenMs, tsMs);
    if (rec.protocolVersion && rec.protocolVersion !== 'unknown') {
      srv.protocolVersion = rec.protocolVersion;
    }

    const sess = sessionMeta.get(rec.sessionId) ?? {
      server: rec.server,
      pid: rec.pid,
      ended: false,
      lastSeenMs: tsMs,
    };
    sess.lastSeenMs = Math.max(sess.lastSeenMs, tsMs);
    if (rec.event === 'session_end') {
      sess.ended = true;
    }
    sessionMeta.set(rec.sessionId, sess);

    if (rec.event === 'tools_list' || rec.event === 'server_discover') {
      const before = rec.tokensBefore ?? 0;
      const after = rec.tokensAfter ?? before;
      const saved = rec.tokensSaved ?? Math.max(0, before - after);
      srv.schemaTokensBefore = before;
      srv.schemaTokensAfter = after;
      srv.schemaTokensSaved = saved;
      srv.toolCount = rec.toolCountAfter ?? rec.toolCountBefore ?? srv.toolCount;

      if (Array.isArray(rec.tools)) {
        for (const t of rec.tools) {
          const key = `${rec.server}::${t.name}`;
          const prev = toolsMap.get(key);
          const schemaSaved = Math.max(0, t.tokensBefore - t.tokensAfter);
          const callSaved = prev?.callTokensSaved ?? 0;
          const callAfter = prev?.callTokensAfter ?? 0;
          toolsMap.set(key, {
            server: rec.server,
            name: t.name,
            schemaTokensBefore: t.tokensBefore,
            schemaTokensAfter: t.tokensAfter,
            schemaTokensSaved: schemaSaved,
            kept: t.kept,
            callCount: prev?.callCount ?? 0,
            callTokensAfter: callAfter,
            callTokensSaved: callSaved,
            tokensSaved: schemaSaved + callSaved,
            totalImpactTokens: t.tokensAfter + callAfter,
          });
        }
      }
    } else if (rec.event === 'tools_call') {
      const reqTok = rec.requestTokens ?? 0;
      const before = rec.tokensBefore ?? 0;
      const after = rec.tokensAfter ?? before;
      const saved = rec.tokensSaved ?? Math.max(0, before - after);

      srv.callCount += 1;
      srv.callTokensBefore += reqTok + before;
      srv.callTokensAfter += reqTok + after;
      srv.callTokensSaved += saved;

      const toolName = rec.tool ?? 'unknown';
      const key = `${rec.server}::${toolName}`;
      const existingTool = toolsMap.get(key) ?? {
        server: rec.server,
        name: toolName,
        schemaTokensBefore: 0,
        schemaTokensAfter: 0,
        schemaTokensSaved: 0,
        kept: true,
        callCount: 0,
        callTokensAfter: 0,
        callTokensSaved: 0,
        tokensSaved: 0,
        totalImpactTokens: 0,
      };
      existingTool.callCount += 1;
      existingTool.callTokensAfter += reqTok + after;
      existingTool.callTokensSaved += saved;
      existingTool.tokensSaved = existingTool.schemaTokensSaved + existingTool.callTokensSaved;
      existingTool.totalImpactTokens =
        existingTool.schemaTokensAfter + existingTool.callTokensAfter;
      toolsMap.set(key, existingTool);

      recentCalls.push({
        ts: rec.ts,
        server: rec.server,
        tool: toolName,
        latencyMs: rec.latencyMs ?? 0,
        requestTokens: reqTok,
        tokensBefore: before,
        tokensAfter: after,
        tokensSaved: saved,
        truncated: Boolean(rec.truncated),
      });
    } else if (rec.event === 'rpc_error' && rec.tool) {
      recentCalls.push({
        ts: rec.ts,
        server: rec.server,
        tool: rec.tool,
        latencyMs: rec.latencyMs ?? 0,
        requestTokens: rec.requestTokens ?? 0,
        tokensBefore: 0,
        tokensAfter: 0,
        tokensSaved: 0,
        truncated: false,
        error: rec.error ?? 'error',
      });
    }
  }

  let activeSessions = 0;
  for (const sess of sessionMeta.values()) {
    const alive = !sess.ended && (!checkLiveness || isProcessAlive(sess.pid));
    if (alive) {
      activeSessions += 1;
      const srv = serversMap.get(sess.server);
      if (srv) srv.active = true;
    }
  }

  const servers = Array.from(serversMap.values()).sort(
    (a, b) =>
      b.schemaTokensAfter + b.callTokensAfter - (a.schemaTokensAfter + a.callTokensAfter),
  );

  const topTools = Array.from(toolsMap.values())
    .sort((a, b) => {
      const aScore = a.totalImpactTokens || a.schemaTokensBefore;
      const bScore = b.totalImpactTokens || b.schemaTokensBefore;
      return bScore - aScore;
    })
    .slice(0, 10);

  recentCalls.reverse();

  const schemaTokensBefore = servers.reduce((s, r) => s + r.schemaTokensBefore, 0);
  const schemaTokensAfter = servers.reduce((s, r) => s + r.schemaTokensAfter, 0);
  const callTokensBefore = servers.reduce((s, r) => s + r.callTokensBefore, 0);
  const callTokensAfter = servers.reduce((s, r) => s + r.callTokensAfter, 0);
  const totalTokensBefore = schemaTokensBefore + callTokensBefore;
  const totalTokensAfter = schemaTokensAfter + callTokensAfter;
  const totalTokensSaved = Math.max(0, totalTokensBefore - totalTokensAfter);
  const callCount = servers.reduce((s, r) => s + r.callCount, 0);

  return {
    servers,
    topTools,
    recentCalls,
    totals: {
      activeSessions,
      totalSessions: sessionMeta.size,
      schemaTokensBefore,
      schemaTokensAfter,
      callTokensBefore,
      callTokensAfter,
      totalTokensBefore,
      totalTokensAfter,
      totalTokensSaved,
      callCount,
    },
  };
}

/**
 * Incrementally reads newly appended JSONL lines from all session logs in `sessionDir`.
 */
export class SessionLogTailer {
  private readonly sessionDir: string;
  private readonly offsets = new Map<string, number>();
  private readonly remainders = new Map<string, string>();
  private readonly records: TelemetryRecord[] = [];
  private readonly maxRecords: number;

  constructor(sessionDir: string = getDefaultSessionDir(), maxRecords = 20_000) {
    this.sessionDir = sessionDir;
    this.maxRecords = maxRecords;
  }

  reset(): void {
    this.offsets.clear();
    this.remainders.clear();
    this.records.length = 0;
  }

  poll(): TelemetryRecord[] {
    if (!existsSync(this.sessionDir)) {
      return this.records;
    }

    let entries: string[];
    try {
      entries = readdirSync(this.sessionDir)
        .filter((name) => name.endsWith('.jsonl'))
        .sort();
    } catch {
      return this.records;
    }

    for (const fileName of entries) {
      const fullPath = path.join(this.sessionDir, fileName);
      let fileSize: number;
      try {
        fileSize = statSync(fullPath).size;
      } catch {
        continue;
      }

      const prevOffset = this.offsets.get(fullPath) ?? 0;
      if (fileSize <= prevOffset) {
        continue;
      }

      const delta = fileSize - prevOffset;
      const buf = Buffer.alloc(delta);
      let fd: number | null = null;
      try {
        fd = openSync(fullPath, 'r');
        const bytesRead = readSync(fd, buf, 0, delta, prevOffset);
        this.offsets.set(fullPath, prevOffset + bytesRead);

        const text = (this.remainders.get(fullPath) ?? '') + buf.toString('utf8', 0, bytesRead);
        const lines = text.split('\n');
        const trailing = lines.pop() ?? '';
        this.remainders.set(fullPath, trailing);

        for (const raw of lines) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as TelemetryRecord;
            if (parsed && typeof parsed.server === 'string' && typeof parsed.event === 'string') {
              this.records.push(parsed);
            }
          } catch {
            // Skip partial or malformed lines safely
          }
        }
      } catch {
        // File might be rotated/removed mid-poll
      } finally {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
        }
      }
    }

    if (this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }

    return this.records;
  }
}

export interface RenderTopOptions {
  width?: number;
  height?: number;
  color?: boolean;
  contextWindow?: number;
  sessionDir?: string;
}

export function renderTopFrame(state: DashboardState, options: RenderTopOptions = {}): string {
  const width = Math.max(76, Math.min(132, options.width ?? process.stdout.columns ?? 100));
  const height = Math.max(22, options.height ?? process.stdout.rows ?? 34);
  const contextWindow = options.contextWindow ?? 200_000;
  const styler = createStyler(options.color ?? shouldUseColor());
  const rule = styler.gray('─'.repeat(width));
  const lines: string[] = [];

  const { totals } = state;
  const savedPct =
    totals.totalTokensBefore > 0
      ? (totals.totalTokensSaved / totals.totalTokensBefore) * 100
      : 0;
  const ctxRatio = totals.totalTokensAfter / contextWindow;

  // Title Bar
  const leftTitle = `${styler.bold(styler.white('MCP-XRAY'))} ${styler.blue('TOP')}  ${styler.gray('│')}  ${
    totals.activeSessions > 0
      ? styler.blue(`● ${totals.activeSessions} LIVE`)
      : styler.dim('○ IDLE')
  } ${styler.dim(`(${totals.totalSessions} sessions)`)}`;
  const rightMeta = styler.dim(`q quit · r reload`);
  const titleGap = Math.max(2, width - visibleLength(leftTitle) - visibleLength(rightMeta));
  lines.push(`${leftTitle}${' '.repeat(titleGap)}${rightMeta}`);
  lines.push(rule);

  // Summary Strip
  const savingsBlock =
    totals.totalTokensSaved > 0
      ? `${styler.gold(`SAVED ${formatNumber(totals.totalTokensSaved)} (-${savedPct.toFixed(1)}%)`)}`
      : styler.dim('SAVED 0 (enable --prune-schemas)');
  lines.push(
    `  ${styler.dim('BURN')} ${styler.bold(styler.white(formatNumber(totals.totalTokensAfter)))} tok ` +
      `${styler.gray('(')}${styler.dim('schemas')} ${styler.blue(formatNumber(totals.schemaTokensAfter))} ` +
      `${styler.gray('+')} ${styler.dim('calls')} ${styler.white(formatNumber(totals.callTokensAfter))}${styler.gray(')')}` +
      `  ${styler.gray('│')}  ${savingsBlock}`,
  );
  lines.push(
    `  ${styler.dim('CTX ')} ${renderBar(ctxRatio, 24, styler)} ${styler.white(formatPercent(ctxRatio))} of ${formatNumber(contextWindow)}  ` +
      `${styler.gray('│')}  ${styler.dim('calls:')} ${styler.white(String(totals.callCount))}`,
  );
  lines.push(rule);

  // Empty state guidance
  if (state.servers.length === 0) {
    lines.push('');
    lines.push(`  ${styler.dim('No MCP telemetry sessions recorded yet.')}`);
    lines.push(
      `  ${styler.dim('Watch path:')} ${styler.white(options.sessionDir ?? getDefaultSessionDir())}`,
    );
    lines.push('');
    lines.push(
      `  ${styler.dim('Start a proxied server in another terminal:')}`,
    );
    lines.push(
      `  ${styler.blue('npx -y mcp-xray --prune-schemas -- <your-mcp-server-cmd>')}`,
    );
    lines.push('');
    return lines.join('\n');
  }

  // Section 1: Active MCP Servers
  lines.push(styler.blue('SERVERS'));
  lines.push(
    [
      padRight(styler.dim('NAME'), 22),
      padRight(styler.dim('STATE'), 8),
      padLeft(styler.dim('TOOLS'), 6),
      padLeft(styler.dim('SCHEMAS'), 11),
      padLeft(styler.dim('CALLS'), 11),
      padLeft(styler.dim('SAVED'), 14),
    ].join(' '),
  );
  for (const srv of state.servers.slice(0, 6)) {
    const badge = srv.active ? styler.blue('LIVE') : styler.gray('IDLE');
    const savedTotal = srv.schemaTokensSaved + srv.callTokensSaved;
    const savedStr =
      savedTotal > 0 ? styler.gold(`-${formatNumber(savedTotal)}`) : styler.gray('0');
    lines.push(
      [
        padRight(styler.white(truncatePlain(srv.server, 22)), 22),
        padRight(badge, 8),
        padLeft(styler.dim(String(srv.toolCount)), 6),
        padLeft(styler.blue(formatNumber(srv.schemaTokensAfter)), 11),
        padLeft(styler.white(formatNumber(srv.callTokensAfter)), 11),
        padLeft(savedStr, 14),
      ].join(' '),
    );
  }

  lines.push(rule);

  // Section 2: Top 10 Heaviest Tools
  const maxToolRows = Math.min(10, Math.max(4, Math.floor((height - 16) * 0.55)));
  lines.push(styler.blue(`TOP ${Math.min(10, state.topTools.length)} HEAVIEST TOOLS`));
  lines.push(
    [
      padRight(styler.dim('TOOL'), 28),
      padRight(styler.dim('SERVER'), 16),
      padLeft(styler.dim('SCHEMA'), 10),
      padLeft(styler.dim('CALLS'), 6),
      padLeft(styler.dim('CALL TOK'), 10),
      padLeft(styler.dim('SAVED'), 11),
    ].join(' '),
  );

  for (const tool of state.topTools.slice(0, maxToolRows)) {
    const schemaCell = tool.kept
      ? styler.blue(formatNumber(tool.schemaTokensAfter))
      : styler.gray('DROPPED');
    const savedCell =
      tool.tokensSaved > 0 ? styler.gold(`-${formatNumber(tool.tokensSaved)}`) : styler.gray('0');
    lines.push(
      [
        padRight(styler.white(truncatePlain(tool.name, 28)), 28),
        padRight(styler.dim(truncatePlain(tool.server, 16)), 16),
        padLeft(schemaCell, 10),
        padLeft(styler.dim(String(tool.callCount)), 6),
        padLeft(styler.white(formatNumber(tool.callTokensAfter)), 10),
        padLeft(savedCell, 11),
      ].join(' '),
    );
  }

  lines.push(rule);

  // Section 3: Recent tools/call feed
  const remainingRows = Math.max(3, height - lines.length - 3);
  lines.push(styler.blue('RECENT TOOLS/CALL FEED'));
  if (state.recentCalls.length === 0) {
    lines.push(`  ${styler.dim('Waiting for tools/call traffic…')}`);
  } else {
    lines.push(
      [
        padRight(styler.dim('TIME'), 10),
        padRight(styler.dim('SERVER'), 14),
        padRight(styler.dim('TOOL'), 24),
        padLeft(styler.dim('LATENCY'), 9),
        padLeft(styler.dim('TOKENS (Δ)'), 18),
      ].join(' '),
    );
    for (const call of state.recentCalls.slice(0, remainingRows)) {
      const timeStr = call.ts.length >= 19 ? call.ts.slice(11, 19) : call.ts;
      const deltaCell = call.error
        ? styler.red('[ERR]')
        : call.truncated
          ? styler.gold(
              `${formatNumber(call.tokensAfter)} (-${formatNumber(call.tokensSaved)})`,
            )
          : styler.white(`${formatNumber(call.tokensAfter)} tok`);

      lines.push(
        [
          padRight(styler.gray(timeStr), 10),
          padRight(styler.dim(truncatePlain(call.server, 14)), 14),
          padRight(styler.white(truncatePlain(call.tool, 24)), 24),
          padLeft(styler.dim(formatDurationMs(call.latencyMs)), 9),
          padLeft(deltaCell, 18),
        ].join(' '),
      );
    }
  }

  return lines.join('\n');
}

export interface TopDashboardOptions {
  sessionDir?: string;
  refreshMs?: number;
  once?: boolean;
  contextWindow?: number;
}

export async function runTopDashboard(options: TopDashboardOptions = {}): Promise<void> {
  const sessionDir = options.sessionDir ?? getDefaultSessionDir();
  const refreshMs = Math.max(100, options.refreshMs ?? 500);
  const contextWindow = options.contextWindow ?? 200_000;
  const tailer = new SessionLogTailer(sessionDir);

  if (options.once || !process.stdout.isTTY) {
    const records = tailer.poll();
    const state = computeDashboardState(records);
    process.stdout.write(`${renderTopFrame(state, { contextWindow, sessionDir })}\n`);
    return;
  }

  // Interactive alternate-screen TTY loop
  const enterAltScreen = () => process.stdout.write('\x1b[?1049h\x1b[?25l');
  const exitAltScreen = () => process.stdout.write('\x1b[?25h\x1b[?1049l');

  const render = () => {
    const records = tailer.poll();
    const state = computeDashboardState(records);
    const frame = renderTopFrame(state, {
      width: process.stdout.columns,
      height: process.stdout.rows,
      contextWindow,
      sessionDir,
      color: true,
    });
    process.stdout.write(`\x1b[H\x1b[2J${frame}\n`);
  };

  enterAltScreen();
  render();

  await new Promise<void>((resolve) => {
    const timer = setInterval(render, refreshMs);

    const cleanup = () => {
      clearInterval(timer);
      process.stdout.off('resize', render);
      process.off('SIGINT', cleanup);
      process.off('SIGTERM', cleanup);
      if (process.stdin.isTTY) {
        try {
          process.stdin.setRawMode(false);
        } catch {
          // ignore
        }
        process.stdin.pause();
        process.stdin.off('data', onKey);
      }
      exitAltScreen();
      resolve();
    };

    const onKey = (chunk: Buffer) => {
      const key = chunk.toString('utf8');
      if (key === 'q' || key === 'Q' || key === '\u0003') {
        cleanup();
      } else if (key === 'r' || key === 'R') {
        tailer.reset();
        render();
      }
    };

    process.stdout.on('resize', render);
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('data', onKey);
    }
  });
}
