import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inferServerName,
  loadConfig,
  parseMcpClientConfig,
  resolveServerPolicy,
  validateConfig,
} from '../src/config.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcp-xray-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('config loader & policy resolution', () => {
  it('merges defaults < server overrides < CLI overrides with case-insensitive server lookup', () => {
    const config = validateConfig({
      model: 'claude',
      defaults: {
        pruneSchemas: true,
        maxDescChars: 140,
        maxResponseTokens: 4000,
      },
      servers: {
        GitHub: {
          deny: ['delete_*'],
          maxDescChars: 100,
          stripOptionalDescriptions: true,
        },
      },
    });

    const policy = resolveServerPolicy(config, 'github', {
      maxResponseTokens: 1500,
    });

    expect(policy.model).toBe('claude');
    expect(policy.pruneSchemas).toBe(true);
    expect(policy.deny).toEqual(['delete_*']);
    expect(policy.maxDescChars).toBe(100);
    expect(policy.stripOptionalDescriptions).toBe(true);
    expect(policy.maxResponseTokens).toBe(1500);
  });

  it('rejects invalid config schemas with clear error messages', () => {
    expect(() => validateConfig({ defaults: { maxDescChars: -5 } })).toThrow(/positive number/);
    expect(() => validateConfig({ servers: { a: { deny: 'not-array' } } })).toThrow(
      /array of strings/,
    );
    expect(() => validateConfig({ model: 'gpt-999' })).toThrow(/Invalid tokenizer model/);
  });

  it('parses Claude/Cursor mcpServers, VS Code servers, OpenCode mcp, and HTTP entries', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'mixed.json');
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          fs: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
          disabled_srv: { command: 'node', args: ['x.js'], disabled: true },
        },
        servers: {
          remote: { url: 'https://mcp.example.com/v1', headers: { Authorization: 'Bearer x' } },
        },
        mcp: {
          opencode_srv: { command: ['node', 'server.js', '--stdio'] },
        },
      }),
      'utf8',
    );

    const parsed = parseMcpClientConfig(file, dir);
    expect(parsed.map((s) => s.name).sort()).toEqual(['fs', 'opencode_srv', 'remote']);
    const remote = parsed.find((s) => s.name === 'remote');
    expect(remote?.transport).toBe('http');
    const opencode = parsed.find((s) => s.name === 'opencode_srv');
    expect(opencode?.transport).toBe('stdio');
    if (opencode?.transport === 'stdio') {
      expect(opencode.command).toBe('node');
      expect(opencode.args).toEqual(['server.js', '--stdio']);
    }
  });

  it('loads auto-discovered mcp-xray.json and infers clean server names', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, 'mcp-xray.json'),
      JSON.stringify({ defaults: { pruneSchemas: true } }),
      'utf8',
    );
    const loaded = loadConfig(undefined, dir);
    expect(loaded.config?.defaults?.pruneSchemas).toBe(true);
    expect(inferServerName('npx', ['-y', '@modelcontextprotocol/server-github'])).toBe(
      'server-github',
    );
  });
});
