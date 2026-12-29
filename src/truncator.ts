import type { McpContentBlock, McpToolCallResult } from './protocol/mcp.js';
import {
  DEFAULT_TOKENIZER_MODEL,
  countJsonTokens,
  type TokenizerModel,
} from './tokenizer.js';
import { formatNumber } from './ui.js';

export interface TruncateOptions {
  maxResponseTokens: number;
  model?: TokenizerModel;
}

export interface TruncateResult {
  result: McpToolCallResult;
  truncated: boolean;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
}

export function formatTruncationNotice(tokensBefore: number, tokensAfter: number): string {
  return `[mcp-xray: truncated ${formatNumber(tokensBefore)} -> ${formatNumber(tokensAfter)} tokens]`;
}

/**
 * Measures the token cost of a string as serialized inside a JSON payload
 * (accounting for escaped quotes and newlines when wrapped in MCP content blocks).
 */
function countSerializedStringTokens(text: string, model: TokenizerModel): number {
  if (!text) return 0;
  return countJsonTokens(text, model);
}

/**
 * Binary-searches the longest prefix of `text` whose serialized token count is <= `maxTokens`,
 * preferring clean newline or word boundaries near the cut point.
 */
function sliceTextToTokenBudget(
  text: string,
  maxTokens: number,
  model: TokenizerModel,
): string {
  if (maxTokens <= 0 || !text) return '';
  if (countSerializedStringTokens(text, model) <= maxTokens) return text;

  let low = 0;
  let high = text.length;
  let best = 0;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate = text.slice(0, mid);
    const tokens = countSerializedStringTokens(candidate, model);
    if (tokens <= maxTokens) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  let cut = text.slice(0, best);
  const minKeep = Math.floor(best * 0.85);
  const lastNewline = cut.lastIndexOf('\n');
  if (lastNewline >= minKeep) {
    cut = cut.slice(0, lastNewline);
  } else {
    const lastSpace = cut.lastIndexOf(' ');
    if (lastSpace >= minKeep) {
      cut = cut.slice(0, lastSpace);
    }
  }
  return cut.trimEnd();
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (
    !(trimmed.startsWith('{') && trimmed.endsWith('}')) &&
    !(trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

/**
 * Attempts structure-preserving JSON truncation (shrinking arrays or large string fields)
 * before falling back to line/token prefix truncation.
 */
function shrinkJsonToTokenBudget(
  value: unknown,
  maxTokens: number,
  model: TokenizerModel,
): string | null {
  if (maxTokens <= 24) return null;

  if (Array.isArray(value)) {
    const total = value.length;
    let low = 0;
    let high = total;
    let bestText: string | null = null;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const omitted = total - mid;
      const preview =
        omitted > 0
          ? [...value.slice(0, mid), `... (${formatNumber(omitted)} more items omitted)`]
          : value.slice(0, mid);
      const serialized = JSON.stringify(preview, null, 2);
      if (countSerializedStringTokens(serialized, model) <= maxTokens) {
        bestText = serialized;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return bestText;
  }

  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const entries = Object.entries(record);

    // Find the heaviest array property first (common in API / search MCP tools)
    let heaviestArrayKey: string | null = null;
    let heaviestArrayTokens = 0;
    for (const [k, v] of entries) {
      if (Array.isArray(v) && v.length > 1) {
        const t = countJsonTokens(v, model);
        if (t > heaviestArrayTokens) {
          heaviestArrayTokens = t;
          heaviestArrayKey = k;
        }
      }
    }

    if (heaviestArrayKey !== null) {
      const arr = record[heaviestArrayKey] as unknown[];
      let low = 0;
      let high = arr.length;
      let bestText: string | null = null;

      while (low <= high) {
        const mid = (low + high) >>> 1;
        const omitted = arr.length - mid;
        const shrunkObj: Record<string, unknown> = {
          ...record,
          [heaviestArrayKey]:
            omitted > 0
              ? [...arr.slice(0, mid), `... (${formatNumber(omitted)} more items omitted)`]
              : arr.slice(0, mid),
        };
        const serialized = JSON.stringify(shrunkObj, null, 2);
        if (countSerializedStringTokens(serialized, model) <= maxTokens) {
          bestText = serialized;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }

      if (bestText !== null) {
        return bestText;
      }
    }

    // Otherwise shrink oversized string fields proportionally
    const shrunkStrings: Record<string, unknown> = {};
    const perFieldBudget = Math.max(20, Math.floor(maxTokens / Math.max(1, entries.length)));
    for (const [k, v] of entries) {
      if (typeof v === 'string' && countSerializedStringTokens(v, model) > perFieldBudget) {
        shrunkStrings[k] = `${sliceTextToTokenBudget(v, Math.max(10, perFieldBudget - 4), model)}…`;
      } else {
        shrunkStrings[k] = v;
      }
    }
    const serialized = JSON.stringify(shrunkStrings, null, 2);
    if (countSerializedStringTokens(serialized, model) <= maxTokens) {
      return serialized;
    }
  }

  return null;
}

function truncateTextBlock(text: string, budgetTokens: number, model: TokenizerModel): string {
  if (budgetTokens <= 0) return '';
  if (countSerializedStringTokens(text, model) <= budgetTokens) return text;

  const parsed = tryParseJson(text);
  if (parsed.ok) {
    const shrunkJson = shrinkJsonToTokenBudget(parsed.value, budgetTokens, model);
    if (shrunkJson !== null) {
      return shrunkJson;
    }
  }

  return sliceTextToTokenBudget(text, budgetTokens, model);
}

/**
 * Deterministically truncates an oversized MCP `tools/call` response to stay within
 * `maxResponseTokens` while preserving valid MCP content block structure and appending
 * a standardized `[mcp-xray: truncated X -> Y tokens]` notice.
 */
export function truncateToolCallResult(
  result: McpToolCallResult,
  options: TruncateOptions,
): TruncateResult {
  const model = options.model ?? DEFAULT_TOKENIZER_MODEL;
  const maxTokens = Math.max(1, Math.floor(options.maxResponseTokens));
  const tokensBefore = countJsonTokens(result, model);

  if (tokensBefore <= maxTokens) {
    return {
      result,
      truncated: false,
      tokensBefore,
      tokensAfter: tokensBefore,
      tokensSaved: 0,
    };
  }

  // Reserve space for MCP wrapper JSON overhead + standardized truncation notice
  const sampleNotice = `\n\n${formatTruncationNotice(tokensBefore, maxTokens)}`;
  const noticeTokens = countSerializedStringTokens(sampleNotice, model);
  const wrapperOverhead = 18;
  const contentBudget = Math.max(0, maxTokens - noticeTokens - wrapperOverhead);

  // Build truncated content blocks
  const nextContent: McpContentBlock[] = [];
  let remainingBudget = contentBudget;

  for (const block of result.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      if (remainingBudget <= 0) {
        continue;
      }
      const trimmed = truncateTextBlock(block.text, remainingBudget, model);
      const used = countSerializedStringTokens(trimmed, model);
      remainingBudget = Math.max(0, remainingBudget - used);
      if (trimmed.length > 0) {
        nextContent.push({ ...block, text: trimmed });
      }
    } else if (block.type === 'resource' && block.resource && typeof block.resource.text === 'string') {
      if (remainingBudget <= 0) {
        continue;
      }
      const trimmed = truncateTextBlock(block.resource.text, remainingBudget, model);
      const used = countSerializedStringTokens(trimmed, model);
      remainingBudget = Math.max(0, remainingBudget - used);
      nextContent.push({
        ...block,
        resource: {
          ...block.resource,
          text: trimmed,
        },
      });
    } else {
      // Preserve compact non-text metadata blocks if they fit, otherwise omit bulky base64 payloads
      const blockTokens = countJsonTokens(block, model);
      if (blockTokens <= remainingBudget) {
        nextContent.push(block);
        remainingBudget = Math.max(0, remainingBudget - blockTokens);
      }
    }
  }

  // Handle structuredContent if present (MCP 2025-11-25 / 2026-07-28)
  let nextStructured: unknown = undefined;
  if (result.structuredContent !== undefined) {
    const structTokens = countJsonTokens(result.structuredContent, model);
    if (structTokens <= remainingBudget) {
      nextStructured = result.structuredContent;
      remainingBudget = Math.max(0, remainingBudget - structTokens);
    } else if (nextContent.length === 0 && remainingBudget > 24) {
      const shrunk = shrinkJsonToTokenBudget(result.structuredContent, remainingBudget, model);
      if (shrunk) {
        nextContent.push({ type: 'text', text: shrunk });
        remainingBudget = Math.max(0, remainingBudget - countSerializedStringTokens(shrunk, model));
      }
    }
  }

  // Construct final result with exact post-truncation token count inside the notice
  const buildWithNotice = (displayedAfterTokens: number): McpToolCallResult => {
    const notice = formatTruncationNotice(tokensBefore, displayedAfterTokens);
    const clonedBlocks = nextContent.map((b) => ({ ...b }));
    const lastTextIndex = (() => {
      for (let i = clonedBlocks.length - 1; i >= 0; i--) {
        if (clonedBlocks[i]?.type === 'text' && typeof clonedBlocks[i]?.text === 'string') {
          return i;
        }
      }
      return -1;
    })();

    if (lastTextIndex >= 0) {
      const target = clonedBlocks[lastTextIndex]!;
      const body = String(target.text ?? '');
      clonedBlocks[lastTextIndex] = {
        ...target,
        text: body.length > 0 ? `${body}\n\n${notice}` : notice,
      };
    } else {
      clonedBlocks.push({ type: 'text', text: notice });
    }

    const assembled: McpToolCallResult = {
      ...result,
      content: clonedBlocks,
    };
    if (nextStructured !== undefined) {
      assembled.structuredContent = nextStructured;
    } else {
      delete assembled.structuredContent;
    }
    return assembled;
  };

  // Two-pass convergence so the token number printed inside the notice matches the actual count
  let candidate = buildWithNotice(maxTokens);
  let actualAfter = countJsonTokens(candidate, model);

  // If still slightly above maxTokens (edge case with multiple blocks), trim the final text block further
  if (actualAfter > maxTokens && nextContent.length > 0) {
    const overshoot = actualAfter - maxTokens + 4;
    const last = nextContent[nextContent.length - 1];
    if (last && last.type === 'text' && typeof last.text === 'string') {
      const currentBlockTokens = countSerializedStringTokens(last.text, model);
      last.text = sliceTextToTokenBudget(
        last.text,
        Math.max(0, currentBlockTokens - overshoot),
        model,
      );
      candidate = buildWithNotice(maxTokens);
      actualAfter = countJsonTokens(candidate, model);
    }
  }

  const finalResult = buildWithNotice(actualAfter);
  const tokensAfter = countJsonTokens(finalResult, model);

  return {
    result: finalResult,
    truncated: true,
    tokensBefore,
    tokensAfter,
    tokensSaved: Math.max(0, tokensBefore - tokensAfter),
  };
}
