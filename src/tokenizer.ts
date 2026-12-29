import { countTokens as countCl100kTokens } from 'gpt-tokenizer/encoding/cl100k_base';
import { countTokens as countO200kTokens } from 'gpt-tokenizer/encoding/o200k_base';
import type { McpTool } from './protocol/mcp.js';

export type TokenizerModel = 'o200k' | 'cl100k' | 'claude';

export const DEFAULT_TOKENIZER_MODEL: TokenizerModel = 'o200k';
export const TOKENIZER_MODELS: readonly TokenizerModel[] = ['o200k', 'cl100k', 'claude'] as const;

/**
 * Deterministic calibration multiplier for the local `claude` tokenizer estimator.
 * Claude 3.5/4 uses a ~65k BPE vocabulary that averages ~6% more tokens than cl100k_base
 * on structured JSON schemas and tool payloads. Using a constant multiplier over cl100k_base
 * guarantees 100% offline execution, determinism, and prefix monotonicity for binary-search truncation.
 */
const CLAUDE_CL100K_CALIBRATION = 1.06;

const MAX_CACHE_ENTRIES = 2048;
const MAX_CACHED_TEXT_LENGTH = 32_768;
const tokenCache = new Map<string, number>();

export function isTokenizerModel(value: string): value is TokenizerModel {
  return value === 'o200k' || value === 'cl100k' || value === 'claude';
}

export function parseTokenizerModel(value?: string): TokenizerModel {
  if (!value) return DEFAULT_TOKENIZER_MODEL;
  const normalized = value.trim().toLowerCase();
  if (isTokenizerModel(normalized)) {
    return normalized;
  }
  throw new Error(
    `Invalid tokenizer model '${value}'. Supported models: ${TOKENIZER_MODELS.join(', ')}`,
  );
}

export function countTokens(text: string, model: TokenizerModel = DEFAULT_TOKENIZER_MODEL): number {
  if (!text) return 0;

  const useCache = text.length <= MAX_CACHED_TEXT_LENGTH;
  const cacheKey = useCache ? `${model}:${text}` : '';
  if (useCache) {
    const cached = tokenCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
  }

  let count: number;
  switch (model) {
    case 'o200k':
      count = countO200kTokens(text);
      break;
    case 'cl100k':
      count = countCl100kTokens(text);
      break;
    case 'claude': {
      const base = countCl100kTokens(text);
      count = base === 0 ? 0 : Math.ceil(base * CLAUDE_CL100K_CALIBRATION);
      break;
    }
  }

  if (useCache) {
    if (tokenCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = tokenCache.keys().next().value;
      if (oldestKey !== undefined) {
        tokenCache.delete(oldestKey);
      }
    }
    tokenCache.set(cacheKey, count);
  }

  return count;
}

export function countJsonTokens(
  value: unknown,
  model: TokenizerModel = DEFAULT_TOKENIZER_MODEL,
): number {
  if (value === undefined) return 0;
  return countTokens(JSON.stringify(value), model);
}

export function countToolTokens(
  tool: McpTool,
  model: TokenizerModel = DEFAULT_TOKENIZER_MODEL,
): number {
  return countJsonTokens(tool, model);
}

export function clearTokenizerCache(): void {
  tokenCache.clear();
}
