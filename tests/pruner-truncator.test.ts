import { describe, expect, it } from 'vitest';
import type { McpTool, McpToolCallResult } from '../src/protocol/mcp.js';
import {
  compactDescription,
  isToolAllowed,
  matchGlob,
  pruneJsonSchema,
  pruneTools,
} from '../src/pruner.js';
import { countJsonTokens, countTokens, parseTokenizerModel } from '../src/tokenizer.js';
import { formatTruncationNotice, truncateToolCallResult } from '../src/truncator.js';

describe('tokenizer', () => {
  it('counts tokens deterministically across o200k, cl100k, and claude models', () => {
    const sample = JSON.stringify({
      name: 'search_code',
      description: 'Search source files across repositories.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    });

    const o200k = countTokens(sample, 'o200k');
    const cl100k = countTokens(sample, 'cl100k');
    const claude = countTokens(sample, 'claude');

    expect(o200k).toBeGreaterThan(10);
    expect(cl100k).toBeGreaterThan(10);
    expect(claude).toBeGreaterThanOrEqual(cl100k);
    expect(countTokens(sample, 'o200k')).toBe(o200k);
    expect(countTokens('', 'o200k')).toBe(0);
    expect(parseTokenizerModel('CLAUDE')).toBe('claude');
    expect(() => parseTokenizerModel('unknown')).toThrow(/Invalid tokenizer model/);
  });
});

describe('pruner', () => {
  it('matches globs and prioritizes deny over allow', () => {
    expect(matchGlob('delete_repo', 'delete_*')).toBe(true);
    expect(matchGlob('get_repo', 'delete_*')).toBe(false);
    expect(matchGlob('v1_get', 'v?_get')).toBe(true);

    expect(isToolAllowed('read_file', ['read_*'], ['read_secret']).allowed).toBe(true);
    expect(isToolAllowed('read_secret', ['read_*'], ['read_secret'])).toEqual({
      allowed: false,
      reason: 'denied',
    });
    expect(isToolAllowed('write_file', ['read_*'], [])).toEqual({
      allowed: false,
      reason: 'not_allowed',
    });
  });

  it('compacts boilerplate lead-ins, code blocks, examples, and clamps cleanly', () => {
    const raw =
      'This tool allows you to   query deployment metrics across clusters.\n\n```json\n{"cluster":"prod"}\n```\nFor example: query="cpu > 80".';
    const compacted = compactDescription(raw, 160);
    expect(compacted.startsWith('Query deployment metrics across clusters')).toBe(true);
    expect(compacted).not.toContain('This tool allows you to');
    expect(compacted).not.toContain('```');
    expect(compacted).not.toContain('For example:');

    const longDesc =
      'Use this tool to synchronize all workspace files with the remote artifact registry while verifying SHA-256 checksums, resolving symlinks, preserving executable file permissions, and logging incremental diffs across every active build target.';
    const clamped = compactDescription(longDesc, 100);
    expect(clamped.length).toBeLessThanOrEqual(100);
    expect(clamped.startsWith('Synchronize all workspace files')).toBe(true);
  });

  it('prunes bloated JSON Schema while strictly preserving validity and required semantics', () => {
    const schema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'https://example.com/tool.json',
      title: 'Input',
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          title: 'Query',
          description: 'Use this tool to pass the required search query.',
          minLength: 1,
        },
        limit: {
          type: 'integer',
          description: 'Maximum rows to return.',
          default: 25,
          minimum: 1,
          maximum: 100,
        },
        offset: {
          type: 'integer',
          description: 'Pagination offset.',
          default: 0,
        },
        mode: {
          type: 'string',
          enum: ['fast', 'deep'],
          description: '',
        },
        extra: {
          type: 'object',
          additionalProperties: { type: 'string', description: '   ' },
        },
      },
    };

    const pruned = pruneJsonSchema(schema, {
      maxDescChars: 120,
      stripOptionalDescriptions: true,
    });

    expect(pruned.$schema).toBeUndefined();
    expect(pruned.$id).toBeUndefined();
    expect(pruned.title).toBeUndefined();
    expect(pruned.additionalProperties).toBeUndefined();
    expect(pruned.required).toEqual(['query']);

    const props = pruned.properties as Record<string, Record<string, unknown>>;
    // Required parameter `query` keeps its compacted description & constraints
    expect(props.query?.description).toBe('Pass the required search query.');
    expect(props.query?.minLength).toBe(1);
    expect(props.query?.title).toBeUndefined();

    // Optional self-explanatory primitives drop description but keep type/default/bounds
    expect(props.limit?.description).toBeUndefined();
    expect(props.limit?.type).toBe('integer');
    expect(props.limit?.default).toBe(25);
    expect(props.limit?.maximum).toBe(100);
    expect(props.offset?.description).toBeUndefined();

    // Empty description stripped, enum preserved
    expect(props.mode?.description).toBeUndefined();
    expect(props.mode?.enum).toEqual(['fast', 'deep']);

    // Schema-valued additionalProperties is preserved (not stripped like redundant boolean false)
    expect(props.extra?.additionalProperties).toEqual({ type: 'string' });
  });

  it('reports exact before/after token savings across tools with allow/deny and pruning', () => {
    const tools: McpTool[] = [
      {
        name: 'search_docs',
        title: 'Search Docs',
        description:
          'This tool allows you to search internal engineering documentation across all indexed spaces. Example: {"query":"rate limits"}',
        inputSchema: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          additionalProperties: false,
          required: ['query'],
          properties: {
            query: { type: 'string', description: 'Search terms to locate relevant docs.' },
            limit: { type: 'integer', description: 'Max number of documents to return.', default: 10 },
          },
        },
      },
      {
        name: 'delete_space',
        description: 'This tool allows you to delete a space permanently.',
        inputSchema: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: { id: { type: 'string', description: 'Space ID.' } },
        },
      },
    ];

    const res = pruneTools(tools, {
      deny: ['delete_*'],
      pruneSchemas: true,
      stripOptionalDescriptions: true,
      model: 'o200k',
    });

    expect(res.toolCountBefore).toBe(2);
    expect(res.toolCountAfter).toBe(1);
    expect(res.droppedTools).toEqual(['delete_space']);
    expect(res.tokensAfter).toBeLessThan(res.tokensBefore);
    expect(res.tokensSaved).toBe(res.tokensBefore - res.tokensAfter);
    expect(res.percentSaved).toBeGreaterThan(40);
    expect(res.perTool).toHaveLength(2);
  });
});

describe('truncator', () => {
  it('passes through responses already within token budget untouched', () => {
    const small: McpToolCallResult = {
      content: [{ type: 'text', text: 'All checks passed.' }],
    };
    const res = truncateToolCallResult(small, { maxResponseTokens: 500, model: 'o200k' });
    expect(res.truncated).toBe(false);
    expect(res.result).toBe(small);
    expect(res.tokensSaved).toBe(0);
  });

  it('truncates oversized JSON array responses cleanly within budget with exact notice format', () => {
    const bigPayload = {
      status: 'ok',
      items: Array.from({ length: 300 }, (_, i) => ({
        id: i + 1,
        title: `Issue ticket #${i + 1} describing verbose diagnostics and stack frames`,
        body: 'Repeated verbose content to trigger deterministic token truncation.',
      })),
    };
    const result: McpToolCallResult = {
      content: [{ type: 'text', text: JSON.stringify(bigPayload, null, 2) }],
    };

    const maxBudget = 350;
    const res = truncateToolCallResult(result, { maxResponseTokens: maxBudget, model: 'o200k' });
    expect(res.truncated).toBe(true);
    expect(res.tokensBefore).toBeGreaterThan(3000);
    expect(res.tokensAfter).toBeLessThanOrEqual(maxBudget);
    expect(countJsonTokens(res.result, 'o200k')).toBeLessThanOrEqual(maxBudget);

    const text = String(res.result.content[0]?.text ?? '');
    expect(text).toContain('more items omitted');
    expect(text).toMatch(/\[mcp-xray: truncated [\d,]+ -> [\d,]+ tokens\]/);
  });

  it('truncates plain text responses and formats notice with thousands separators', () => {
    expect(formatTruncationNotice(14200, 2000)).toBe(
      '[mcp-xray: truncated 14,200 -> 2,000 tokens]',
    );

    const longText = Array.from(
      { length: 400 },
      (_, i) => `Line ${i + 1}: Detailed log entry emitted from worker process during build.`,
    ).join('\n');

    const res = truncateToolCallResult(
      { content: [{ type: 'text', text: longText }] },
      { maxResponseTokens: 250, model: 'o200k' },
    );

    expect(res.truncated).toBe(true);
    expect(res.tokensAfter).toBeLessThanOrEqual(250);
    const out = String(res.result.content[0]?.text ?? '');
    expect(out).toMatch(/\[mcp-xray: truncated [\d,]+ -> [\d,]+ tokens\]/);
  });
});
