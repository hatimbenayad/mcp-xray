import type { JsonSchema, McpTool } from './protocol/mcp.js';
import {
  DEFAULT_TOKENIZER_MODEL,
  countJsonTokens,
  countToolTokens,
  type TokenizerModel,
} from './tokenizer.js';

export const DEFAULT_MAX_DESC_CHARS = 160;

/**
 * Curated self-explanatory primitive parameter names whose descriptions can be safely
 * dropped when `--strip-optional-descriptions` is enabled (only when NOT required).
 */
export const SELF_EXPLANATORY_OPTIONAL_PARAMS = new Set<string>([
  'id',
  'limit',
  'offset',
  'query',
  'path',
  'url',
  'page',
  'cursor',
  'count',
  'sort',
  'order',
  'format',
  'timeout',
  'verbose',
  'debug',
  'file',
  'dir',
  'name',
  'key',
]);

const GENERIC_SCHEMA_TITLES = new Set<string>([
  'input',
  'inputs',
  'inputschema',
  'arguments',
  'args',
  'params',
  'parameters',
  'schema',
  'options',
  'request',
]);

const BOILERPLATE_LEAD_INS: readonly RegExp[] = [
  /^this\s+tool\s+(?:allows|enables)\s+you\s+to\s+/i,
  /^this\s+tool\s+lets\s+you\s+/i,
  /^this\s+tool\s+is\s+used\s+(?:to|for)\s+/i,
  /^this\s+tool\s+/i,
  /^use\s+this\s+tool\s+when\s+you\s+want\s+to\s+/i,
  /^use\s+this\s+tool\s+(?:to|for)\s+/i,
  /^a\s+tool\s+(?:that|which|to|for)\s+/i,
  /^tool\s+(?:that|which|to|for)\s+/i,
  /^(?:allows|enables)\s+you\s+to\s+/i,
  /^helps\s+you\s+(?:to\s+)?/i,
  /^lets\s+you\s+/i,
];

export interface PruneOptions {
  allow?: string[];
  deny?: string[];
  pruneSchemas?: boolean;
  maxDescChars?: number;
  stripOptionalDescriptions?: boolean;
  model?: TokenizerModel;
}

export interface ToolPruneReport {
  name: string;
  kept: boolean;
  reason: 'kept' | 'pruned' | 'denied' | 'not_allowed';
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  percentSaved: number;
}

export interface PruneToolsResult {
  tools: McpTool[];
  toolCountBefore: number;
  toolCountAfter: number;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  percentSaved: number;
  droppedTools: string[];
  perTool: ToolPruneReport[];
  modified: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deterministic, ReDoS-safe glob matcher supporting `*` and `?`.
 */
export function matchGlob(value: string, pattern: string): boolean {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(value);
}

export function isToolAllowed(name: string, allow?: string[], deny?: string[]): {
  allowed: boolean;
  reason?: 'denied' | 'not_allowed';
} {
  const normalizedAllow = (allow ?? []).map((p) => p.trim()).filter(Boolean);
  const normalizedDeny = (deny ?? []).map((p) => p.trim()).filter(Boolean);

  if (normalizedAllow.length > 0 && !normalizedAllow.some((p) => matchGlob(name, p))) {
    return { allowed: false, reason: 'not_allowed' };
  }
  if (normalizedDeny.length > 0 && normalizedDeny.some((p) => matchGlob(name, p))) {
    return { allowed: false, reason: 'denied' };
  }
  return { allowed: true };
}

function normalizeIdentifier(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isRedundantTitle(title: string, contextName?: string): boolean {
  const normTitle = normalizeIdentifier(title);
  if (!normTitle) return true;
  if (GENERIC_SCHEMA_TITLES.has(normTitle)) return true;
  if (contextName && normalizeIdentifier(contextName) === normTitle) return true;
  return false;
}

function isPrimitiveSchemaType(schema: Record<string, unknown>): boolean {
  const primitiveTypes = new Set(['string', 'number', 'integer', 'boolean']);
  if (typeof schema.type === 'string') {
    return primitiveTypes.has(schema.type);
  }
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter((t): t is string => typeof t === 'string' && t !== 'null');
    return nonNull.length > 0 && nonNull.every((t) => primitiveTypes.has(t));
  }
  return false;
}

/**
 * Deterministically compacts verbose tool/parameter descriptions without altering core intent.
 */
export function compactDescription(
  raw: string,
  maxDescChars: number = DEFAULT_MAX_DESC_CHARS,
): string {
  // Remove fenced markdown code blocks (verbose JSON/CLI examples)
  let text = raw.replace(/```[\s\S]*?```/g, ' ');

  // Collapse line breaks, tabs, and repeated whitespace
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // Strip repetitive boilerplate lead-ins iteratively
  let changed = true;
  while (changed) {
    changed = false;
    for (const pattern of BOILERPLATE_LEAD_INS) {
      const next = text.replace(pattern, '').trim();
      if (next !== text && next.length > 0) {
        text = next;
        changed = true;
      }
    }
  }

  // Strip redundant trailing Example / For example blocks when preceded by a real description
  const strippedExamples = text
    .replace(/\s*(?:\n|\.\s+|\s+)(?:examples?\s*:|for\s+example\s*[,:])[\s\S]*$/i, (match, offset: number) => {
      return offset >= 16 ? (match.trimStart().startsWith('.') ? '.' : '') : match;
    })
    .trim();
  if (strippedExamples.length >= 12) {
    text = strippedExamples;
  }

  // Strip verbose parenthetical examples `(e.g., ...)` / `(for example, ...)` if description is long
  if (text.length > Math.min(80, maxDescChars)) {
    const withoutParenExamples = text
      .replace(/\s*\((?:e\.g\.|for\s+example|example:?)\s*[^)]{10,}\)/gi, '')
      .replace(/\s+/g, ' ')
      .replace(/\s+([.,;:])/g, '$1')
      .trim();
    if (withoutParenExamples.length >= 12) {
      text = withoutParenExamples;
    }
  }

  // Re-capitalize sentence start cleanly if lead-in stripping left a lowercase verb
  if (/^[a-z]/.test(text)) {
    text = text[0]!.toUpperCase() + text.slice(1);
  }

  // Clamp cleanly to maxDescChars on sentence or word boundary
  if (maxDescChars > 0 && text.length > maxDescChars) {
    const budget = maxDescChars;
    const slice = text.slice(0, budget);

    // Prefer ending at a sentence boundary in the latter half of the budget
    const sentenceMatches = [...slice.matchAll(/[.!?](?:\s|$)/g)];
    const lastSentence = sentenceMatches[sentenceMatches.length - 1];
    if (lastSentence && lastSentence.index !== undefined && lastSentence.index >= Math.floor(budget * 0.5)) {
      text = slice.slice(0, lastSentence.index + 1).trim();
    } else {
      const wordSlice = text.slice(0, Math.max(1, budget - 1));
      const lastSpace = wordSlice.lastIndexOf(' ');
      const cut =
        lastSpace >= Math.floor(budget * 0.5)
          ? wordSlice.slice(0, lastSpace)
          : wordSlice;
      text = `${cut.replace(/[,;:\s-]+$/, '')}…`;
    }
  }

  return text.trim();
}

interface SchemaPruneContext {
  propertyName?: string;
  isRequired?: boolean;
  isRoot?: boolean;
  toolName?: string;
}

/**
 * Recursively minifies a JSON Schema while strictly preserving JSON Schema validity
 * and required parameter semantics.
 */
export function pruneJsonSchema(
  schema: JsonSchema,
  options: { maxDescChars?: number; stripOptionalDescriptions?: boolean } = {},
  context: SchemaPruneContext = {},
): JsonSchema {
  const maxDescChars = options.maxDescChars ?? DEFAULT_MAX_DESC_CHARS;
  const stripOptionalDescriptions = options.stripOptionalDescriptions ?? false;

  const out: JsonSchema = {};
  const requiredList = Array.isArray(schema.required)
    ? Array.from(new Set(schema.required.filter((item): item is string => typeof item === 'string')))
    : [];
  const requiredSet = new Set<string>(requiredList);
  const hasProperties = isRecord(schema.properties);

  for (const [key, value] of Object.entries(schema)) {
    // Strip JSON Schema draft/meta boilerplate
    if (key === '$schema' || key === '$id' || key === '$comment' || key === 'examples') {
      continue;
    }

    // Strip redundant additionalProperties: false on explicit object schemas
    if (key === 'additionalProperties' && value === false && hasProperties) {
      continue;
    }

    // Strip empty required arrays
    if (key === 'required') {
      if (requiredList.length > 0) {
        out.required = requiredList;
      }
      continue;
    }

    // Strip redundant title noise
    if (key === 'title' && typeof value === 'string') {
      const refName = context.isRoot ? context.toolName : context.propertyName;
      if (isRedundantTitle(value, refName)) {
        continue;
      }
      out.title = value.trim();
      continue;
    }

    // Compact or conditionally strip descriptions
    if (key === 'description') {
      if (typeof value !== 'string') continue;

      if (
        stripOptionalDescriptions &&
        !context.isRoot &&
        context.propertyName !== undefined &&
        !context.isRequired &&
        isPrimitiveSchemaType(schema) &&
        SELF_EXPLANATORY_OPTIONAL_PARAMS.has(context.propertyName.toLowerCase())
      ) {
        continue;
      }

      const compacted = compactDescription(value, maxDescChars);
      if (compacted.length > 0) {
        out.description = compacted;
      }
      continue;
    }

    // Recurse into object properties
    if (key === 'properties' && isRecord(value)) {
      const prunedProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        if (isRecord(propSchema)) {
          prunedProps[propName] = pruneJsonSchema(propSchema, options, {
            propertyName: propName,
            isRequired: requiredSet.has(propName),
            isRoot: false,
          });
        } else {
          prunedProps[propName] = propSchema;
        }
      }
      out.properties = prunedProps;
      continue;
    }

    // Recurse into patternProperties, $defs, definitions
    if (
      (key === 'patternProperties' || key === '$defs' || key === 'definitions') &&
      isRecord(value)
    ) {
      const prunedMap: Record<string, unknown> = {};
      for (const [subKey, subSchema] of Object.entries(value)) {
        prunedMap[subKey] = isRecord(subSchema)
          ? pruneJsonSchema(subSchema, options, { propertyName: subKey, isRoot: false })
          : subSchema;
      }
      out[key] = prunedMap;
      continue;
    }

    // Recurse into additionalProperties when it's a subschema object
    if (key === 'additionalProperties' && isRecord(value)) {
      out.additionalProperties = pruneJsonSchema(value, options, { isRoot: false });
      continue;
    }

    // Recurse into items / prefixItems / not
    if (key === 'items') {
      if (isRecord(value)) {
        out.items = pruneJsonSchema(value, options, { isRoot: false });
      } else if (Array.isArray(value)) {
        out.items = value.map((item) =>
          isRecord(item) ? pruneJsonSchema(item, options, { isRoot: false }) : item,
        );
      } else {
        out.items = value;
      }
      continue;
    }

    if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf' || key === 'prefixItems') && Array.isArray(value)) {
      out[key] = value.map((branch) =>
        isRecord(branch) ? pruneJsonSchema(branch, options, { isRoot: false }) : branch,
      );
      continue;
    }

    if (key === 'not' && isRecord(value)) {
      out.not = pruneJsonSchema(value, options, { isRoot: false });
      continue;
    }

    // Preserve all other JSON Schema constraints (type, enum, const, default, format, bounds, $ref, etc.)
    out[key] = value;
  }

  return out;
}

export function pruneTool(
  tool: McpTool,
  options: { maxDescChars?: number; stripOptionalDescriptions?: boolean } = {},
): McpTool {
  const maxDescChars = options.maxDescChars ?? DEFAULT_MAX_DESC_CHARS;
  const pruned: McpTool = { ...tool };

  if (typeof tool.description === 'string') {
    const compacted = compactDescription(tool.description, maxDescChars);
    if (compacted.length > 0) {
      pruned.description = compacted;
    } else {
      delete pruned.description;
    }
  }

  if (typeof tool.title === 'string' && isRedundantTitle(tool.title, tool.name)) {
    delete pruned.title;
  }

  if (isRecord(tool.inputSchema)) {
    pruned.inputSchema = pruneJsonSchema(tool.inputSchema, options, {
      isRoot: true,
      toolName: tool.name,
    });
  }

  if (isRecord(tool.outputSchema)) {
    pruned.outputSchema = pruneJsonSchema(tool.outputSchema, options, {
      isRoot: true,
      toolName: tool.name,
    });
  }

  return pruned;
}

/**
 * Applies tool allow/deny filtering and optional deterministic schema minification,
 * returning exact before/after token metrics per tool and in aggregate.
 */
export function pruneTools(tools: readonly McpTool[], options: PruneOptions = {}): PruneToolsResult {
  const model = options.model ?? DEFAULT_TOKENIZER_MODEL;
  const shouldPruneSchemas = options.pruneSchemas ?? true;
  const maxDescChars = options.maxDescChars ?? DEFAULT_MAX_DESC_CHARS;
  const stripOptionalDescriptions = options.stripOptionalDescriptions ?? false;

  const tokensBefore = countJsonTokens(tools, model);
  const keptTools: McpTool[] = [];
  const droppedTools: string[] = [];
  const perTool: ToolPruneReport[] = [];
  let modified = false;

  for (const tool of tools) {
    const before = countToolTokens(tool, model);
    const check = isToolAllowed(tool.name, options.allow, options.deny);

    if (!check.allowed) {
      droppedTools.push(tool.name);
      modified = true;
      perTool.push({
        name: tool.name,
        kept: false,
        reason: check.reason ?? 'denied',
        tokensBefore: before,
        tokensAfter: 0,
        tokensSaved: before,
        percentSaved: before > 0 ? 100 : 0,
      });
      continue;
    }

    const nextTool = shouldPruneSchemas
      ? pruneTool(tool, { maxDescChars, stripOptionalDescriptions })
      : tool;

    const after = shouldPruneSchemas ? countToolTokens(nextTool, model) : before;
    const saved = Math.max(0, before - after);
    const changed = shouldPruneSchemas && JSON.stringify(nextTool) !== JSON.stringify(tool);
    if (changed) {
      modified = true;
    }

    keptTools.push(nextTool);
    perTool.push({
      name: tool.name,
      kept: true,
      reason: changed ? 'pruned' : 'kept',
      tokensBefore: before,
      tokensAfter: after,
      tokensSaved: saved,
      percentSaved: before > 0 ? (saved / before) * 100 : 0,
    });
  }

  const tokensAfter = modified ? countJsonTokens(keptTools, model) : tokensBefore;
  const tokensSaved = Math.max(0, tokensBefore - tokensAfter);
  const percentSaved = tokensBefore > 0 ? (tokensSaved / tokensBefore) * 100 : 0;

  return {
    tools: keptTools,
    toolCountBefore: tools.length,
    toolCountAfter: keptTools.length,
    tokensBefore,
    tokensAfter,
    tokensSaved,
    percentSaved,
    droppedTools,
    perTool,
    modified,
  };
}
