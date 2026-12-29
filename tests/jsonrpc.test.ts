import { describe, expect, it } from 'vitest';
import {
  JsonRpcLineFramer,
  createJsonRpcError,
  isJsonRpcErrorResponse,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcSuccessResponse,
  serializeJsonRpc,
} from '../src/protocol/jsonrpc.js';

describe('JsonRpcLineFramer', () => {
  it('handles split chunks, CRLF/LF endings, and multi-byte UTF-8 boundaries safely', () => {
    const framer = new JsonRpcLineFramer();
    const message = {
      jsonrpc: '2.0' as const,
      id: 1,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'café 🚀 日本語' } },
    };

    const rawBytes = Buffer.from(`${JSON.stringify(message)}\r\n`, 'utf8');
    // Slice right through the middle of multi-byte UTF-8 characters
    const splitPoint = rawBytes.indexOf(Buffer.from('🚀', 'utf8')) + 2;
    const part1 = rawBytes.subarray(0, splitPoint);
    const part2 = rawBytes.subarray(splitPoint);

    expect(framer.push(part1)).toEqual([]);
    const frames = framer.push(part2);
    expect(frames).toHaveLength(1);
    const frame = frames[0]!;
    expect(frame.ok).toBe(true);
    if (frame.ok) {
      expect(isJsonRpcRequest(frame.payload)).toBe(true);
      expect(frame.payload).toEqual(message);
    }
  });

  it('parses multiple messages in one chunk and flushes unterminated trailing line', () => {
    const framer = new JsonRpcLineFramer();
    const m1 = { jsonrpc: '2.0' as const, method: 'notifications/initialized' };
    const m2 = { jsonrpc: '2.0' as const, id: 'abc', result: { tools: [] } };

    const combined = `${JSON.stringify(m1)}\n\n${JSON.stringify(m2)}`;
    const firstBatch = framer.push(combined);
    expect(firstBatch).toHaveLength(1);
    expect(firstBatch[0]?.ok).toBe(true);
    if (firstBatch[0]?.ok) {
      expect(isJsonRpcNotification(firstBatch[0].payload)).toBe(true);
    }

    const flushed = framer.flush();
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.ok).toBe(true);
    if (flushed[0]?.ok) {
      expect(isJsonRpcSuccessResponse(flushed[0].payload)).toBe(true);
    }
  });

  it('flags invalid JSON or non-JSON-RPC lines without throwing', () => {
    const framer = new JsonRpcLineFramer();
    const frames = framer.push('not-json\n{"foo":"bar"}\n');
    expect(frames).toHaveLength(2);
    expect(frames[0]?.ok).toBe(false);
    expect(frames[1]?.ok).toBe(false);
  });

  it('creates and serializes single-line JSON-RPC error responses', () => {
    const err = createJsonRpcError(42, -32601, 'Blocked\nby policy');
    expect(isJsonRpcErrorResponse(err)).toBe(true);
    const wire = serializeJsonRpc(err);
    expect(wire.endsWith('\n')).toBe(true);
    expect(wire.slice(0, -1).includes('\n')).toBe(false);
  });
});
