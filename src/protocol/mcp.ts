import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  JsonRpcLineFramer,
  isJsonRpcErrorResponse,
  isJsonRpcResponse,
  serializeJsonRpc,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './jsonrpc.js';

export const MCP_PROTOCOL_STATELESS = '2026-07-28' as const;
export const MCP_PROTOCOL_STATEFUL_LATEST = '2025-11-25' as const;
export const MCP_PROTOCOL_LEGACY = '2025-03-26' as const;

export const SUPPORTED_PROTOCOL_VERSIONS = [
  MCP_PROTOCOL_STATELESS,
  MCP_PROTOCOL_STATEFUL_LATEST,
  MCP_PROTOCOL_LEGACY,
] as const;

export type McpProtocolVersion = (typeof SUPPORTED_PROTOCOL_VERSIONS)[number] | string;
export type ProtocolPreference = 'auto' | '2026-07-28' | '2025-11-25' | '2025-03-26';

export type JsonSchema = Record<string, unknown>;
export type McpMeta = Record<string, unknown>;

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  [key: string]: unknown;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: McpToolAnnotations;
  _meta?: McpMeta;
  [key: string]: unknown;
}

export interface McpToolsListResult {
  tools: McpTool[];
  nextCursor?: string;
  _meta?: McpMeta;
  [key: string]: unknown;
}

export interface McpServerInfo {
  name: string;
  version?: string;
  title?: string;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo?: McpServerInfo;
  instructions?: string;
  _meta?: McpMeta;
  [key: string]: unknown;
}

export interface McpServerDiscoverResult {
  protocolVersion?: string;
  serverInfo?: McpServerInfo;
  capabilities?: Record<string, unknown>;
  instructions?: string;
  tools?: McpTool[];
  resources?: unknown[];
  prompts?: unknown[];
  _meta?: McpMeta;
  [key: string]: unknown;
}

export interface McpTextContent {
  type: 'text';
  text: string;
  annotations?: Record<string, unknown>;
  _meta?: McpMeta;
  [key: string]: unknown;
}

export interface McpGenericContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: {
    uri?: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type McpContentBlock = McpTextContent | McpGenericContent;

export interface McpToolCallResult {
  content: McpContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: McpMeta;
  [key: string]: unknown;
}

export interface McpClientInfo {
  name: string;
  version: string;
}

const DEFAULT_CLIENT_INFO: McpClientInfo = {
  name: 'mcp-xray',
  version: '0.1.0',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isMcpToolsListResult(value: unknown): value is McpToolsListResult {
  return isRecord(value) && Array.isArray(value.tools);
}

export function isMcpServerDiscoverResult(value: unknown): value is McpServerDiscoverResult {
  return (
    isRecord(value) &&
    (Array.isArray(value.tools) ||
      isRecord(value.capabilities) ||
      isRecord(value.serverInfo) ||
      typeof value.protocolVersion === 'string')
  );
}

export function isMcpToolCallResult(value: unknown): value is McpToolCallResult {
  return isRecord(value) && Array.isArray(value.content);
}

const WINDOWS_CMD_SHIMS = new Set(['npx', 'npm', 'pnpm', 'yarn', 'corepack', 'uvx', 'mcp-xray']);

function resolveWindowsExecutable(command: string): { command: string; needsShell: boolean } {
  if (process.platform !== 'win32') {
    return { command, needsShell: false };
  }

  const lower = command.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return { command, needsShell: true };
  }
  if (lower.endsWith('.exe')) {
    return { command, needsShell: false };
  }
  if (WINDOWS_CMD_SHIMS.has(lower)) {
    return { command: `${command}.cmd`, needsShell: true };
  }

  // Probe PATH for .exe vs .cmd/.bat if no extension was given
  if (!path.extname(command) && !command.includes('\\') && !command.includes('/')) {
    const pathEntries = (process.env.PATH ?? '').split(';').filter(Boolean);
    for (const dir of pathEntries) {
      if (existsSync(path.join(dir, `${command}.exe`))) {
        return { command, needsShell: false };
      }
      if (existsSync(path.join(dir, `${command}.cmd`))) {
        return { command: `${command}.cmd`, needsShell: true };
      }
      if (existsSync(path.join(dir, `${command}.bat`))) {
        return { command: `${command}.bat`, needsShell: true };
      }
    }
  }

  return { command, needsShell: false };
}

function escapeWinCmdArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

export interface SpawnMcpOptions {
  cwd?: string;
  env?: Record<string, string>;
  stderr?: 'pipe' | 'inherit' | 'ignore';
}

/**
 * Safely spawns an upstream stdio MCP server across POSIX and Windows
 * (handling .cmd/.bat shims like npx without breaking argument boundaries).
 */
export function spawnMcpProcess(
  command: string,
  args: string[],
  options?: SpawnMcpOptions,
): ChildProcess {
  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options?.env ?? {}),
  };

  const resolved = resolveWindowsExecutable(command);
  const stdio: ['pipe', 'pipe', 'pipe' | 'inherit' | 'ignore'] = [
    'pipe',
    'pipe',
    options?.stderr ?? 'pipe',
  ];

  if (resolved.needsShell && process.platform === 'win32') {
    const cmdLine = [escapeWinCmdArg(resolved.command), ...args.map(escapeWinCmdArg)].join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
      cwd: options?.cwd,
      env: mergedEnv,
      stdio,
      windowsHide: true,
    });
  }

  return spawn(resolved.command, args, {
    cwd: options?.cwd,
    env: mergedEnv,
    stdio,
    windowsHide: true,
    shell: false,
  });
}

export interface McpConnectionInfo {
  protocolVersion: string;
  serverInfo?: McpServerInfo;
  stateless: boolean;
  discoveredTools?: McpTool[];
}

export interface McpStdioClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  clientInfo?: McpClientInfo;
}

interface PendingRpc {
  resolve: (response: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Lightweight, dependency-free MCP stdio client supporting:
 * - 2026-07-28 stateless `server/discover` & `_meta`
 * - 2025-11-25 / 2025-03-26 stateful `initialize` + `notifications/initialized`
 * - Paginated `tools/list` (`nextCursor`)
 */
export class McpStdioClient {
  private readonly options: McpStdioClientOptions;
  private child: ChildProcess | null = null;
  private readonly framer = new JsonRpcLineFramer();
  private readonly pending = new Map<JsonRpcId, PendingRpc>();
  private nextId = 1;
  private stderrChunks: string[] = [];
  private closed = false;
  private connectionInfo: McpConnectionInfo | null = null;

  constructor(options: McpStdioClientOptions) {
    this.options = options;
  }

  get stderrOutput(): string {
    return this.stderrChunks.join('').trim();
  }

  async connect(preference: ProtocolPreference = 'auto'): Promise<McpConnectionInfo> {
    this.startProcess();

    if (preference === '2026-07-28') {
      const discovered = await this.tryServerDiscover();
      if (discovered) {
        this.connectionInfo = discovered;
        return discovered;
      }
      return this.performInitialize([MCP_PROTOCOL_STATELESS]);
    }

    if (preference === '2025-11-25') {
      return this.performInitialize([MCP_PROTOCOL_STATEFUL_LATEST]);
    }

    if (preference === '2025-03-26') {
      return this.performInitialize([MCP_PROTOCOL_LEGACY]);
    }

    // Auto mode: negotiate 2026-07-28 first (supports both stateless and stateful servers),
    // gracefully falling back to 2025-11-25 and 2025-03-26.
    try {
      return await this.performInitialize([
        MCP_PROTOCOL_STATELESS,
        MCP_PROTOCOL_STATEFUL_LATEST,
        MCP_PROTOCOL_LEGACY,
      ]);
    } catch (initErr) {
      // Some purely stateless 2026-07-28 servers only implement server/discover + tools/list
      const discovered = await this.tryServerDiscover();
      if (discovered) {
        this.connectionInfo = discovered;
        return discovered;
      }
      throw initErr;
    }
  }

  async listTools(): Promise<McpTool[]> {
    if (this.connectionInfo?.discoveredTools && this.connectionInfo.discoveredTools.length > 0) {
      return this.connectionInfo.discoveredTools;
    }

    const allTools: McpTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < 100; page++) {
      const params: Record<string, unknown> = {};
      if (cursor !== undefined) {
        params.cursor = cursor;
      }
      const response = await this.request('tools/list', Object.keys(params).length > 0 ? params : undefined);
      if (isJsonRpcErrorResponse(response)) {
        throw new Error(`tools/list failed (${response.error.code}): ${response.error.message}`);
      }
      if (!isMcpToolsListResult(response.result)) {
        throw new Error('Server returned malformed tools/list result (missing tools array)');
      }
      allTools.push(...response.result.tools);

      const nextCursor = response.result.nextCursor;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return allTools;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
    const response = await this.request('tools/call', { name, arguments: args });
    if (isJsonRpcErrorResponse(response)) {
      throw new Error(`tools/call failed (${response.error.code}): ${response.error.message}`);
    }
    if (!isMcpToolCallResult(response.result)) {
      throw new Error('Server returned malformed tools/call result');
    }
    return response.result;
  }

  async request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    if (!this.child || !this.child.stdin || this.closed) {
      throw new Error('MCP stdio client is not connected');
    }

    const id = this.nextId++;
    const req: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    const timeoutMs = this.options.timeoutMs ?? 15000;

    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for '${method}' response`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      const wire = serializeJsonRpc(req);
      this.child!.stdin!.write(wire, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin || this.closed) return;
    const msg: JsonRpcMessage = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.child.stdin.write(serializeJsonRpc(msg));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP stdio client closed'));
      this.pending.delete(id);
    }

    const child = this.child;
    this.child = null;
    if (!child) return;

    try {
      child.stdin?.end();
    } catch {
      // ignore closed pipe
    }

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 1500);

      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });

      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  private startProcess(): void {
    if (this.child) return;

    const child = spawnMcpProcess(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd,
      env: this.options.env,
      stderr: 'pipe',
    });

    this.child = child;

    child.stdout?.on('data', (chunk: Buffer) => {
      const frames = this.framer.push(chunk);
      for (const frame of frames) {
        if (!frame.ok) continue;
        const messages = Array.isArray(frame.payload) ? frame.payload : [frame.payload];
        for (const msg of messages) {
          if (isJsonRpcResponse(msg) && msg.id !== null) {
            const pending = this.pending.get(msg.id);
            if (pending) {
              clearTimeout(pending.timer);
              this.pending.delete(msg.id);
              pending.resolve(msg);
            }
          }
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.stderrChunks.length < 64) {
        this.stderrChunks.push(chunk.toString('utf8'));
      }
    });

    const failPending = (reason: string) => {
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
    };

    child.on('error', (err) => {
      failPending(`Failed to spawn MCP server '${this.options.command}': ${err.message}`);
    });

    child.on('exit', (code, signal) => {
      if (!this.closed && this.pending.size > 0) {
        const stderrNote = this.stderrOutput ? ` | stderr: ${this.stderrOutput.slice(0, 300)}` : '';
        failPending(
          `MCP server exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})${stderrNote}`,
        );
      }
    });
  }

  private async tryServerDiscover(): Promise<McpConnectionInfo | null> {
    try {
      const response = await this.request('server/discover', {
        protocolVersion: MCP_PROTOCOL_STATELESS,
        clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
        _meta: { client: 'mcp-xray' },
      });
      if (isJsonRpcErrorResponse(response)) {
        return null;
      }
      if (!isMcpServerDiscoverResult(response.result)) {
        return null;
      }
      return {
        protocolVersion: response.result.protocolVersion ?? MCP_PROTOCOL_STATELESS,
        serverInfo: response.result.serverInfo,
        stateless: true,
        discoveredTools: Array.isArray(response.result.tools) ? response.result.tools : undefined,
      };
    } catch {
      return null;
    }
  }

  private async performInitialize(versions: readonly string[]): Promise<McpConnectionInfo> {
    let lastError: Error | null = null;

    for (const version of versions) {
      const response = await this.request('initialize', {
        protocolVersion: version,
        capabilities: {},
        clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
        ...(version === MCP_PROTOCOL_STATELESS ? { _meta: { client: 'mcp-xray' } } : {}),
      });

      if (isJsonRpcErrorResponse(response)) {
        lastError = new Error(
          `initialize (${version}) failed (${response.error.code}): ${response.error.message}`,
        );
        // If server rejected due to unsupported protocol version, try next fallback
        continue;
      }

      const result = isRecord(response.result)
        ? (response.result as unknown as McpInitializeResult)
        : ({ protocolVersion: version, capabilities: {} } as McpInitializeResult);

      this.notify('notifications/initialized');

      const info: McpConnectionInfo = {
        protocolVersion:
          typeof result.protocolVersion === 'string' ? result.protocolVersion : version,
        serverInfo: isRecord(result.serverInfo)
          ? (result.serverInfo as unknown as McpServerInfo)
          : undefined,
        stateless: result.protocolVersion === MCP_PROTOCOL_STATELESS,
      };
      this.connectionInfo = info;
      return info;
    }

    throw lastError ?? new Error('MCP initialize handshake failed');
  }
}

export interface McpHttpClientOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  clientInfo?: McpClientInfo;
}

/**
 * Parses JSON-RPC response payloads from either application/json
 * or text/event-stream (Streamable HTTP SSE) responses.
 */
function parseStreamableHttpBody(contentType: string, bodyText: string): JsonRpcResponse[] {
  const trimmed = bodyText.trim();
  if (!trimmed) return [];

  if (contentType.includes('text/event-stream')) {
    const responses: JsonRpcResponse[] = [];
    const events = trimmed.split(/\r?\n\r?\n/);
    for (const block of events) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) continue;
      const dataText = dataLines.join('\n').trim();
      if (!dataText || dataText === '[DONE]') continue;
      try {
        const parsed: unknown = JSON.parse(dataText);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (isJsonRpcResponse(item)) responses.push(item);
          }
        } else if (isJsonRpcResponse(parsed)) {
          responses.push(parsed);
        }
      } catch {
        // Ignore non-JSON SSE control events
      }
    }
    return responses;
  }

  const parsed: unknown = JSON.parse(trimmed);
  if (Array.isArray(parsed)) {
    return parsed.filter((item): item is JsonRpcResponse => isJsonRpcResponse(item));
  }
  return isJsonRpcResponse(parsed) ? [parsed] : [];
}

/**
 * Lightweight MCP Streamable HTTP client supporting both stateless 2026-07-28
 * and stateful 2025-11-25 / 2025-03-26 HTTP transports (JSON and SSE responses).
 */
export class McpHttpClient {
  private readonly options: McpHttpClientOptions;
  private sessionId: string | null = null;
  private protocolVersion: string = MCP_PROTOCOL_STATELESS;
  private nextId = 1;
  private connectionInfo: McpConnectionInfo | null = null;

  constructor(options: McpHttpClientOptions) {
    this.options = options;
  }

  get currentProtocolVersion(): string {
    return this.protocolVersion;
  }

  async sendMessage(message: JsonRpcMessage): Promise<JsonRpcResponse[]> {
    const controller = new AbortController();
    const timeoutMs = this.options.timeoutMs ?? 15000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': this.protocolVersion,
        ...(this.options.headers ?? {}),
      };
      if (this.sessionId) {
        headers['MCP-Session-Id'] = this.sessionId;
      }

      const res = await fetch(this.options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        signal: controller.signal,
      });

      const returnedSession = res.headers.get('mcp-session-id');
      if (returnedSession) {
        this.sessionId = returnedSession;
      }
      const returnedVersion = res.headers.get('mcp-protocol-version');
      if (returnedVersion) {
        this.protocolVersion = returnedVersion;
      }

      if (res.status === 202) {
        return [];
      }

      const bodyText = await res.text();
      if (!res.ok) {
        throw new Error(
          `HTTP ${res.status} from ${this.options.url}: ${bodyText.slice(0, 300)}`,
        );
      }

      const contentType = res.headers.get('content-type') ?? 'application/json';
      return parseStreamableHttpBody(contentType, bodyText);
    } finally {
      clearTimeout(timer);
    }
  }

  async request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const req: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const responses = await this.sendMessage(req);
    const matched = responses.find((r) => r.id === id) ?? responses[0];
    if (!matched) {
      throw new Error(`No JSON-RPC response received from ${this.options.url} for '${method}'`);
    }
    return matched;
  }

  async connect(preference: ProtocolPreference = 'auto'): Promise<McpConnectionInfo> {
    if (preference === '2026-07-28' || preference === 'auto') {
      this.protocolVersion = MCP_PROTOCOL_STATELESS;
      try {
        const discoverRes = await this.request('server/discover', {
          protocolVersion: MCP_PROTOCOL_STATELESS,
          clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
          _meta: { client: 'mcp-xray' },
        });
        if (!isJsonRpcErrorResponse(discoverRes) && isMcpServerDiscoverResult(discoverRes.result)) {
          this.protocolVersion = discoverRes.result.protocolVersion ?? MCP_PROTOCOL_STATELESS;
          this.connectionInfo = {
            protocolVersion: this.protocolVersion,
            serverInfo: discoverRes.result.serverInfo,
            stateless: true,
            discoveredTools: Array.isArray(discoverRes.result.tools)
              ? discoverRes.result.tools
              : undefined,
          };
          return this.connectionInfo;
        }
      } catch {
        // Fall through to initialize handshake
      }
    }

    const candidates =
      preference === 'auto'
        ? [MCP_PROTOCOL_STATELESS, MCP_PROTOCOL_STATEFUL_LATEST, MCP_PROTOCOL_LEGACY]
        : [preference];

    let lastError: Error | null = null;
    for (const version of candidates) {
      this.protocolVersion = version;
      try {
        const res = await this.request('initialize', {
          protocolVersion: version,
          capabilities: {},
          clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
        });
        if (isJsonRpcErrorResponse(res)) {
          lastError = new Error(`initialize (${version}) failed: ${res.error.message}`);
          continue;
        }
        const result = isRecord(res.result) ? res.result : {};
        this.protocolVersion =
          typeof result.protocolVersion === 'string' ? result.protocolVersion : version;

        try {
          await this.sendMessage({
            jsonrpc: '2.0',
            method: 'notifications/initialized',
          });
        } catch {
          // Some stateless endpoints ignore notification endpoints
        }

        this.connectionInfo = {
          protocolVersion: this.protocolVersion,
          serverInfo: isRecord(result.serverInfo)
            ? (result.serverInfo as unknown as McpServerInfo)
            : undefined,
          stateless: this.protocolVersion === MCP_PROTOCOL_STATELESS,
        };
        return this.connectionInfo;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw lastError ?? new Error(`Failed to connect to Streamable HTTP MCP server at ${this.options.url}`);
  }

  async listTools(): Promise<McpTool[]> {
    if (this.connectionInfo?.discoveredTools && this.connectionInfo.discoveredTools.length > 0) {
      return this.connectionInfo.discoveredTools;
    }

    const allTools: McpTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < 100; page++) {
      const response = await this.request(
        'tools/list',
        cursor !== undefined ? { cursor } : undefined,
      );
      if (isJsonRpcErrorResponse(response)) {
        throw new Error(`tools/list failed (${response.error.code}): ${response.error.message}`);
      }
      if (!isMcpToolsListResult(response.result)) {
        throw new Error('HTTP server returned malformed tools/list result');
      }
      allTools.push(...response.result.tools);

      const nextCursor = response.result.nextCursor;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return allTools;
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      await fetch(this.options.url, {
        method: 'DELETE',
        headers: {
          'MCP-Session-Id': this.sessionId,
          'MCP-Protocol-Version': this.protocolVersion,
          ...(this.options.headers ?? {}),
        },
        signal: controller.signal,
      });
    } catch {
      // Best-effort session teardown
    } finally {
      clearTimeout(timer);
    }
    this.sessionId = null;
  }
}
