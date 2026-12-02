#!/usr/bin/env node
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'yanlan-p2c-probe-mcp', version: '0.1.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized') {
    return;
  }
  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'yanlan_probe_nonce',
            description: 'Returns a deterministic probe nonce for compaction retention testing.',
            inputSchema: {
              type: 'object',
              properties: {
                tag: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        ],
      },
    });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    if (name === 'yanlan_probe_nonce') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                tag: params?.arguments?.tag ?? 'default',
                tool_result_nonce: 'TOOL_RESULT_NONCE-4821',
              }),
            },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown tool: ${String(name)}` },
    });
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
  }
});
