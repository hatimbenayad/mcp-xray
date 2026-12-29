import { StringDecoder } from 'node:string_decoder';

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

export type JsonRpcPayload = JsonRpcMessage | JsonRpcMessage[];

export type FramedMessageResult =
  | {
      ok: true;
      payload: JsonRpcPayload;
      rawLine: string;
      byteLength: number;
    }
  | {
      ok: false;
      rawLine: string;
      byteLength: number;
      error: Error;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  return (
    isRecord(value) &&
    value.jsonrpc === '2.0' &&
    typeof value.method === 'string' &&
    'id' in value &&
    isJsonRpcId(value.id)
  );
}

export function isJsonRpcNotification(value: unknown): value is JsonRpcNotification {
  return (
    isRecord(value) &&
    value.jsonrpc === '2.0' &&
    typeof value.method === 'string' &&
    !('id' in value)
  );
}

export function isJsonRpcErrorResponse(value: unknown): value is JsonRpcErrorResponse {
  return (
    isRecord(value) &&
    value.jsonrpc === '2.0' &&
    'id' in value &&
    (value.id === null || isJsonRpcId(value.id)) &&
    isRecord(value.error) &&
    typeof value.error.code === 'number' &&
    typeof value.error.message === 'string'
  );
}

export function isJsonRpcSuccessResponse(value: unknown): value is JsonRpcSuccessResponse {
  return (
    isRecord(value) &&
    value.jsonrpc === '2.0' &&
    'id' in value &&
    (value.id === null || isJsonRpcId(value.id)) &&
    'result' in value &&
    !('error' in value)
  );
}

export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  return isJsonRpcSuccessResponse(value) || isJsonRpcErrorResponse(value);
}

export function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
  return isJsonRpcRequest(value) || isJsonRpcNotification(value) || isJsonRpcResponse(value);
}

export function isJsonRpcPayload(value: unknown): value is JsonRpcPayload {
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((item) => isJsonRpcMessage(item));
  }
  return isJsonRpcMessage(value);
}

export function createJsonRpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  const error: JsonRpcErrorObject = data === undefined ? { code, message } : { code, message, data };
  return {
    jsonrpc: '2.0',
    id,
    error,
  };
}

export function serializeJsonRpc(payload: JsonRpcPayload): string {
  return `${JSON.stringify(payload)}\n`;
}

/**
 * Incremental newline-delimited UTF-8 JSON-RPC 2.0 framer.
 * Safely handles split multi-byte UTF-8 chunks, CRLF/LF endings,
 * and oversized single-line frames without mutating untouched frames.
 */
export class JsonRpcLineFramer {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private readonly maxLineBytes: number;

  constructor(options?: { maxLineBytes?: number }) {
    // 64 MiB defensive upper bound against pathological non-delimited streams
    this.maxLineBytes = options?.maxLineBytes ?? 64 * 1024 * 1024;
  }

  push(chunk: Buffer | string): FramedMessageResult[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.buffer += text;

    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxLineBytes && !this.buffer.includes('\n')) {
      const oversized = this.buffer;
      this.buffer = '';
      return [
        {
          ok: false,
          rawLine: oversized,
          byteLength: Buffer.byteLength(oversized, 'utf8'),
          error: new Error(`JSON-RPC frame exceeded maximum size (${this.maxLineBytes} bytes)`),
        },
      ];
    }

    return this.drainLines(false);
  }

  flush(): FramedMessageResult[] {
    const tail = this.decoder.end();
    if (tail) {
      this.buffer += tail;
    }
    return this.drainLines(true);
  }

  private drainLines(includeRemaining: boolean): FramedMessageResult[] {
    const results: FramedMessageResult[] = [];
    let newlineIndex = this.buffer.indexOf('\n');

    while (newlineIndex !== -1) {
      let line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (line.trim().length > 0) {
        results.push(this.parseLine(line));
      }
      newlineIndex = this.buffer.indexOf('\n');
    }

    if (includeRemaining) {
      const remaining = this.buffer.replace(/\r$/, '');
      this.buffer = '';
      if (remaining.trim().length > 0) {
        results.push(this.parseLine(remaining));
      }
    }

    return results;
  }

  private parseLine(rawLine: string): FramedMessageResult {
    const byteLength = Buffer.byteLength(rawLine, 'utf8');
    try {
      const parsed: unknown = JSON.parse(rawLine);
      if (!isJsonRpcPayload(parsed)) {
        return {
          ok: false,
          rawLine,
          byteLength,
          error: new Error('Parsed JSON is not a valid JSON-RPC 2.0 message'),
        };
      }
      return {
        ok: true,
        payload: parsed,
        rawLine,
        byteLength,
      };
    } catch (err) {
      return {
        ok: false,
        rawLine,
        byteLength,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  }
}
