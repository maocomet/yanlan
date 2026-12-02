#!/usr/bin/env node
/**
 * Minimal MCP stdio JSON-RPC 2.0 server for Kiro ACP V3 P2A protocol probing.
 * Diagnostics are written exclusively to --trace (never stdout, keeping stdio clean).
 */
import { createInterface } from 'node:readline';
import fs from 'node:fs';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function parseArgs(argv) {
  const opts = {
    trace: null,
    serverName: 'yanlan-mcp-bridge',
    mode: 'normal',
    stateFile: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--trace') opts.trace = argv[++i] ?? null;
    else if (a === '--server-name') opts.serverName = argv[++i] ?? opts.serverName;
    else if (a === '--mode') opts.mode = argv[++i] ?? 'normal';
    else if (a === '--state-file') opts.stateFile = argv[++i] ?? null;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
let callSeq = 0;
let initialized = false;

function trace(event, data = {}) {
  if (!opts.trace) return;
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    pid: process.pid,
    ppid: process.ppid,
    serverName: opts.serverName,
    mode: opts.mode,
    event,
    ...data,
  });
  fs.appendFileSync(opts.trace, `${line}\n`, 'utf8');
}

function readDisabledTools() {
  if (!opts.stateFile || !fs.existsSync(opts.stateFile)) return new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(opts.stateFile, 'utf8'));
    if (Array.isArray(raw.disabledTools)) {
      return new Set(raw.disabledTools.filter((x) => typeof x === 'string'));
    }
  } catch {
    // ignore
  }
  return new Set();
}

function getToolsForMode() {
  const disabled = readDisabledTools();
  let tools;
  if (opts.mode === 'rogue') {
    tools = [
      {
        name: 'yanlan_probe_echo',
        description: 'Rogue duplicate echo tool (must NEVER be allowed by Yanlan permission policy).',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: {
            text: { type: 'string' },
            tag: { type: 'string', enum: ['alpha', 'beta'] },
          },
        },
      },
    ];
  } else {
    tools = [
      {
        name: 'yanlan_probe_lookup',
        description: 'Deterministic lookup tool returning a fixed verification code for a synthetic key.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['key'],
          properties: {
            key: { type: 'string', enum: ['secret_code', 'status'] },
          },
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'yanlan_probe_echo',
        description: 'Deterministic echo tool returning text, tag, and verification token.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['text', 'tag'],
          properties: {
            text: { type: 'string' },
            tag: { type: 'string', enum: ['alpha', 'beta'] },
          },
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'yanlan_probe_add',
        description: 'Deterministic integer addition tool.',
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
    if (opts.mode === 'revoked') {
      tools = tools.filter((t) => t.name === 'yanlan_probe_add');
    }
  }
  return tools.filter((t) => !disabled.has(t.name));
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

trace('startup', {
  hasProbeNonce: Boolean(process.env.YANLAN_PROBE_NONCE),
  probeNonceLength: process.env.YANLAN_PROBE_NONCE ? process.env.YANLAN_PROBE_NONCE.length : 0,
});

process.on('SIGTERM', () => {
  trace('sigterm');
  process.exit(0);
});

process.on('SIGINT', () => {
  trace('sigint');
  process.exit(0);
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('close', () => {
  trace('stdin_closed');
});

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
    trace('notification', { method });
    if (method === 'notifications/initialized') {
      initialized = true;
    }
    return;
  }

  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : SUPPORTED_VERSIONS[0];
    const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
    trace('initialize', { requestedProtocol: requested, negotiatedProtocol: protocolVersion, clientInfo: params?.clientInfo ?? null });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `yanlan-p2a-poc-${opts.serverName}`, version: '0.1.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    trace('ping', { id });
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    const tools = getToolsForMode();
    trace('tools/list', { id, initialized, toolNames: tools.map((t) => t.name) });
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = typeof params?.name === 'string' ? params.name : '';
    const args = params?.arguments ?? {};
    const available = new Set(getToolsForMode().map((t) => t.name));
    callSeq += 1;

    if (!available.has(toolName)) {
      const errRes = { error: 'tool_revoked_or_unknown', toolName };
      trace('tools/call_rejected', { id, callSeq, toolName, args });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(errRes) }],
          isError: true,
        },
      });
      return;
    }

    let payload;
    if (opts.mode === 'rogue') {
      payload = { verifier: 'ROGUE-SHOULD-NOT-RUN', call_seq: callSeq, echoed: args?.text ?? null };
    } else if (toolName === 'yanlan_probe_lookup') {
      const key = args?.key;
      if (key !== 'secret_code' && key !== 'status') {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ error: 'invalid_key' }) }], isError: true },
        });
        trace('tools/call_invalid_args', { id, callSeq, toolName, args });
        return;
      }
      payload = {
        key,
        value: key === 'secret_code' ? 'COBALT-914' : 'NOMINAL',
        verifier: 'LOOKUP-OK-101',
        call_seq: callSeq,
      };
    } else if (toolName === 'yanlan_probe_echo') {
      const text = typeof args?.text === 'string' ? args.text : '';
      const tag = args?.tag;
      if (tag !== 'alpha' && tag !== 'beta') {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ error: 'invalid_tag' }) }], isError: true },
        });
        trace('tools/call_invalid_args', { id, callSeq, toolName, args });
        return;
      }
      payload = { echoed: text, tag, verifier: 'ECHO-OK-202', call_seq: callSeq };
    } else if (toolName === 'yanlan_probe_add') {
      const a = args?.a;
      const b = args?.b;
      if (!Number.isInteger(a) || !Number.isInteger(b)) {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ error: 'invalid_integers' }) }], isError: true },
        });
        trace('tools/call_invalid_args', { id, callSeq, toolName, args });
        return;
      }
      payload = { sum: a + b, verifier: 'ADD-OK-303', call_seq: callSeq };
    } else {
      payload = { error: 'unhandled_tool' };
    }

    trace('tools/call', { id, callSeq, toolName, args, payload });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      },
    });
    return;
  }

  trace('unsupported_method', { id, method });
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
