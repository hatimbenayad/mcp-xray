import crypto from 'node:crypto';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Readable, Writable } from 'node:stream';
import {
  getDefaultSessionDir,
  inferServerName,
  loadConfig,
  resolveServerPolicy,
  type ResolvedProxyPolicy,
} from './config.js';
import {
  JsonRpcLineFramer,
  createJsonRpcError,
  isJsonRpcErrorResponse,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  isJsonRpcSuccessResponse,
  serializeJsonRpc,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcPayload,
} from './protocol/jsonrpc.js';
import {
  McpHttpClient,
  isMcpServerDiscoverResult,
  isMcpToolCallResult,
  isMcpToolsListResult,
  spawnMcpProcess,
  type McpTool,
} from './protocol/mcp.js';
import { isToolAllowed, pruneTools } from './pruner.js';
import { countJsonTokens, countToolTokens, type TokenizerModel } from './tokenizer.js';
import { truncateToolCallResult } from './truncator.js';
import { createStyler, formatNumber, shouldUseColor } from './ui.js';

export type TelemetryEventType =
  | 'session_start'
  | 'session_end'
  | 'initialize'
  | 'tools_list'
  | 'server_discover'
  | 'tools_call'
  | 'rpc_error';

export interface TelemetryToolEntry {
  name: string;
  tokensBefore: number;
  tokensAfter: number;
  kept: boolean;
}

export interface TelemetryRecord {
  ts: string;
  sessionId: string;
  pid: number;
  server: string;
  event: TelemetryEventType;
  method?: string;
  protocolVersion?: string;
  tool?: string;
  requestTokens?: number;
  tokensBefore?: number;
  tokensAfter?: number;
  tokensSaved?: number;
  bytesBefore?: number;
  bytesAfter?: number;
  bytesSaved?: number;
  toolCountBefore?: number;
  toolCountAfter?: number;
  latencyMs?: number;
  pruned?: boolean;
  truncated?: boolean;
  error?: string;
  model?: TokenizerModel;
  tools?: TelemetryToolEntry[];
}

export class SessionTelemetryWriter {
  readonly sessionId: string;
  readonly filePath: string;
  private stream: WriteStream | null = null;
  private disabled = false;

  constructor(sessionDir: string, serverName: string) {
    const now = new Date();
    const stamp = [
      now.getUTCFullYear(),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0'),
      '-',
      String(now.getUTCHours()).padStart(2, '0'),
      String(now.getUTCMinutes()).padStart(2, '0'),
      String(now.getUTCSeconds()).padStart(2, '0'),
    ].join('');
    const rand = crypto.randomBytes(3).toString('hex');
    const safeServer = serverName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'mcp';
    this.sessionId = `${stamp}-${safeServer}-${process.pid}-${rand}`;
    this.filePath = path.join(sessionDir, `${this.sessionId}.jsonl`);

    try {
      mkdirSync(sessionDir, { recursive: true });
      this.stream = createWriteStream(this.filePath, { flags: 'a', encoding: 'utf8' });
      this.stream.on('error', () => {
        // Telemetry failures must never disrupt MCP traffic
        this.disabled = true;
      });
    } catch {
      this.disabled = true;
    }
  }

  write(record: Omit<TelemetryRecord, 'ts' | 'sessionId' | 'pid'>): void {
    if (this.disabled || !this.stream) return;
    const full: TelemetryRecord = {
      ts: new Date().toISOString(),
      sessionId: this.sessionId,
      pid: process.pid,
      ...record,
    };
    try {
      this.stream.write(`${JSON.stringify(full)}\n`);
    } catch {
      this.disabled = true;
    }
  }

  async close(): Promise<void> {
    if (!this.stream) return;
    const s = this.stream;
    this.stream = null;
    await new Promise<void>((resolve) => {
      s.end(() => resolve());
    });
  }
}

interface PendingRequest {
  id: JsonRpcId;
  method: string;
  toolName?: string;
  startedAt: number;
  requestTokens: number;
  requestBytes: number;
}

function idKey(id: JsonRpcId): string {
  return `${typeof id}:${String(id)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ProxyOptions {
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  serverName?: string;
  allow?: string[];
  deny?: string[];
  pruneSchemas?: boolean;
  maxDescChars?: number;
  stripOptionalDescriptions?: boolean;
  maxResponseTokens?: number;
  model?: TokenizerModel;
  configPath?: string;
  sessionDir?: string;
  quiet?: boolean;
  cwd?: string;
  env?: Record<string, string>;
  // Injectable streams for programmatic/test usage (defaults to process.stdin / stdout / stderr)
  clientInput?: Readable;
  clientOutput?: Writable;
  diagnosticOutput?: Writable;
  registerSignalHandlers?: boolean;
}

export interface ProxyRunSummary {
  sessionId: string;
  telemetryPath: string;
  serverName: string;
  exitCode: number;
  totalTokensBefore: number;
  totalTokensAfter: number;
  totalTokensSaved: number;
  toolCalls: number;
}

/**
 * Core JSON-RPC message interceptor shared by both stdio-to-stdio and stdio-to-HTTP proxy modes.
 */
export class McpMessageInterceptor {
  readonly serverName: string;
  readonly policy: ResolvedProxyPolicy;
  private readonly telemetry: SessionTelemetryWriter;
  private readonly pending = new Map<string, PendingRequest>();
  private protocolVersion = 'unknown';

  totalTokensBefore = 0;
  totalTokensAfter = 0;
  totalTokensSaved = 0;
  toolCalls = 0;

  constructor(
    serverName: string,
    policy: ResolvedProxyPolicy,
    telemetry: SessionTelemetryWriter,
  ) {
    this.serverName = serverName;
    this.policy = policy;
    this.telemetry = telemetry;
  }

  /**
   * Inspects a client -> upstream payload.
   * Returns:
   * - `forward`: messages to send upstream (null if all blocked)
   * - `immediateResponses`: local JSON-RPC error responses to send straight back to client (e.g. blocked tool calls)
   */
  handleClientPayload(
    payload: JsonRpcPayload,
    rawLine: string,
    byteLength: number,
  ): {
    forwardWire: string | null;
    forwardPayload: JsonRpcPayload | null;
    immediateResponses: JsonRpcMessage[];
  } {
    const isBatch = Array.isArray(payload);
    const messages = isBatch ? payload : [payload];
    const allowedMessages: JsonRpcMessage[] = [];
    const immediateResponses: JsonRpcMessage[] = [];
    let mutated = false;

    for (const msg of messages) {
      if (isJsonRpcRequest(msg)) {
        const method = msg.method;
        const toolName =
          method === 'tools/call' && isRecord(msg.params) && typeof msg.params.name === 'string'
            ? msg.params.name
            : undefined;

        if (
          method === 'initialize' &&
          isRecord(msg.params) &&
          typeof msg.params.protocolVersion === 'string'
        ) {
          this.protocolVersion = msg.params.protocolVersion;
        }

        // Enforce allow/deny policy on direct tools/call invocations
        if (toolName && (this.policy.allow.length > 0 || this.policy.deny.length > 0)) {
          const decision = isToolAllowed(toolName, this.policy.allow, this.policy.deny);
          if (!decision.allowed) {
            mutated = true;
            const errMsg = `Tool '${toolName}' is blocked by mcp-xray policy (${decision.reason ?? 'denied'})`;
            immediateResponses.push(createJsonRpcError(msg.id, -32601, errMsg));
            this.telemetry.write({
              server: this.serverName,
              event: 'rpc_error',
              method: 'tools/call',
              protocolVersion: this.protocolVersion,
              tool: toolName,
              error: errMsg,
              model: this.policy.model,
            });
            continue;
          }
        }

        const reqTokens = countJsonTokens(msg.params ?? {}, this.policy.model);
        const reqBytes = isBatch ? Buffer.byteLength(JSON.stringify(msg), 'utf8') : byteLength;

        this.pending.set(idKey(msg.id), {
          id: msg.id,
          method,
          toolName,
          startedAt: performance.now(),
          requestTokens: reqTokens,
          requestBytes: reqBytes,
        });
        allowedMessages.push(msg);
      } else if (isJsonRpcNotification(msg) || isJsonRpcResponse(msg)) {
        allowedMessages.push(msg);
      }
    }

    if (allowedMessages.length === 0) {
      return { forwardWire: null, forwardPayload: null, immediateResponses };
    }

    if (!mutated) {
      return {
        forwardWire: `${rawLine}\n`,
        forwardPayload: payload,
        immediateResponses,
      };
    }

    const nextPayload: JsonRpcPayload = isBatch ? allowedMessages : allowedMessages[0]!;
    return {
      forwardWire: serializeJsonRpc(nextPayload),
      forwardPayload: nextPayload,
      immediateResponses,
    };
  }

  /**
   * Inspects an upstream -> client payload, applying schema pruning on `tools/list` &
   * `server/discover`, response truncation on `tools/call`, and emitting JSONL telemetry.
   */
  handleUpstreamPayload(payload: JsonRpcPayload, rawLine: string, byteLength: number): string {
    const isBatch = Array.isArray(payload);
    const messages = isBatch ? payload : [payload];
    const processed: JsonRpcMessage[] = [];
    let mutated = false;

    for (const msg of messages) {
      const outcome = this.processUpstreamMessage(msg, isBatch ? undefined : byteLength);
      processed.push(outcome.message);
      if (outcome.mutated) {
        mutated = true;
      }
    }

    if (!mutated) {
      return `${rawLine}\n`;
    }

    const nextPayload: JsonRpcPayload = isBatch ? processed : processed[0]!;
    return serializeJsonRpc(nextPayload);
  }

  private processUpstreamMessage(
    msg: JsonRpcMessage,
    knownByteLength?: number,
  ): { message: JsonRpcMessage; mutated: boolean } {
    if (!isJsonRpcResponse(msg) || msg.id === null) {
      return { message: msg, mutated: false };
    }

    const key = idKey(msg.id);
    const req = this.pending.get(key);
    if (!req) {
      return { message: msg, mutated: false };
    }
    this.pending.delete(key);

    const latencyMs = Math.round((performance.now() - req.startedAt) * 10) / 10;

    if (isJsonRpcErrorResponse(msg)) {
      this.telemetry.write({
        server: this.serverName,
        event: 'rpc_error',
        method: req.method,
        protocolVersion: this.protocolVersion,
        tool: req.toolName,
        latencyMs,
        error: `${msg.error.code}: ${msg.error.message}`,
        model: this.policy.model,
      });
      return { message: msg, mutated: false };
    }

    if (!isJsonRpcSuccessResponse(msg)) {
      return { message: msg, mutated: false };
    }

    // Track negotiated MCP protocol version
    if (req.method === 'initialize' && isRecord(msg.result)) {
      if (typeof msg.result.protocolVersion === 'string') {
        this.protocolVersion = msg.result.protocolVersion;
      }
      this.telemetry.write({
        server: this.serverName,
        event: 'initialize',
        method: 'initialize',
        protocolVersion: this.protocolVersion,
        latencyMs,
        model: this.policy.model,
      });
      return { message: msg, mutated: false };
    }

    // Intercept `tools/list` responses
    if (req.method === 'tools/list' && isMcpToolsListResult(msg.result)) {
      return this.handleToolListLikeResponse(
        msg,
        msg.result,
        msg.result.tools,
        'tools_list',
        'tools/list',
        latencyMs,
        knownByteLength,
      );
    }

    // Intercept 2026-07-28 `server/discover` responses
    if (req.method === 'server/discover' && isMcpServerDiscoverResult(msg.result)) {
      if (typeof msg.result.protocolVersion === 'string') {
        this.protocolVersion = msg.result.protocolVersion;
      }
      if (Array.isArray(msg.result.tools)) {
        return this.handleToolListLikeResponse(
          msg,
          msg.result,
          msg.result.tools,
          'server_discover',
          'server/discover',
          latencyMs,
          knownByteLength,
        );
      }
      this.telemetry.write({
        server: this.serverName,
        event: 'server_discover',
        method: 'server/discover',
        protocolVersion: this.protocolVersion,
        latencyMs,
        model: this.policy.model,
      });
      return { message: msg, mutated: false };
    }

    // Intercept `tools/call` responses
    if (req.method === 'tools/call' && isMcpToolCallResult(msg.result)) {
      this.toolCalls += 1;
      const bytesBefore = knownByteLength ?? Buffer.byteLength(JSON.stringify(msg), 'utf8');

      if (this.policy.maxResponseTokens !== undefined) {
        const truncated = truncateToolCallResult(msg.result, {
          maxResponseTokens: this.policy.maxResponseTokens,
          model: this.policy.model,
        });

        const nextMsg: JsonRpcMessage = truncated.truncated
          ? { ...msg, result: truncated.result }
          : msg;
        const bytesAfter = truncated.truncated
          ? Buffer.byteLength(JSON.stringify(nextMsg), 'utf8')
          : bytesBefore;

        this.totalTokensBefore += req.requestTokens + truncated.tokensBefore;
        this.totalTokensAfter += req.requestTokens + truncated.tokensAfter;
        this.totalTokensSaved += truncated.tokensSaved;

        this.telemetry.write({
          server: this.serverName,
          event: 'tools_call',
          method: 'tools/call',
          protocolVersion: this.protocolVersion,
          tool: req.toolName,
          requestTokens: req.requestTokens,
          tokensBefore: truncated.tokensBefore,
          tokensAfter: truncated.tokensAfter,
          tokensSaved: truncated.tokensSaved,
          bytesBefore,
          bytesAfter,
          bytesSaved: Math.max(0, bytesBefore - bytesAfter),
          latencyMs,
          truncated: truncated.truncated,
          model: this.policy.model,
        });

        return { message: nextMsg, mutated: truncated.truncated };
      }

      const respTokens = countJsonTokens(msg.result, this.policy.model);
      this.totalTokensBefore += req.requestTokens + respTokens;
      this.totalTokensAfter += req.requestTokens + respTokens;

      this.telemetry.write({
        server: this.serverName,
        event: 'tools_call',
        method: 'tools/call',
        protocolVersion: this.protocolVersion,
        tool: req.toolName,
        requestTokens: req.requestTokens,
        tokensBefore: respTokens,
        tokensAfter: respTokens,
        tokensSaved: 0,
        bytesBefore,
        bytesAfter: bytesBefore,
        bytesSaved: 0,
        latencyMs,
        truncated: false,
        model: this.policy.model,
      });

      return { message: msg, mutated: false };
    }

    return { message: msg, mutated: false };
  }

  private handleToolListLikeResponse(
    msg: JsonRpcMessage & { result: unknown },
    resultObj: Record<string, unknown>,
    tools: McpTool[],
    event: 'tools_list' | 'server_discover',
    method: string,
    latencyMs: number,
    knownByteLength?: number,
  ): { message: JsonRpcMessage; mutated: boolean } {
    const bytesBefore = knownByteLength ?? Buffer.byteLength(JSON.stringify(msg), 'utf8');
    const shouldMutate =
      this.policy.pruneSchemas ||
      this.policy.allow.length > 0 ||
      this.policy.deny.length > 0;

    if (shouldMutate) {
      const pruned = pruneTools(tools, {
        allow: this.policy.allow,
        deny: this.policy.deny,
        pruneSchemas: this.policy.pruneSchemas,
        maxDescChars: this.policy.maxDescChars,
        stripOptionalDescriptions: this.policy.stripOptionalDescriptions,
        model: this.policy.model,
      });

      const nextMsg: JsonRpcMessage = pruned.modified
        ? {
            ...msg,
            result: {
              ...resultObj,
              tools: pruned.tools,
            },
          }
        : msg;

      const bytesAfter = pruned.modified
        ? Buffer.byteLength(JSON.stringify(nextMsg), 'utf8')
        : bytesBefore;

      this.totalTokensBefore += pruned.tokensBefore;
      this.totalTokensAfter += pruned.tokensAfter;
      this.totalTokensSaved += pruned.tokensSaved;

      this.telemetry.write({
        server: this.serverName,
        event,
        method,
        protocolVersion: this.protocolVersion,
        tokensBefore: pruned.tokensBefore,
        tokensAfter: pruned.tokensAfter,
        tokensSaved: pruned.tokensSaved,
        bytesBefore,
        bytesAfter,
        bytesSaved: Math.max(0, bytesBefore - bytesAfter),
        toolCountBefore: pruned.toolCountBefore,
        toolCountAfter: pruned.toolCountAfter,
        latencyMs,
        pruned: pruned.modified,
        model: this.policy.model,
        tools: pruned.perTool.map((t) => ({
          name: t.name,
          tokensBefore: t.tokensBefore,
          tokensAfter: t.tokensAfter,
          kept: t.kept,
        })),
      });

      return { message: nextMsg, mutated: pruned.modified };
    }

    // Pass-through inspection mode: measure exact schema bill without modifying payload
    const tokensBefore = countJsonTokens(tools, this.policy.model);
    this.totalTokensBefore += tokensBefore;
    this.totalTokensAfter += tokensBefore;

    const toolEntries: TelemetryToolEntry[] = tools.map((tool) => {
      const t = countToolTokens(tool, this.policy.model);
      return { name: tool.name, tokensBefore: t, tokensAfter: t, kept: true };
    });

    this.telemetry.write({
      server: this.serverName,
      event,
      method,
      protocolVersion: this.protocolVersion,
      tokensBefore,
      tokensAfter: tokensBefore,
      tokensSaved: 0,
      bytesBefore,
      bytesAfter: bytesBefore,
      bytesSaved: 0,
      toolCountBefore: tools.length,
      toolCountAfter: tools.length,
      latencyMs,
      pruned: false,
      model: this.policy.model,
      tools: toolEntries,
    });

    return { message: msg, mutated: false };
  }
}

/**
 * Starts the transparent MCP proxy (stdio -> stdio upstream, or stdio -> Streamable HTTP upstream).
 * All diagnostics are strictly emitted to stderr (`diagnosticOutput`), never to stdout.
 */
export async function runProxy(options: ProxyOptions): Promise<ProxyRunSummary> {
  const cwd = options.cwd ?? process.cwd();
  const { config } = loadConfig(options.configPath, cwd);

  const serverName =
    options.serverName ??
    (options.url
      ? new URL(options.url).hostname
      : options.command
        ? inferServerName(options.command, options.args ?? [])
        : 'mcp-server');

  const policy = resolveServerPolicy(config, serverName, {
    allow: options.allow,
    deny: options.deny,
    pruneSchemas: options.pruneSchemas,
    maxDescChars: options.maxDescChars,
    stripOptionalDescriptions: options.stripOptionalDescriptions,
    maxResponseTokens: options.maxResponseTokens,
    model: options.model,
  });

  const sessionDir = options.sessionDir ?? getDefaultSessionDir();
  const telemetry = new SessionTelemetryWriter(sessionDir, serverName);
  const interceptor = new McpMessageInterceptor(serverName, policy, telemetry);

  const clientInput = options.clientInput ?? process.stdin;
  const clientOutput = options.clientOutput ?? process.stdout;
  const diag = options.diagnosticOutput ?? process.stderr;
  const styler = createStyler(shouldUseColor(diag as { isTTY?: boolean }));

  const logDiag = (line: string) => {
    if (!options.quiet) {
      diag.write(`${line}\n`);
    }
  };

  telemetry.write({
    server: serverName,
    event: 'session_start',
    model: policy.model,
    pruned: policy.pruneSchemas || policy.allow.length > 0 || policy.deny.length > 0,
  });

  const activeFeatures: string[] = [`model=${policy.model}`];
  if (policy.pruneSchemas) activeFeatures.push(`prune-schemas(max=${policy.maxDescChars})`);
  if (policy.stripOptionalDescriptions) activeFeatures.push('strip-opt-desc');
  if (policy.allow.length > 0) activeFeatures.push(`allow=${policy.allow.join(',')}`);
  if (policy.deny.length > 0) activeFeatures.push(`deny=${policy.deny.join(',')}`);
  if (policy.maxResponseTokens) {
    activeFeatures.push(`max-resp=${formatNumber(policy.maxResponseTokens)}`);
  }

  logDiag(
    `${styler.blue('mcp-xray')} ${styler.bold(serverName)} ${styler.gray('│')} ${styler.dim(activeFeatures.join(' · '))}`,
  );

  if (options.url) {
    return runHttpBridgeProxy({
      url: options.url,
      headers: options.headers,
      serverName,
      interceptor,
      telemetry,
      clientInput,
      clientOutput,
      logDiag,
    });
  }

  if (!options.command) {
    throw new Error('Proxy requires either an upstream command (`-- <cmd> [args...]`) or `--url <http-url>`');
  }

  return runStdioProxy({
    command: options.command,
    args: options.args ?? [],
    cwd,
    env: options.env,
    serverName,
    interceptor,
    telemetry,
    clientInput,
    clientOutput,
    diagnosticOutput: diag,
    registerSignalHandlers: options.registerSignalHandlers ?? true,
  });
}

async function runStdioProxy(params: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  serverName: string;
  interceptor: McpMessageInterceptor;
  telemetry: SessionTelemetryWriter;
  clientInput: Readable;
  clientOutput: Writable;
  diagnosticOutput: Writable;
  registerSignalHandlers: boolean;
}): Promise<ProxyRunSummary> {
  const {
    command,
    args,
    cwd,
    env,
    serverName,
    interceptor,
    telemetry,
    clientInput,
    clientOutput,
    diagnosticOutput,
    registerSignalHandlers,
  } = params;

  const child = spawnMcpProcess(command, args, {
    cwd,
    env,
    stderr: 'pipe',
  });

  if (!child.stdin || !child.stdout) {
    throw new Error(`Failed to attach stdio pipes to upstream server '${command}'`);
  }

  // Forward upstream stderr strictly to stderr (never stdout!)
  child.stderr?.on('data', (chunk: Buffer) => {
    diagnosticOutput.write(chunk);
  });

  const clientFramer = new JsonRpcLineFramer();
  const upstreamFramer = new JsonRpcLineFramer();

  const processClientFrames = (frames: ReturnType<JsonRpcLineFramer['push']>) => {
    for (const frame of frames) {
      if (!frame.ok) {
        // Forward non-JSON or malformed lines transparently so we don't break exotic servers
        child.stdin?.write(`${frame.rawLine}\n`);
        continue;
      }

      const result = interceptor.handleClientPayload(frame.payload, frame.rawLine, frame.byteLength);
      for (const localResp of result.immediateResponses) {
        clientOutput.write(serializeJsonRpc(localResp));
      }
      if (result.forwardWire !== null) {
        child.stdin?.write(result.forwardWire);
      }
    }
  };

  const processUpstreamFrames = (frames: ReturnType<JsonRpcLineFramer['push']>) => {
    for (const frame of frames) {
      if (!frame.ok) {
        clientOutput.write(`${frame.rawLine}\n`);
        continue;
      }
      const outWire = interceptor.handleUpstreamPayload(
        frame.payload,
        frame.rawLine,
        frame.byteLength,
      );
      clientOutput.write(outWire);
    }
  };

  const onClientData = (chunk: Buffer | string) => {
    processClientFrames(clientFramer.push(chunk));
  };

  const onClientEnd = () => {
    processClientFrames(clientFramer.flush());
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
  };

  clientInput.on('data', onClientData);
  clientInput.on('end', onClientEnd);

  child.stdout.on('data', (chunk: Buffer) => {
    processUpstreamFrames(upstreamFramer.push(chunk));
  });

  child.stdout.on('end', () => {
    processUpstreamFrames(upstreamFramer.flush());
  });

  child.stdin.on('error', () => {
    // Ignore EPIPE when upstream exits first
  });

  let signalCleanup = () => {};
  if (registerSignalHandlers) {
    const forwardSignal = (sig: NodeJS.Signals) => {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };
    const onSigInt = () => forwardSignal('SIGINT');
    const onSigTerm = () => forwardSignal('SIGTERM');
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
    signalCleanup = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    };
  }

  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', (err) => {
      reject(new Error(`Upstream MCP server error (${command}): ${err.message}`));
    });
    child.once('close', (code) => {
      resolve(code ?? 0);
    });
  }).finally(async () => {
    signalCleanup();
    clientInput.off('data', onClientData);
    clientInput.off('end', onClientEnd);
    telemetry.write({
      server: serverName,
      event: 'session_end',
      tokensBefore: interceptor.totalTokensBefore,
      tokensAfter: interceptor.totalTokensAfter,
      tokensSaved: interceptor.totalTokensSaved,
      model: interceptor.policy.model,
    });
    await telemetry.close();
  });

  return {
    sessionId: telemetry.sessionId,
    telemetryPath: telemetry.filePath,
    serverName,
    exitCode,
    totalTokensBefore: interceptor.totalTokensBefore,
    totalTokensAfter: interceptor.totalTokensAfter,
    totalTokensSaved: interceptor.totalTokensSaved,
    toolCalls: interceptor.toolCalls,
  };
}

async function runHttpBridgeProxy(params: {
  url: string;
  headers?: Record<string, string>;
  serverName: string;
  interceptor: McpMessageInterceptor;
  telemetry: SessionTelemetryWriter;
  clientInput: Readable;
  clientOutput: Writable;
  logDiag: (line: string) => void;
}): Promise<ProxyRunSummary> {
  const { url, headers, serverName, interceptor, telemetry, clientInput, clientOutput, logDiag } =
    params;

  const httpClient = new McpHttpClient({ url, headers });
  const clientFramer = new JsonRpcLineFramer();
  const inFlight = new Set<Promise<void>>();

  const dispatchFrame = (frame: ReturnType<JsonRpcLineFramer['push']>[number]) => {
    if (!frame.ok) return;

    const result = interceptor.handleClientPayload(frame.payload, frame.rawLine, frame.byteLength);
    for (const localResp of result.immediateResponses) {
      clientOutput.write(serializeJsonRpc(localResp));
    }
    if (!result.forwardPayload) return;

    const messages = Array.isArray(result.forwardPayload)
      ? result.forwardPayload
      : [result.forwardPayload];

    for (const msg of messages) {
      const task = (async () => {
        try {
          const responses = await httpClient.sendMessage(msg);
          for (const resp of responses) {
            const raw = JSON.stringify(resp);
            const wire = interceptor.handleUpstreamPayload(
              resp,
              raw,
              Buffer.byteLength(raw, 'utf8'),
            );
            clientOutput.write(wire);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logDiag(`mcp-xray http bridge error: ${message}`);
          if (isJsonRpcRequest(msg)) {
            clientOutput.write(serializeJsonRpc(createJsonRpcError(msg.id, -32000, message)));
          }
        }
      })();
      inFlight.add(task);
      task.finally(() => inFlight.delete(task));
    }
  };

  await new Promise<void>((resolve) => {
    const onData = (chunk: Buffer | string) => {
      for (const frame of clientFramer.push(chunk)) {
        dispatchFrame(frame);
      }
    };
    const onEnd = () => {
      for (const frame of clientFramer.flush()) {
        dispatchFrame(frame);
      }
      clientInput.off('data', onData);
      resolve();
    };
    clientInput.on('data', onData);
    clientInput.once('end', onEnd);
  });

  await Promise.allSettled(Array.from(inFlight));
  await httpClient.close();

  telemetry.write({
    server: serverName,
    event: 'session_end',
    tokensBefore: interceptor.totalTokensBefore,
    tokensAfter: interceptor.totalTokensAfter,
    tokensSaved: interceptor.totalTokensSaved,
    model: interceptor.policy.model,
  });
  await telemetry.close();

  return {
    sessionId: telemetry.sessionId,
    telemetryPath: telemetry.filePath,
    serverName,
    exitCode: 0,
    totalTokensBefore: interceptor.totalTokensBefore,
    totalTokensAfter: interceptor.totalTokensAfter,
    totalTokensSaved: interceptor.totalTokensSaved,
    toolCalls: interceptor.toolCalls,
  };
}
