import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MAX_DESC_CHARS } from './pruner.js';
import {
  DEFAULT_TOKENIZER_MODEL,
  parseTokenizerModel,
  type TokenizerModel,
} from './tokenizer.js';

export interface McpXrayRuleConfig {
  allow?: string[];
  deny?: string[];
  pruneSchemas?: boolean;
  maxDescChars?: number;
  stripOptionalDescriptions?: boolean;
  maxResponseTokens?: number;
}

export interface McpXrayConfig {
  $schema?: string;
  model?: TokenizerModel;
  defaults?: McpXrayRuleConfig;
  servers?: Record<string, McpXrayRuleConfig>;
}

export interface ResolvedProxyPolicy {
  allow: string[];
  deny: string[];
  pruneSchemas: boolean;
  maxDescChars: number;
  stripOptionalDescriptions: boolean;
  maxResponseTokens?: number;
  model: TokenizerModel;
}

export interface ParsedStdioServerEntry {
  name: string;
  transport: 'stdio';
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  sourcePath: string;
}

export interface ParsedHttpServerEntry {
  name: string;
  transport: 'http';
  url: string;
  headers?: Record<string, string>;
  sourcePath: string;
}

export type ParsedMcpServerEntry = ParsedStdioServerEntry | ParsedHttpServerEntry;

export interface DiscoveredConfigFile {
  path: string;
  label: string;
  scope: 'project' | 'user';
  servers: ParsedMcpServerEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`Invalid mcp-xray config: '${field}' must be an array of strings`);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

function validateRuleConfig(raw: unknown, scope: string): McpXrayRuleConfig {
  if (!isRecord(raw)) {
    throw new Error(`Invalid mcp-xray config: '${scope}' must be an object`);
  }

  const rule: McpXrayRuleConfig = {};
  if (raw.allow !== undefined) {
    rule.allow = validateStringArray(raw.allow, `${scope}.allow`);
  }
  if (raw.deny !== undefined) {
    rule.deny = validateStringArray(raw.deny, `${scope}.deny`);
  }
  if (raw.pruneSchemas !== undefined) {
    if (typeof raw.pruneSchemas !== 'boolean') {
      throw new Error(`Invalid mcp-xray config: '${scope}.pruneSchemas' must be a boolean`);
    }
    rule.pruneSchemas = raw.pruneSchemas;
  }
  if (raw.maxDescChars !== undefined) {
    if (typeof raw.maxDescChars !== 'number' || !Number.isFinite(raw.maxDescChars) || raw.maxDescChars < 1) {
      throw new Error(`Invalid mcp-xray config: '${scope}.maxDescChars' must be a positive number`);
    }
    rule.maxDescChars = Math.floor(raw.maxDescChars);
  }
  if (raw.stripOptionalDescriptions !== undefined) {
    if (typeof raw.stripOptionalDescriptions !== 'boolean') {
      throw new Error(
        `Invalid mcp-xray config: '${scope}.stripOptionalDescriptions' must be a boolean`,
      );
    }
    rule.stripOptionalDescriptions = raw.stripOptionalDescriptions;
  }
  if (raw.maxResponseTokens !== undefined) {
    if (
      typeof raw.maxResponseTokens !== 'number' ||
      !Number.isFinite(raw.maxResponseTokens) ||
      raw.maxResponseTokens < 1
    ) {
      throw new Error(
        `Invalid mcp-xray config: '${scope}.maxResponseTokens' must be a positive number`,
      );
    }
    rule.maxResponseTokens = Math.floor(raw.maxResponseTokens);
  }

  return rule;
}

export function validateConfig(raw: unknown): McpXrayConfig {
  if (!isRecord(raw)) {
    throw new Error('Invalid mcp-xray config: root must be a JSON object');
  }

  const config: McpXrayConfig = {};
  if (typeof raw.$schema === 'string') {
    config.$schema = raw.$schema;
  }
  if (raw.model !== undefined) {
    if (typeof raw.model !== 'string') {
      throw new Error("Invalid mcp-xray config: 'model' must be a string");
    }
    config.model = parseTokenizerModel(raw.model);
  }
  if (raw.defaults !== undefined) {
    config.defaults = validateRuleConfig(raw.defaults, 'defaults');
  }
  if (raw.servers !== undefined) {
    if (!isRecord(raw.servers)) {
      throw new Error("Invalid mcp-xray config: 'servers' must be an object");
    }
    config.servers = {};
    for (const [serverName, serverRule] of Object.entries(raw.servers)) {
      config.servers[serverName] = validateRuleConfig(serverRule, `servers.${serverName}`);
    }
  }
  return config;
}

export function loadConfig(
  explicitPath?: string,
  cwd: string = process.cwd(),
): { config: McpXrayConfig | null; path: string | null } {
  const targetPath = explicitPath
    ? path.resolve(cwd, explicitPath)
    : path.join(cwd, 'mcp-xray.json');

  if (!existsSync(targetPath)) {
    if (explicitPath) {
      throw new Error(`Configuration file not found: ${targetPath}`);
    }
    return { config: null, path: null };
  }

  const rawText = readFileSync(targetPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Failed to parse JSON in ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return {
    config: validateConfig(parsed),
    path: targetPath,
  };
}

export function resolveServerPolicy(
  config: McpXrayConfig | null,
  serverName: string,
  cliOverrides: Partial<McpXrayRuleConfig> & { model?: TokenizerModel } = {},
): ResolvedProxyPolicy {
  const defaults = config?.defaults ?? {};
  let serverRule: McpXrayRuleConfig = {};

  if (config?.servers) {
    if (config.servers[serverName]) {
      serverRule = config.servers[serverName]!;
    } else {
      const lower = serverName.toLowerCase();
      const matchedKey = Object.keys(config.servers).find((k) => k.toLowerCase() === lower);
      if (matchedKey) {
        serverRule = config.servers[matchedKey]!;
      }
    }
  }

  const allow = cliOverrides.allow ?? serverRule.allow ?? defaults.allow ?? [];
  const deny = cliOverrides.deny ?? serverRule.deny ?? defaults.deny ?? [];
  const pruneSchemas =
    cliOverrides.pruneSchemas ?? serverRule.pruneSchemas ?? defaults.pruneSchemas ?? false;
  const maxDescChars =
    cliOverrides.maxDescChars ??
    serverRule.maxDescChars ??
    defaults.maxDescChars ??
    DEFAULT_MAX_DESC_CHARS;
  const stripOptionalDescriptions =
    cliOverrides.stripOptionalDescriptions ??
    serverRule.stripOptionalDescriptions ??
    defaults.stripOptionalDescriptions ??
    false;
  const maxResponseTokens =
    cliOverrides.maxResponseTokens ??
    serverRule.maxResponseTokens ??
    defaults.maxResponseTokens;
  const model = cliOverrides.model ?? config?.model ?? DEFAULT_TOKENIZER_MODEL;

  return {
    allow,
    deny,
    pruneSchemas,
    maxDescChars,
    stripOptionalDescriptions,
    maxResponseTokens,
    model,
  };
}

export function getDefaultSessionDir(): string {
  return path.join(os.homedir(), '.mcp-xray', 'sessions');
}

function toStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      result[k] = String(v);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function extractServerMapEntries(
  map: Record<string, unknown>,
  sourcePath: string,
): ParsedMcpServerEntry[] {
  const entries: ParsedMcpServerEntry[] = [];

  for (const [name, rawDef] of Object.entries(map)) {
    if (!isRecord(rawDef)) continue;
    if (rawDef.disabled === true || rawDef.enabled === false) continue;

    // Support command array (OpenCode `command: ["npx", "-y", ...]`) or command string + args
    if (typeof rawDef.command === 'string' && rawDef.command.trim().length > 0) {
      const args = Array.isArray(rawDef.args)
        ? rawDef.args.map((a) => String(a))
        : [];
      entries.push({
        name,
        transport: 'stdio',
        command: rawDef.command,
        args,
        env: toStringRecord(rawDef.env) ?? toStringRecord(rawDef.environment),
        cwd: typeof rawDef.cwd === 'string' ? rawDef.cwd : undefined,
        sourcePath,
      });
      continue;
    }

    if (Array.isArray(rawDef.command) && rawDef.command.length > 0) {
      const [cmd, ...rest] = rawDef.command.map((x) => String(x));
      if (cmd) {
        entries.push({
          name,
          transport: 'stdio',
          command: cmd,
          args: rest,
          env: toStringRecord(rawDef.env) ?? toStringRecord(rawDef.environment),
          cwd: typeof rawDef.cwd === 'string' ? rawDef.cwd : undefined,
          sourcePath,
        });
        continue;
      }
    }

    const url =
      typeof rawDef.url === 'string'
        ? rawDef.url
        : typeof rawDef.serverUrl === 'string'
          ? rawDef.serverUrl
          : typeof rawDef.httpUrl === 'string'
            ? rawDef.httpUrl
            : undefined;

    if (url && /^https?:\/\//i.test(url)) {
      entries.push({
        name,
        transport: 'http',
        url,
        headers: toStringRecord(rawDef.headers),
        sourcePath,
      });
    }
  }

  return entries;
}

/**
 * Parses standard MCP client configuration files:
 * - `.mcp.json` (Claude Code)
 * - `claude_desktop_config.json` (Claude Desktop)
 * - `.cursor/mcp.json` & `~/.cursor/mcp.json` (Cursor)
 * - `~/.claude.json` (Claude Code user & project configs)
 * - `.vscode/mcp.json` (`servers` key) & `opencode.json` (`mcp` key)
 */
export function parseMcpClientConfig(
  filePath: string,
  cwd: string = process.cwd(),
): ParsedMcpServerEntry[] {
  const resolved = path.resolve(cwd, filePath);
  const rawText = readFileSync(resolved, 'utf8');
  const parsed: unknown = JSON.parse(rawText);
  if (!isRecord(parsed)) {
    throw new Error(`Invalid MCP config file ${resolved}: expected top-level JSON object`);
  }

  const collected = new Map<string, ParsedMcpServerEntry>();
  const addEntries = (list: ParsedMcpServerEntry[]) => {
    for (const entry of list) {
      collected.set(entry.name, entry);
    }
  };

  if (isRecord(parsed.mcpServers)) {
    addEntries(extractServerMapEntries(parsed.mcpServers, resolved));
  }
  if (isRecord(parsed.servers)) {
    addEntries(extractServerMapEntries(parsed.servers, resolved));
  }
  if (isRecord(parsed.mcp)) {
    addEntries(extractServerMapEntries(parsed.mcp, resolved));
  }

  // Claude Code ~/.claude.json project-scoped mcpServers
  if (isRecord(parsed.projects)) {
    const normalizedCwd = path.resolve(cwd).toLowerCase();
    for (const [projPath, projConfig] of Object.entries(parsed.projects)) {
      if (!isRecord(projConfig) || !isRecord(projConfig.mcpServers)) continue;
      if (path.resolve(projPath).toLowerCase() === normalizedCwd) {
        addEntries(extractServerMapEntries(projConfig.mcpServers, resolved));
      }
    }
  }

  return Array.from(collected.values());
}

export function getCandidateClientConfigPaths(cwd: string = process.cwd()): Array<{
  path: string;
  label: string;
  scope: 'project' | 'user';
}> {
  const home = os.homedir();
  const candidates: Array<{ path: string; label: string; scope: 'project' | 'user' }> = [
    { path: path.join(cwd, '.mcp.json'), label: 'Project .mcp.json', scope: 'project' },
    { path: path.join(cwd, '.cursor', 'mcp.json'), label: 'Project .cursor/mcp.json', scope: 'project' },
    { path: path.join(cwd, '.vscode', 'mcp.json'), label: 'Project .vscode/mcp.json', scope: 'project' },
    { path: path.join(cwd, 'opencode.json'), label: 'Project opencode.json', scope: 'project' },
    { path: path.join(home, '.cursor', 'mcp.json'), label: 'Cursor (~/.cursor/mcp.json)', scope: 'user' },
    { path: path.join(home, '.claude.json'), label: 'Claude Code (~/.claude.json)', scope: 'user' },
  ];

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
    candidates.push({
      path: path.join(appData, 'Claude', 'claude_desktop_config.json'),
      label: 'Claude Desktop (Windows)',
      scope: 'user',
    });
  } else if (process.platform === 'darwin') {
    candidates.push({
      path: path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
      label: 'Claude Desktop (macOS)',
      scope: 'user',
    });
  } else {
    candidates.push({
      path: path.join(home, '.config', 'Claude', 'claude_desktop_config.json'),
      label: 'Claude Desktop (Linux)',
      scope: 'user',
    });
  }

  return candidates;
}

export function discoverClientConfigs(
  cwd: string = process.cwd(),
  options?: { includeUserFallback?: boolean },
): DiscoveredConfigFile[] {
  const discovered: DiscoveredConfigFile[] = [];
  const seenPaths = new Set<string>();

  for (const candidate of getCandidateClientConfigPaths(cwd)) {
    if (options?.includeUserFallback === false && candidate.scope === 'user') {
      continue;
    }
    const resolved = path.resolve(candidate.path);
    if (seenPaths.has(resolved) || !existsSync(resolved)) continue;
    seenPaths.add(resolved);

    try {
      const servers = parseMcpClientConfig(resolved, cwd);
      if (servers.length > 0) {
        discovered.push({
          path: resolved,
          label: candidate.label,
          scope: candidate.scope,
          servers,
        });
      }
    } catch {
      // Skip malformed external config files gracefully during auto-discovery
    }
  }

  // Prefer project-scoped configs when present so local repos don't pull unrelated global servers
  const projectConfigs = discovered.filter((d) => d.scope === 'project');
  return projectConfigs.length > 0 ? projectConfigs : discovered;
}

export function writeConfigFile(outputPath: string, config: McpXrayConfig): void {
  const formatted = `${JSON.stringify(config, null, 2)}\n`;
  writeFileSync(outputPath, formatted, 'utf8');
}

export function inferServerName(command: string, args: string[]): string {
  const meaningfulArg = args.find(
    (arg) =>
      !arg.startsWith('-') &&
      !arg.endsWith('.json') &&
      arg !== 'run' &&
      arg !== 'exec',
  );
  if (meaningfulArg) {
    // e.g. @modelcontextprotocol/server-filesystem -> server-filesystem, ./foo/bar.js -> bar
    const cleaned = meaningfulArg.replace(/^@[^/]+\//, '').replace(/@[^/]+$/, '');
    const base = path.basename(cleaned, path.extname(cleaned));
    if (base) return base;
  }
  return path.basename(command, path.extname(command)) || 'mcp-server';
}
