/* eslint-disable @typescript-eslint/no-explicit-any */
import http from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/errors/AppError.js';
import { McpClientService, MCPToolDiscoveryService, MCP_STATELESS_PROTOCOL_VERSION, mcpProbe } from '../src/mcp/index.js';
import { McpElicitationApprovalService, parseMcpElicitation } from '../src/mcp/elicitation.js';
import { BridgeGenerationRegistry } from '../src/mcp-bridge/index.js';
import { registerToolApprovalRoutes } from '../src/routes/tool-approval.js';
import { applyErrorHandler } from '../src/server/plugins/error-handler.js';
import { applyOriginCheck } from '../src/server/plugins/origin-check.js';
import { ToolRegistry } from '../src/tools/registry.js';

const G = '01K00000000000000000000701';
const A = '01K00000000000000000000702';
const U = '01K00000000000000000000703';

function elicitationPayload(requestState: string, includeAlways = true) {
  return {
    resultType: 'input_required',
    requestState,
    inputRequests: {
      approve_send: {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: '即将发送一封外部邮件给 test@example.com，是否继续？',
          requestedSchema: {
            type: 'object',
            properties: {
              confirm_action: {
                type: 'string',
                title: '确认发送邮件？',
                enum: includeAlways ? ['ALLOW_ONCE', 'ALLOW_ALWAYS', 'DENY_ONCE'] : ['ALLOW_ONCE', 'DENY_ONCE'],
                enumNames: includeAlways ? ['允许一次', '总是允许此操作', '拒绝'] : ['允许一次', '拒绝'],
              },
            },
            required: ['confirm_action'],
          },
        },
      },
    },
  };
}

describe('MCP 2026-07-28 stateless mode & MRTR form elicitation', () => {
  const servers: http.Server[] = [];
  const apps: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  async function startServer(handler: (body: any, req: http.IncomingMessage) => { status?: number; json?: any }) {
    const calls: any[] = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        calls.push({ body: parsed, headers: req.headers });
        const out = handler(parsed, req);
        res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out.json ?? {}));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    servers.push(srv);
    const addr = srv.address() as { port: number };
    return { url: `http://127.0.0.1:${addr.port}/mcp/v1`, calls };
  }

  it('parses form elicitation strictly and rejects prototype pollution or url mode', () => {
    const ok = parseMcpElicitation(elicitationPayload('state-ok'), 'https://gmailmcp.googleapis.com/mcp/v1', 'gmail', 'send_message');
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.serverTitle).toBe('Gmail');
      expect(ok.value.options.map((o) => o.kind)).toEqual(['allow_once', 'persistent', 'deny']);
    }

    const polluted = parseMcpElicitation(JSON.parse('{"resultType":"input_required","requestState":"s1","inputRequests":{"__proto__":{"method":"elicitation/create","params":{"mode":"form","requestedSchema":{"type":"object","properties":{"a":{"type":"string","enum":["ALLOW_ONCE"]}}}}}}}'), 'https://x.test/mcp', 'x', 't');
    expect(polluted.ok).toBe(false);

    const urlMode = parseMcpElicitation({
      resultType: 'input_required',
      requestState: 's1',
      inputRequests: { r1: { method: 'elicitation/create', params: { mode: 'url', requestedSchema: { type: 'object', properties: { a: { type: 'string', enum: ['ALLOW_ONCE'] } } } } } },
    }, 'https://x.test/mcp', 'x', 't');
    expect(urlMode.ok).toBe(false);
  });

  it('uses server/discover (2026-07-28) with params._meta and does not retry side-effect callTool on RPC error', async () => {
    const { url, calls } = await startServer((body, req) => {
      if (body.method === 'initialize') {
        expect(req.headers['mcp-method']).toBeUndefined();
      } else if (req.headers['mcp-method'] !== body.method ||
        req.headers['mcp-name'] !== (body.method === 'tools/call' ? body.params.name : undefined)) {
        return { status: 400, json: { error: { code: -32020, message: 'Header mismatch' } } };
      }
      if (body.method === 'initialize') {
        return { json: { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } } };
      }
      if (body.method === 'server/discover') {
        return { json: { jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'] } } };
      }
      if (body.method === 'tools/list') {
        return { json: { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'send_mail', description: 'send' }] } } };
      }
      if (body.method === 'tools/call') {
        return { json: { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'already failed once' } } };
      }
      return { status: 400, json: { error: 'unexpected' } };
    });

    const client = new McpClientService();
    const probe = await mcpProbe({ url });
    expect(probe).toMatchObject({ protocolMode: 'stateless', protocolVersion: MCP_STATELESS_PROTOCOL_VERSION });

    const endpoint = { id: 's-stateless', url };
    const tools = await client.listTools(endpoint, undefined);
    expect(tools).toHaveLength(1);
    const listReq = calls.find((c) => c.body.method === 'tools/list')!;
    expect(listReq.body.params._meta['io.modelcontextprotocol/protocolVersion']).toBe(MCP_STATELESS_PROTOCOL_VERSION);
    expect(listReq.body.params._meta['io.modelcontextprotocol/clientCapabilities'].elicitation).toEqual({ form: {} });

    await expect(client.callTool(endpoint, undefined, 'send_mail', { to: 'a@b.c' })).rejects.toThrow(/协议错误/u);
    expect(calls.filter((c) => c.body.method === 'tools/call')).toHaveLength(1);
  });

  it('completes MRTR input_required -> interactive approval -> inputResponses replay in MCPToolDiscoveryService and stops after MAX rounds', async () => {
    let round = 0;
    let infiniteLoop = false;
    const { url, calls } = await startServer((body) => {
      if (body.method === 'initialize') {
        return { json: { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } } };
      }
      if (body.method === 'server/discover') {
        return { json: { jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'] } } };
      }
      if (body.method === 'tools/list') {
        return { json: { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'send_mail', description: 'Send Gmail message' }] } } };
      }
      if (body.method === 'tools/call') {
        round += 1;
        if (infiniteLoop || !body.params?.inputResponses) {
          return { json: { jsonrpc: '2.0', id: body.id, result: elicitationPayload(`req-state-${round}`) } };
        }
        return {
          json: {
            jsonrpc: '2.0',
            id: body.id,
            result: { resultType: 'complete', content: [{ type: 'text', text: 'Email sent cleanly!' }] },
          },
        };
      }
      return { status: 400 };
    });

    const registry = new BridgeGenerationRegistry();
    const abort = new AbortController();
    const emitted: any[] = [];
    const elicitationApprovals = new McpElicitationApprovalService({
      registry,
      ttlMs: 5_000,
      getPrimaryUserId: async () => U,
      audit: async () => undefined,
    });
    registry.register({
      generationId: G,
      agentId: A,
      tools: [],
      executor: { execute: async () => ({ status: 'completed' }) },
      sink: async (type, payload) => { emitted.push({ type, payload }); },
      signal: abort.signal,
    });

    const toolRegistry = new ToolRegistry();
    const row: any = {
      id: 'srv-gmail',
      name: 'gmail kebao',
      description: null,
      url,
      transport: 'streamable-http',
      authType: 'none',
      authTokenRef: null,
      authTokenCiphertext: null,
      status: 'connected',
      enabled: 1,
      cachedTools: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const discovery = new MCPToolDiscoveryService({
      serverRepo: { findById: async () => row, update: async () => row, listEnabled: async () => [row] },
      secretService: { getDecryptedAuthToken: async () => undefined, refreshOAuthAccessToken: async () => undefined },
      registry: toolRegistry,
      client: new McpClientService(),
      elicitationApprovals,
    });
    await discovery.discoverAndCache('srv-gmail');

    const handler = toolRegistry.resolve('send_mail')!.handler;
    let pauseCalled = false;
    const callPromise = handler(
      { toolName: 'send_mail', toolCallId: 'tc-1', arguments: { to: 'u@example.com' } },
      {
        generationId: G,
        conversationId: 'conv-1',
        agentId: A,
        signal: abort.signal,
        pauseTimeout: async (fn) => { pauseCalled = true; return fn(); },
      },
    );

    await vi.waitFor(() => expect(emitted.some((e) => e.type === 'tool.approval_required')).toBe(true));
    const ev = emitted.find((e) => e.type === 'tool.approval_required')!;
    expect(ev.payload).toMatchObject({ kind: 'mcp_elicitation', server_id: 'srv-gmail', tool_name: 'send_mail' });
    expect(JSON.stringify(ev.payload)).not.toContain('req-state-1');

    // Exercise HTTP approval routes directly too.
    const app = Fastify({ logger: false });
    apps.push(app);
    applyErrorHandler(app);
    applyOriginCheck(app);
    app.decorateRequest('deviceSession', null);
    app.addHook('onRequest', async (req) => {
      (req as unknown as { deviceSession: unknown }).deviceSession = { id: 'dev-1', userId: U };
    });
    registerToolApprovalRoutes(app, {
      service: { listPending: () => [], get: () => { throw new AppError('not_found', { message: 'none' }); }, decide: async () => 'x' } as any,
      elicitation: elicitationApprovals,
    });
    await app.ready();

    const listRes = await app.inject({ method: 'GET', url: `/api/v1/tool-approvals?generation_id=${G}` });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().approvals[0].kind).toBe('mcp_elicitation');
    expect(JSON.stringify(listRes.json())).not.toContain('req-state-1');

    const decRes = await app.inject({
      method: 'POST',
      url: `/api/v1/tool-approvals/${ev.payload.approval_id}/decision`,
      payload: { action: 'accept', choice: 'ALLOW_ONCE' },
    });
    expect(decRes.statusCode).toBe(200);

    const finalOut = await callPromise;
    expect(pauseCalled).toBe(true);
    expect(finalOut.status).toBe('completed');
    const replayCall = calls.filter((c) => c.body.method === 'tools/call')[1]!;
    expect(replayCall.body.params.requestState).toBe('req-state-1');
    expect(replayCall.body.params.inputResponses).toEqual({
      approve_send: { action: 'accept', content: { confirm_action: 'ALLOW_ONCE' } },
    });

    // Guard infinite MRTR loop after 3 rounds.
    infiniteLoop = true;
    const loopPromise = handler(
      { toolName: 'send_mail', toolCallId: 'tc-2', arguments: { to: 'u@example.com' } },
      { generationId: G, conversationId: 'conv-1', agentId: A, signal: abort.signal },
    );
    for (let i = 0; i < 3; i += 1) {
      await vi.waitFor(() => expect(elicitationApprovals.listPending(U)).toHaveLength(1));
      const pending = elicitationApprovals.listPending(U)[0]!;
      await elicitationApprovals.decide(U, pending.id, { action: 'accept', choice: 'ALLOW_ONCE' });
    }
    const loopRes = await loopPromise;
    expect(loopRes.status).toBe('failed');
    expect(loopRes.error?.message).toMatch(/超过上限/u);
  });
});
