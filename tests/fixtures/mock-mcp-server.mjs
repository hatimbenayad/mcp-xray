import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const modeIdx = args.indexOf('--mode');
const mode = modeIdx >= 0 ? args[modeIdx + 1] : '2025-11-25';
const paginate = args.includes('--paginate');

const TOOLS = [
  {
    name: 'search_repositories',
    title: 'Search Repositories',
    description:
      'This tool allows you to search across all public and private repositories in your organization using advanced query syntax, filters, sorting, and pagination options.   \n\nExample: {"query": "mcp-xray language:typescript", "limit": 10}\n\n```json\n{"query": "stars:>1000", "sort": "updated"}\n```\nUse carefully to avoid rate limits.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'https://example.com/schemas/search_repositories.json',
      title: 'Search Repositories',
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          title: 'Query',
          description:
            'Use this tool to specify the full-text search query string for matching repository names, descriptions, and topics. For example: "org:acme language:ts".',
        },
        limit: {
          type: 'integer',
          description: 'The maximum number of repository records to return per page of results.',
          default: 20,
          minimum: 1,
          maximum: 100,
        },
        offset: {
          type: 'integer',
          description: 'Zero-based pagination offset into the full sorted result set.',
          default: 0,
        },
        sort: {
          type: 'string',
          description: 'Sort field for ordering matched repositories.',
          enum: ['stars', 'forks', 'updated'],
          default: 'stars',
        },
        include_archived: {
          type: 'boolean',
          description: '',
          default: false,
        },
      },
    },
    _meta: { vendor: 'mock-suite', category: 'read' },
  },
  {
    name: 'read_file_contents',
    description:
      'Use this tool to read the UTF-8 contents of a file at a given repository path or local filesystem path. For example, "src/index.ts".',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'Relative or absolute path to the file to read.',
        },
        id: {
          type: 'string',
          description: 'Optional commit SHA or snapshot identifier.',
        },
        url: {
          type: 'string',
          format: 'uri',
          description: 'Optional remote raw file URL override.',
        },
      },
    },
  },
  {
    name: 'get_huge_report',
    description:
      'A tool that retrieves a very large structured telemetry and audit report containing hundreds of entries for testing response truncation.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        format: {
          type: 'string',
          enum: ['json', 'text'],
          default: 'json',
          description: 'Desired output serialization format for the report.',
        },
        items: {
          type: 'integer',
          default: 200,
          description: 'Number of synthetic rows to include in the returned payload.',
        },
      },
    },
  },
  {
    name: 'delete_repository',
    description:
      'This tool allows you to permanently delete an entire repository and all associated issues, pull requests, releases, and commit history. This action cannot be undone.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          description: 'Unique repository identifier to permanently destroy.',
        },
      },
    },
  },
  {
    name: 'delete_branch',
    description: 'Use this tool to delete a branch reference from a repository.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      required: ['branch'],
      properties: {
        branch: {
          type: 'string',
          description: 'Branch name to delete.',
        },
      },
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || !('method' in msg)) return;
  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined) return;

  if (method === 'server/discover') {
    if (mode === '2026-07-28') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2026-07-28',
          serverInfo: { name: 'mock-stateless-server', version: '2.0.0' },
          capabilities: { tools: { listChanged: false } },
          tools: TOOLS,
          _meta: { stateless: true },
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found: server/discover' },
      });
    }
    return;
  }

  if (method === 'initialize') {
    const requested = params?.protocolVersion ?? '2025-11-25';
    if (mode === '2025-03-26' && requested !== '2025-03-26') {
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: `Unsupported protocol version: ${requested}`,
        },
      });
      return;
    }

    const negotiated = mode === '2026-07-28' ? '2026-07-28' : mode === '2025-03-26' ? '2025-03-26' : '2025-11-25';
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo: { name: `mock-${mode}`, version: '1.0.0' },
      },
    });
    return;
  }

  if (method === 'tools/list') {
    if (paginate) {
      if (!params?.cursor) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            tools: TOOLS.slice(0, 3),
            nextCursor: 'page-2',
            _meta: { page: 1 },
          },
        });
      } else {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            tools: TOOLS.slice(3),
            _meta: { page: 2 },
          },
        });
      }
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: TOOLS,
        _meta: { total: TOOLS.length },
      },
    });
    return;
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const toolArgs = params?.arguments ?? {};

    if (name === 'get_huge_report') {
      const count = typeof toolArgs.items === 'number' ? toolArgs.items : 180;
      const format = toolArgs.format === 'text' ? 'text' : 'json';
      if (format === 'text') {
        const lines = Array.from(
          { length: count },
          (_, i) =>
            `Entry #${i + 1}: Diagnostic trace for service worker shard-${i % 8} observed latency=${12 + (i % 90)}ms with payload checksum=0x${(i * 7919).toString(16)}`,
        );
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: lines.join('\n') }],
          },
        });
      } else {
        const payload = {
          reportId: 'rep-2026-001',
          summary: 'Synthetic large audit payload',
          entries: Array.from({ length: count }, (_, i) => ({
            id: `item-${i + 1}`,
            module: `packages/service-${i % 12}/src/handler.ts`,
            tokens: 400 + i * 7,
            notes: 'Repeated verbose diagnostic payload entry designed to consume substantial context window tokens.',
          })),
        };
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          },
        });
      }
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `Executed ${name} with ${JSON.stringify(toolArgs)}` }],
      },
    });
    return;
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) handleMessage(item);
    } else {
      handleMessage(parsed);
    }
  } catch {
    // ignore invalid lines
  }
});
