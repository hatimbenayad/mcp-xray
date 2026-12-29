import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { formatAuditReport, runAudit, runInit } from '../src/audit.js';
import { prepareCliArgs } from '../src/cli.js';
import { JsonRpcLineFramer, type JsonRpcMessage } from '../src/protocol/jsonrpc.js';
import { runProxy, type TelemetryRecord } from '../src/proxy.js';
import { SessionLogTailer, computeDashboardState, renderTopFrame } from '../src/tui.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, 'fixtures', 'mock-mcp-server.mjs');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI argument preprocessing', () => {
  it('routes default `mcp-xray -- <cmd>` to proxy without swallowing upstream flags', () => {
    const parsed = prepareCliArgs([
      '--prune-schemas',
      '--deny',
      'delete_*',
      '--',
      'npx',
      '-y',
      '@modelcontextprotocol/server-github',
      '--help',
    ]);
    expect(parsed.commanderArgs).toEqual(['proxy', '--prune-schemas', '--deny', 'delete_*']);
    expect(parsed.upstreamCommand).toBe('npx');
    expect(parsed.upstreamArgs).toEqual(['-y', '@modelcontextprotocol/server-github', '--help']);
  });

  it('preserves explicit subcommands before `--`', () => {
    const parsed = prepareCliArgs(['audit', '--json', '--', 'node', 'server.js', '--mode', '2026-07-28']);
    expect(parsed.commanderArgs).toEqual(['audit', '--json']);
    expect(parsed.upstreamCommand).toBe('node');
    expect(parsed.upstreamArgs).toEqual(['server.js', '--mode', '2026-07-28']);
  });
});

describe('audit across MCP protocol versions & transports', () => {
  it('audits 2025-11-25 stdio server with cursor pagination and computes pruning savings', async () => {
    const report = await runAudit({
      command: process.execPath,
      args: [MOCK_SERVER, '--mode', '2025-11-25', '--paginate'],
      model: 'o200k',
      stripOptionalDescriptions: true,
    });

    expect(report.totals.succeededServers).toBe(1);
    expect(report.totals.toolCount).toBe(5);
    expect(report.totals.totalTokens).toBeGreaterThan(200);
    expect(report.totals.savedTokens).toBeGreaterThan(0);
    expect(report.totals.savingsPercent).toBeGreaterThan(20);
    expect(report.servers[0]?.protocolVersion).toBe('2025-11-25');

    const formatted = formatAuditReport(report, { color: false });
    expect(formatted).toContain('MCP-XRAY AUDIT');
    expect(formatted).toContain('TOTAL TOKENS');
    expect(formatted).toContain('search_repositories');
  });

  it('audits 2026-07-28 stateless server via server/discover', async () => {
    const report = await runAudit({
      command: process.execPath,
      args: [MOCK_SERVER, '--mode', '2026-07-28'],
      protocol: '2026-07-28',
      model: 'claude',
    });

    expect(report.totals.succeededServers).toBe(1);
    expect(report.servers[0]?.protocolVersion).toBe('2026-07-28');
    expect(report.servers[0]?.stateless).toBe(true);
    expect(report.totals.toolCount).toBe(5);
  });

  it('falls back cleanly to 2025-03-26 when server rejects newer protocol versions', async () => {
    const report = await runAudit({
      command: process.execPath,
      args: [MOCK_SERVER, '--mode', '2025-03-26'],
      protocol: 'auto',
    });

    expect(report.totals.succeededServers).toBe(1);
    expect(report.servers[0]?.protocolVersion).toBe('2025-03-26');
    expect(report.totals.toolCount).toBe(5);
  });

  it('audits multi-server .mcp.json combining stdio and Streamable HTTP (SSE) servers', async () => {
    const server = http.createServer((req, res) => {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          res.writeHead(202);
          res.end();
          return;
        }
        const msg = JSON.parse(raw);
        if (msg.method === 'server/discover') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'MCP-Protocol-Version': '2026-07-28',
            'MCP-Session-Id': 'sess-http-1',
          });
          const payload = {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2026-07-28',
              serverInfo: { name: 'http-sse-server', version: '1.0.0' },
              tools: [
                {
                  name: 'remote_query',
                  description: 'This tool allows you to run a remote SQL analytics query over HTTP.',
                  inputSchema: {
                    $schema: 'http://json-schema.org/draft-07/schema#',
                    type: 'object',
                    additionalProperties: false,
                    required: ['sql'],
                    properties: {
                      sql: { type: 'string', description: 'SQL statement to execute.' },
                    },
                  },
                },
              ],
            },
          };
          res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          return;
        }
        res.writeHead(202);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const dir = makeTempDir('mcp-xray-audit-');
      const cfgPath = path.join(dir, '.mcp.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            local_mock: {
              command: process.execPath,
              args: [MOCK_SERVER],
            },
            remote_http: {
              url: `http://127.0.0.1:${port}/mcp`,
            },
          },
        }),
        'utf8',
      );

      const report = await runAudit({ configPath: cfgPath, cwd: dir });
      expect(report.totals.succeededServers).toBe(2);
      expect(report.totals.failedServers).toBe(0);
      expect(report.totals.toolCount).toBe(6);
      // Ranked descending by total tokens (local_mock has 5 bloated tools > remote_http 1 tool)
      expect(report.servers[0]?.server).toBe('local_mock');
      expect(report.servers[1]?.server).toBe('remote_http');
      expect(report.servers[1]?.transport).toBe('http');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('transparent stdio proxy + telemetry + top dashboard', () => {
  it('prunes tools/list, blocks denied tools/call, truncates oversized responses, keeps stdout clean, and feeds top', async () => {
    const sessionDir = makeTempDir('mcp-xray-sessions-');
    const clientIn = new PassThrough();
    const clientOut = new PassThrough();
    const diagOut = new PassThrough();

    const receivedMessages: JsonRpcMessage[] = [];
    const outFramer = new JsonRpcLineFramer();
    const diagChunks: string[] = [];

    const waiters = new Map<number, (msg: JsonRpcMessage) => void>();
    clientOut.on('data', (chunk: Buffer) => {
      const frames = outFramer.push(chunk);
      for (const f of frames) {
        // Every single stdout line MUST be valid JSON-RPC — zero log corruption!
        expect(f.ok).toBe(true);
        if (f.ok && !Array.isArray(f.payload)) {
          receivedMessages.push(f.payload);
          if ('id' in f.payload && typeof f.payload.id === 'number') {
            const w = waiters.get(f.payload.id);
            if (w) {
              waiters.delete(f.payload.id);
              w(f.payload);
            }
          }
        }
      }
    });

    diagOut.on('data', (chunk: Buffer) => {
      diagChunks.push(chunk.toString('utf8'));
    });

    const sendAndWait = (msg: { jsonrpc: '2.0'; id: number; method: string; params?: Record<string, unknown> }) =>
      new Promise<JsonRpcMessage>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for id=${msg.id}`)), 8000);
        waiters.set(msg.id, (resp) => {
          clearTimeout(timer);
          resolve(resp);
        });
        clientIn.write(`${JSON.stringify(msg)}\n`);
      });

    const proxyPromise = runProxy({
      command: process.execPath,
      args: [MOCK_SERVER, '--mode', '2026-07-28'],
      serverName: 'github-mock',
      deny: ['delete_*'],
      pruneSchemas: true,
      stripOptionalDescriptions: true,
      maxDescChars: 120,
      maxResponseTokens: 350,
      model: 'o200k',
      sessionDir,
      clientInput: clientIn,
      clientOutput: clientOut,
      diagnosticOutput: diagOut,
      registerSignalHandlers: false,
    });

    // 1. 2026-07-28 stateless server/discover -> should prune tools and preserve _meta
    const discoverResp = await sendAndWait({
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
      params: { protocolVersion: '2026-07-28' },
    });
    expect('result' in discoverResp).toBe(true);
    if ('result' in discoverResp) {
      const r = discoverResp.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }>; _meta: Record<string, unknown> };
      expect(r._meta).toEqual({ stateless: true });
      expect(r.tools.map((t) => t.name)).toEqual([
        'search_repositories',
        'read_file_contents',
        'get_huge_report',
      ]);
      expect(r.tools[0]?.inputSchema.$schema).toBeUndefined();
      expect(r.tools[0]?.inputSchema.additionalProperties).toBeUndefined();
    }

    // 2. Denied tools/call -> blocked locally with JSON-RPC -32601 error
    const deniedResp = await sendAndWait({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'delete_repository', arguments: { id: 'repo-1' } },
    });
    expect('error' in deniedResp).toBe(true);
    if ('error' in deniedResp) {
      expect(deniedResp.error.code).toBe(-32601);
      expect(deniedResp.error.message).toContain('blocked by mcp-xray policy');
    }

    // 3. Oversized tools/call -> truncated within 350 tokens with notice
    const callResp = await sendAndWait({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_huge_report', arguments: { format: 'json', items: 160 } },
    });
    expect('result' in callResp).toBe(true);
    if ('result' in callResp) {
      const r = callResp.result as { content: Array<{ text: string }> };
      expect(r.content[0]?.text).toMatch(/\[mcp-xray: truncated [\d,]+ -> [\d,]+ tokens\]/);
    }

    clientIn.end();
    const summary = await proxyPromise;

    expect(summary.exitCode).toBe(0);
    expect(summary.totalTokensSaved).toBeGreaterThan(1000);
    expect(summary.toolCalls).toBe(1);
    expect(diagChunks.join('')).toContain('github-mock');
    expect(existsSync(summary.telemetryPath)).toBe(true);

    // Verify JSONL telemetry contents & `mcp-xray top` aggregation/rendering
    const rawLines = readFileSync(summary.telemetryPath, 'utf8').trim().split('\n');
    const parsedRecords = rawLines.map((l) => JSON.parse(l) as TelemetryRecord);
    expect(parsedRecords.some((r) => r.event === 'session_start')).toBe(true);
    expect(parsedRecords.some((r) => r.event === 'server_discover' && r.pruned === true)).toBe(true);
    expect(parsedRecords.some((r) => r.event === 'tools_call' && r.truncated === true)).toBe(true);
    expect(parsedRecords.some((r) => r.event === 'session_end')).toBe(true);

    const tailer = new SessionLogTailer(sessionDir);
    const tailed = tailer.poll();
    expect(tailed.length).toBe(parsedRecords.length);

    const dashState = computeDashboardState(tailed, { checkPidLiveness: false });
    expect(dashState.servers).toHaveLength(1);
    expect(dashState.servers[0]?.server).toBe('github-mock');
    expect(dashState.totals.totalTokensSaved).toBeGreaterThan(1000);
    expect(dashState.recentCalls.length).toBeGreaterThanOrEqual(1);

    const frame = renderTopFrame(dashState, { width: 100, height: 32, color: false });
    expect(frame).toContain('MCP-XRAY TOP');
    expect(frame).toContain('github-mock');
    expect(frame).toContain('get_huge_report');
    expect(frame).toContain('SAVED');
  });
});

describe('mcp-xray init', () => {
  it('generates mcp-xray.json from project .mcp.json with live audit insights', async () => {
    const dir = makeTempDir('mcp-xray-init-');
    writeFileSync(
      path.join(dir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [MOCK_SERVER],
          },
        },
      }),
      'utf8',
    );

    const res = await runInit({ cwd: dir, audit: true });
    expect(existsSync(res.outputPath)).toBe(true);
    expect(res.serverCount).toBe(1);
    expect(res.config.servers?.demo?.pruneSchemas).toBe(true);
    expect(res.auditReport?.totals.savedTokens).toBeGreaterThan(0);

    // Refuses overwrite unless --force is passed
    await expect(runInit({ cwd: dir, audit: false })).rejects.toThrow(/already exists/);
    const forced = await runInit({ cwd: dir, audit: false, force: true });
    expect(forced.config.servers?.demo).toBeDefined();
  });
});
