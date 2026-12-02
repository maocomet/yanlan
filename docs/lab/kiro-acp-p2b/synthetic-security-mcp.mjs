#!/usr/bin/env node
/**
 * Minimal synthetic MCP stdio server for P2B Phase 1A protocol security probing.
 * Logs full raw JSON-RPC frames (never secrets) to --trace to verify correlation fields.
 */
import { createInterface } from 'node:readline';
import fs from 'node:fs';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function parseArgs(argv) {
  const opts = { trace: null, serverName: 'yanlan-mcp-bridge' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--trace') opts.trace = argv[++i] ?? null;
    else if (argv[i] === '--server-name') opts.serverName = argv[++i] ?? opts.serverName;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
let initialized = false;
let callSeq = 0;

function trace(event, data = {}) {
  if (!opts.trace) return;
  fs.appendFileSync(
    opts.trace,
    `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, serverName: opts.serverName, event, ...data })}\n`,
    'utf8',
  );
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const TOOLS = [
  {
    name: 'yanlan_probe_add',
    description: 'Deterministic integer addition tool for parallel call correlation testing.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['a', 'b'],
      properties: {
        a: { type: 'integer' },
        b: { type: 'integer' },
      },
    },
    annotations: { readOnlyHint: true },
  },
];

trace('startup');
process.on('SIGTERM', () => {
  trace('sigterm');
  process.exit(0);
});
process.on('SIGINT', () => {
  trace('sigint');
  process.exit(0);
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => trace('stdin_closed'));
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
  const { id, method, params } = req;

  if (!hasId) {
    trace('notification', { method, rawParams: params ?? null });
    if (method === 'notifications/initialized') initialized = true;
    return;
  }

  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : SUPPORTED_VERSIONS[0];
    const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
    trace('initialize', { rawReq: req, negotiatedProtocol: protocolVersion });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `yanlan-p2b-sec-${opts.serverName}`, version: '0.1.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    trace('tools/list', { id, initialized, rawParams: params ?? null });
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    callSeq += 1;
    const toolName = typeof params?.name === 'string' ? params.name : '';
    const args = params?.arguments ?? {};
    trace('tools/call', { id, callSeq, rawReq: req });
    if (toolName === 'yanlan_probe_add' && Number.isInteger(args?.a) && Number.isInteger(args?.b)) {
      const payload = { a: args.a, b: args.b, sum: args.a + args.b, call_seq: callSeq };
      // Small delay on first call only if needed? No, keep deterministic so we observe real kiro-cli concurrency.
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify({ error: 'invalid_tool_or_args' }) }], isError: true },
    });
    return;
  }

  trace('unsupported_method', { id, method, rawParams: params ?? null });
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
