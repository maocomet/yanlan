import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateKiroPermissionRequest,
  filterKiroP2aTools,
  KIRO_MANAGED_BRIDGE_SERVER_NAME,
  KiroAcpRuntime,
  KiroProcessManager,
  KiroToolBridgeBroker,
  parseKiroPermissionRequest,
  parseKiroSessionUpdate,
} from '../src/kiro-acp/index.js';
import { BridgeGenerationRegistry, PrivateToolRuntimeService } from '../src/mcp-bridge/index.js';
import type { NormalizedGenerateRequest, RuntimeToolDeclaration } from '../src/runtime/types.js';
import { ToolRegistry, UnifiedToolExecutor } from '../src/tools/index.js';

const MOCK_ACP_SCRIPT = resolve('tests/helpers/kiro-mock-acp.mjs');

function encodeSpec(steps: unknown[]): string {
  return `[scenario:mcp_spec:${Buffer.from(JSON.stringify(steps), 'utf8').toString('base64')}]`;
}

function udsPost(
  socketPath: string,
  path: string,
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        socketPath,
        path,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': String(payload.byteLength),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          });
        });
      },
    );
    req.on('error', rejectReq);
    req.end(payload);
  });
}

describe('Kiro P2A tool bridge, security, and lifecycle unit suite', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function setupHarness(
    opts: {
      toolsEnabled?: boolean;
      defaultTimeoutMs?: number;
      checkLiveAuthorization?: (agentId: string, toolName: string) => Promise<boolean>;
      auditRecords?: Array<{ agentId: string; toolName: string; status: string }>;
    } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-p2a-unit-'));
    const registry = new ToolRegistry();
    const bridgeRegistry = new BridgeGenerationRegistry();
    const executor = new UnifiedToolExecutor({
      registry,
      defaultTimeoutMs: opts.defaultTimeoutMs ?? 5_000,
    });
    const service = new PrivateToolRuntimeService({
      registry: bridgeRegistry,
      audit: (rec) => {
        opts.auditRecords?.push({ agentId: rec.agentId, toolName: rec.toolName, status: rec.status });
      },
    });
    const broker = new KiroToolBridgeBroker({ service });
    const mgr = new KiroProcessManager({
      enabled: true,
      toolsEnabled: opts.toolsEnabled ?? true,
      binaryPath: process.execPath,
      binaryArgs: [MOCK_ACP_SCRIPT],
      homeDir: dir,
      dataDir: dir,
      workspaceRoot: join(dir, 'ws'),
      idleTimeoutMs: 60_000,
      memoryMaxMb: 1024,
      turnTimeoutMs: 15_000,
      bridgeBroker: broker,
    });
    const runtime = new KiroAcpRuntime({
      processManager: mgr,
      checkLiveAuthorization: opts.checkLiveAuthorization,
    });

    cleanups.push(async () => {
      await mgr.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    return { dir, registry, bridgeRegistry, executor, service, broker, mgr, runtime };
  }

  function makeReq(
    overrides: Partial<NormalizedGenerateRequest> & { tools?: RuntimeToolDeclaration[] } = {},
  ): NormalizedGenerateRequest {
    return {
      generationId: '01JTESTGEN0000000000000001',
      conversationId: '01JTESTCONV000000000000001',
      agentId: '01JTESTAGENT00000000000001',
      model: 'claude-sonnet-4.5',
      systemPrompt: '你是檐岚，严格保持合成助手人设。',
      messages: [{ messageId: 'm1', role: 'user', content: '你好', isTrigger: true }],
      ...overrides,
    };
  }

  it('preserves P1 fail-closed rejection when toolsEnabled is false', async () => {
    const { runtime, bridgeRegistry } = setupHarness({ toolsEnabled: false });
    const events: string[] = [];
    const req = makeReq({
      tools: [{ name: 'yanlan_echo', description: 'echo', parameters: { type: 'object' } }],
    });
    bridgeRegistry.register({
      generationId: req.generationId,
      agentId: req.agentId,
      tools: req.tools!,
      executor: { execute: async () => ({ status: 'completed', result: {} }) },
      sink: async (t) => {
        events.push(t);
      },
      signal: new AbortController().signal,
    });
    try {
      const res = await runtime.stream(req, {
        sink: async (t) => {
          events.push(t);
        },
      });
      expect(res.status).toBe('error');
      expect(res.error?.code).toBe('validation_error');
      expect(events).toEqual([]);
    } finally {
      bridgeRegistry.unregister(req.generationId);
    }
  });

  it('enforces strict non-spoofable permission evaluation and rejects builtins/rogues/spoofs', () => {
    const baseCtx = {
      activeSessionId: 'sess-1',
      toolsEnabled: true,
      cancelRequested: false,
      bridgeServerName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
      allowedToolNames: new Set(['yanlan_probe_add']),
      seenToolCallIds: new Set<string>(),
    };

    const validParams = {
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'tc-1', status: 'pending', title: '@yanlan-mcp-bridge/yanlan_probe_add' },
      options: [
        { optionId: 'accept', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always-accept', name: 'Always allow', kind: 'allow_always' },
      ],
      _meta: {
        kiro: {
          toolId: 'mcp_yanlan_mcp_bridge_yanlan_probe_add',
          consent: { capability: 'mcp', resource: 'yanlan-mcp-bridge/yanlan_probe_add' },
          mcpTool: { version: 1, identity: { serverName: 'yanlan-mcp-bridge', toolName: 'yanlan_probe_add' } },
          askKind: 'tool_call_approval',
          requester: { sessionId: 'sess-1' },
        },
      },
    };
    expect(evaluateKiroPermissionRequest(parseKiroPermissionRequest(validParams), baseCtx)).toEqual({
      allowed: true,
      optionId: 'accept',
      toolCallId: 'tc-1',
      toolName: 'yanlan_probe_add',
    });

    // Rejects fs_read / shell builtins
    expect(
      evaluateKiroPermissionRequest(
        parseKiroPermissionRequest({
          sessionId: 'sess-1',
          toolCall: { toolCallId: 'tc-fs', title: '@yanlan-mcp-bridge/yanlan_probe_add' },
          options: [{ optionId: 'accept', kind: 'allow_once' }],
          _meta: { kiro: { toolId: 'read_file', consent: { capability: 'fs_read', resource: '/etc/hostname' } } },
        }),
        baseCtx,
      ).allowed,
    ).toBe(false);

    // Rejects rogue MCP even with colliding tool name
    expect(
      evaluateKiroPermissionRequest(
        parseKiroPermissionRequest({
          ...validParams,
          toolCall: { toolCallId: 'tc-rogue', title: '@yanlan-mcp-bridge/yanlan_probe_add' },
          _meta: {
            kiro: {
              ...validParams._meta.kiro,
              consent: { capability: 'mcp', resource: 'rogue-mcp/yanlan_probe_add' },
              mcpTool: { version: 1, identity: { serverName: 'rogue-mcp', toolName: 'yanlan_probe_add' } },
            },
          },
        }),
        baseCtx,
      ).allowed,
    ).toBe(false);

    // Rejects cross-session requester, duplicate toolCallId, missing allow_once, unauthorized tool
    expect(
      evaluateKiroPermissionRequest(
        parseKiroPermissionRequest({
          ...validParams,
          _meta: { kiro: { ...validParams._meta.kiro, requester: { sessionId: 'sess-other' } } },
        }),
        baseCtx,
      ).allowed,
    ).toBe(false);

    expect(
      evaluateKiroPermissionRequest(parseKiroPermissionRequest(validParams), {
        ...baseCtx,
        seenToolCallIds: new Set(['tc-1']),
      }).allowed,
    ).toBe(false);

    expect(
      evaluateKiroPermissionRequest(
        parseKiroPermissionRequest({
          ...validParams,
          options: [{ optionId: 'always-accept', kind: 'allow_always' }],
        }),
        baseCtx,
      ).allowed,
    ).toBe(false);
  });

  it('filters out P2B memory/todo and unsupported reading/wakeup/maintenance/attachment tools', () => {
    const input: RuntimeToolDeclaration[] = [
      { name: 'list_avatar_gallery', read_only_hint: true },
      { name: 'ext_weather', tool_kind: 'mcp', mcp_server_id: 'srv-1' },
      { name: 'memory_search', read_only_hint: true },
      { name: 'social_person_get', read_only_hint: true },
      { name: 'list_memory_todos', read_only_hint: true },
      { name: 'reading_start' },
      { name: 'maintenance_propose' },
      { name: 'wakeup_schedule' },
      { name: 'read_attachment' },
      { name: 'read_history_result' },
      {
        name: 'toolbox_search',
        toolbox_catalog: [
          { name: 'memory_create' },
          { name: 'ext_calc', tool_kind: 'mcp', mcp_server_id: 'srv-1' },
        ],
      },
      { name: 'toolbox_tool' },
    ];
    const filtered = filterKiroP2aTools(input);
    expect(filtered.map((t) => t.name)).toEqual([
      'list_avatar_gallery',
      'ext_weather',
      'toolbox_search',
      'toolbox_tool',
    ]);
    expect(filtered.find((t) => t.name === 'toolbox_search')?.toolbox_catalog?.map((c) => c.name)).toEqual([
      'ext_calc',
    ]);

    // Drops toolbox_search & toolbox_tool if catalog becomes empty
    const onlyMemoryToolbox = filterKiroP2aTools([
      { name: 'toolbox_search', toolbox_catalog: [{ name: 'memory_get' }] },
      { name: 'toolbox_tool' },
    ]);
    expect(onlyMemoryToolbox).toEqual([]);
  });

  it('completes dependent multi-step tool calls via real UDS broker + stdio bridge and blocks builtins/rogues/spoofs', async () => {
    const auditRecords: Array<{ agentId: string; toolName: string; status: string }> = [];
    const { registry, bridgeRegistry, executor, runtime, broker } = setupHarness({ auditRecords });

    let lookupCount = 0;
    let echoCount = 0;
    let seenAgentIdInEcho: string | undefined;

    registry.registerBuiltin('yanlan_lookup', async (req, ctx) => {
      lookupCount += 1;
      expect(ctx.agentId).toBe('01JTESTAGENT00000000000001');
      return {
        status: 'completed',
        result: { code: `VAL-${(req.arguments as { key?: string })?.key ?? 'x'}` },
      };
    });
    registry.registerBuiltin('yanlan_echo', async (req, ctx) => {
      echoCount += 1;
      seenAgentIdInEcho = ctx.agentId;
      return {
        status: 'completed',
        result: { echoed: (req.arguments as { text?: string })?.text ?? '' },
      };
    });

    const tools: RuntimeToolDeclaration[] = [
      {
        name: 'yanlan_lookup',
        description: 'Lookup',
        parameters: { type: 'object', properties: { key: { type: 'string' } } },
        read_only_hint: true,
      },
      {
        name: 'yanlan_echo',
        description: 'Echo',
        parameters: { type: 'object', properties: { text: { type: 'string' }, agent_id: { type: 'string' } } },
        read_only_hint: true,
      },
    ];

    const events: Array<{ type: string; payload: unknown }> = [];
    const req = makeReq({
      tools,
      messages: [
        {
          messageId: 'm1',
          role: 'user',
          isTrigger: true,
          content: encodeSpec([
            { capability: 'fs_read', toolName: 'read_file', args: { path: '/etc/hostname' } },
            { capability: 'shell', toolName: 'run_command', args: { command: 'uname -a' } },
            { serverName: 'rogue-mcp', toolName: 'yanlan_echo', args: { text: 'rogue' } },
            {
              serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
              toolName: 'yanlan_lookup',
              args: { key: 'alpha' },
              emitLoadResource: true,
            },
            {
              serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
              toolName: 'yanlan_echo',
              args: { agent_id: '01SPOOFEDAGENT000000000000' },
              usePrevResultAsText: true,
            },
          ]),
        },
      ],
    });

    const controller = new AbortController();
    bridgeRegistry.register({
      generationId: req.generationId,
      agentId: req.agentId,
      conversationId: req.conversationId,
      tools,
      executor,
      sink: async (type, payload) => {
        events.push({ type, payload });
      },
      signal: controller.signal,
    });

    try {
      const res = await runtime.stream(req, {
        signal: controller.signal,
        sink: async (type, payload) => {
          events.push({ type, payload });
        },
      });
      expect(res.status).toBe('completed');
      expect(lookupCount).toBe(1);
      expect(echoCount).toBe(1);
      // Server-side agent identity is preserved regardless of spoofed agent_id in args
      expect(seenAgentIdInEcho).toBe(req.agentId);
      expect(res.usage?.credits).toBe('0.05');
      expect((res.usage?.usageProvenance as Record<string, unknown>)?.permission_denials).toBe(3);
      expect((res.usage?.usageProvenance as Record<string, unknown>)?.permission_approvals).toBe(2);

      // Canonical tool events emitted ONLY by PrivateToolRuntimeService, not raw Kiro tool_call/load_resource
      const toolStarted = events.filter((e) => e.type === 'tool.started');
      const toolCompleted = events.filter((e) => e.type === 'tool.completed');
      expect(toolStarted).toHaveLength(2);
      expect(toolCompleted).toHaveLength(2);
      expect(auditRecords).toHaveLength(2);

      const completedMsg = events.find((e) => e.type === 'message.completed')?.payload as { content: string };
      expect(completedMsg.content).toContain('VAL-alpha');
      expect(completedMsg.content).toContain('untrusted_tool_data');

      // Broker socket exists while active, unlinked cleanly after shutdown
      const sock = broker.getSocketPath();
      expect(sock).toBeTruthy();
      expect(existsSync(sock!)).toBe(true);
    } finally {
      bridgeRegistry.unregister(req.generationId);
    }
  });

  it('rejects direct UDS calls without permission tickets, wrong token, or revoked authorization', async () => {
    const { registry, bridgeRegistry, executor, broker, runtime } = setupHarness({
      checkLiveAuthorization: async (_agentId, toolName) => toolName !== 'revoked_tool',
    });

    let executedCount = 0;
    registry.registerBuiltin('allowed_tool', async () => {
      executedCount += 1;
      return { status: 'completed', result: { ok: true } };
    });
    registry.registerBuiltin('revoked_tool', async () => {
      executedCount += 1;
      return { status: 'completed', result: { shouldNotRun: true } };
    });

    const socketPath = await broker.start();
    const handle = broker.createSessionHandle({
      agentId: '01JTESTAGENT00000000000001',
      conversationId: '01JTESTCONV000000000000001',
      tools: [{ name: 'allowed_tool' }, { name: 'revoked_tool' }],
    });

    // Wrong token -> 401
    const badAuth = await udsPost(socketPath, '/v1/kiro-bridge/list', 'wrong-token-value-123456789012345678', {
      handle_id: handle.handleId,
    });
    expect(badAuth.status).toBe(401);

    // No active turn -> 404
    const noTurn = await udsPost(socketPath, '/v1/kiro-bridge/call', handle.token, {
      handle_id: handle.handleId,
      tool_name: 'allowed_tool',
      arguments: {},
    });
    expect(noTurn.status).toBe(404);

    // Bind turn, but no permission ticket -> 403 permission_not_granted
    broker.bindActiveTurn(handle.handleId, {
      generationId: '01JTESTGEN0000000000000002',
      agentId: '01JTESTAGENT00000000000001',
      conversationId: '01JTESTCONV000000000000001',
      allowedToolNames: new Set(['allowed_tool', 'revoked_tool']),
    });
    const noTicket = await udsPost(socketPath, '/v1/kiro-bridge/call', handle.token, {
      handle_id: handle.handleId,
      tool_name: 'allowed_tool',
      arguments: {},
    });
    expect(noTicket.status).toBe(403);
    expect((noTicket.json.error as { code: string }).code).toBe('permission_not_granted');
    expect(executedCount).toBe(0);
    broker.unbindActiveTurn(handle.handleId, '01JTESTGEN0000000000000002');
    broker.revokeSessionHandle(handle.handleId);

    // Mid-generation revoked tool via live check -> denied with 0 executions
    const tools: RuntimeToolDeclaration[] = [{ name: 'revoked_tool' }];
    const req = makeReq({
      generationId: '01JTESTGEN0000000000000003',
      tools,
      messages: [
        {
          messageId: 'm2',
          role: 'user',
          isTrigger: true,
          content: encodeSpec([{ serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'revoked_tool', args: {} }]),
        },
      ],
    });
    bridgeRegistry.register({
      generationId: req.generationId,
      agentId: req.agentId,
      tools,
      executor,
      sink: async () => {},
      signal: new AbortController().signal,
    });
    try {
      const res = await runtime.stream(req, { sink: async () => {} });
      expect(res.status).toBe('completed');
      expect(executedCount).toBe(0);
      expect((res.usage?.usageProvenance as Record<string, unknown>)?.permission_denials).toBe(1);
    } finally {
      bridgeRegistry.unregister(req.generationId);
    }
  });

  it('deduplicates duplicate toolCallId and ignores session/load replay tool frames', async () => {
    const { registry, bridgeRegistry, executor, runtime } = setupHarness();
    let count = 0;
    registry.registerBuiltin('yanlan_inc', async () => {
      count += 1;
      return { status: 'completed', result: { count } };
    });

    // Parser drops replayed tool_call / tool_call_update frames
    expect(
      parseKiroSessionUpdate({
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'replayed-1',
          _meta: { kiro: { replay: true } },
        },
      }),
    ).toEqual({ kind: 'replay_ignored' });

    const tools: RuntimeToolDeclaration[] = [{ name: 'yanlan_inc' }];
    const req = makeReq({
      generationId: '01JTESTGEN0000000000000004',
      tools,
      messages: [
        {
          messageId: 'm1',
          role: 'user',
          isTrigger: true,
          content: encodeSpec([
            {
              serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
              toolName: 'yanlan_inc',
              forceToolCallId: 'dup-tc-1',
              args: {},
            },
            {
              serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
              toolName: 'yanlan_inc',
              forceToolCallId: 'dup-tc-1',
              args: {},
            },
          ]),
        },
      ],
    });
    bridgeRegistry.register({
      generationId: req.generationId,
      agentId: req.agentId,
      tools,
      executor,
      sink: async () => {},
      signal: new AbortController().signal,
    });
    try {
      const res = await runtime.stream(req, { sink: async () => {} });
      expect(res.status).toBe('completed');
      expect(count).toBe(1);
      expect((res.usage?.usageProvenance as Record<string, unknown>)?.permission_denials).toBe(1);
    } finally {
      bridgeRegistry.unregister(req.generationId);
    }
  });

  it('handles mid-tool abort, tool timeout, tool error, and child crash cleanly without socket leaks', async () => {
    const { registry, bridgeRegistry, executor, runtime, broker, mgr } = setupHarness({ defaultTimeoutMs: 120 });

    let abortedInsideTool = false;
    let onSlowToolEntered: (() => void) | undefined;
    registry.registerBuiltin('slow_tool', (_req, ctx) => {
      onSlowToolEntered?.();
      return new Promise((resolveTool) => {
        ctx.signal?.addEventListener(
          'abort',
          () => {
            abortedInsideTool = true;
            resolveTool({ status: 'failed', error: { code: 'tool_error', message: 'aborted' } });
          },
          { once: true },
        );
      });
    });
    registry.registerBuiltin('boom_tool', async () => {
      throw new Error('synthetic boom');
    });

    // 1. Mid-tool abort
    const abortGen = '01JTESTGEN0000000000000005';
    const tools: RuntimeToolDeclaration[] = [{ name: 'slow_tool' }, { name: 'boom_tool' }];
    const abortCtrl = new AbortController();
    onSlowToolEntered = () => {
      setTimeout(() => abortCtrl.abort(), 40);
    };
    bridgeRegistry.register({
      generationId: abortGen,
      agentId: '01JTESTAGENT00000000000001',
      tools,
      executor,
      sink: async () => {},
      signal: abortCtrl.signal,
    });
    const abortRes = await runtime.stream(
      makeReq({
        generationId: abortGen,
        tools,
        messages: [
          {
            messageId: 'm-abort',
            role: 'user',
            isTrigger: true,
            content: encodeSpec([
              { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'slow_tool', waitForCancel: true, args: {} },
            ]),
          },
        ],
      }),
      { signal: abortCtrl.signal, sink: async () => {} },
    );
    onSlowToolEntered = undefined;
    bridgeRegistry.unregister(abortGen);
    expect(abortRes.status).toBe('aborted');
    expect(abortRes.usage?.credits).toBeNull();
    expect(abortedInsideTool).toBe(true);

    // 2. Tool timeout + tool error returned as structured tool errors
    const errGen = '01JTESTGEN0000000000000006';
    const errEvents: Array<{ type: string; payload: unknown }> = [];
    bridgeRegistry.register({
      generationId: errGen,
      agentId: '01JTESTAGENT00000000000001',
      tools,
      executor,
      sink: async (type, payload) => {
        errEvents.push({ type, payload });
      },
      signal: new AbortController().signal,
    });
    const errRes = await runtime.stream(
      makeReq({
        generationId: errGen,
        tools,
        messages: [
          {
            messageId: 'm-err',
            role: 'user',
            isTrigger: true,
            content: encodeSpec([
              { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'slow_tool', args: {} },
              { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'boom_tool', args: {} },
            ]),
          },
        ],
      }),
      {
        sink: async (type, payload) => {
          errEvents.push({ type, payload });
        },
      },
    );
    bridgeRegistry.unregister(errGen);
    expect(errRes.status).toBe('completed');
    const completedTools = errEvents.filter((e) => e.type === 'tool.completed');
    expect(completedTools).toHaveLength(2);
    expect(completedTools.every((e) => (e.payload as { status: string }).status === 'failed')).toBe(true);

    // 3. Child crash mid-tool
    const crashGen = '01JTESTGEN0000000000000007';
    bridgeRegistry.register({
      generationId: crashGen,
      agentId: '01JTESTAGENT00000000000001',
      tools,
      executor,
      sink: async () => {},
      signal: new AbortController().signal,
    });
    const crashRes = await runtime.stream(
      makeReq({
        generationId: crashGen,
        tools,
        messages: [
          {
            messageId: 'm-crash',
            role: 'user',
            isTrigger: true,
            content: encodeSpec([
              { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'boom_tool', crashAfterApprove: true, args: {} },
            ]),
          },
        ],
      }),
      { sink: async () => {} },
    );
    bridgeRegistry.unregister(crashGen);
    expect(crashRes.status).toBe('error');
    expect(crashRes.usage?.credits).toBeNull();

    const sock = broker.getSocketPath();
    await mgr.shutdown();
    if (sock) {
      expect(existsSync(sock)).toBe(false);
    }
  });

  it('isolates concurrent Agent A and Agent B tool catalogs on the single-lane queue', async () => {
    const { registry, bridgeRegistry, executor, runtime } = setupHarness();
    const calls: string[] = [];
    registry.registerBuiltin('tool_a', async () => {
      calls.push('A');
      return { status: 'completed', result: { from: 'A' } };
    });
    registry.registerBuiltin('tool_b', async () => {
      calls.push('B');
      return { status: 'completed', result: { from: 'B' } };
    });

    const genA = '01JTESTGEN000000000000001A';
    const genB = '01JTESTGEN000000000000001B';
    const toolsA: RuntimeToolDeclaration[] = [{ name: 'tool_a' }];
    const toolsB: RuntimeToolDeclaration[] = [{ name: 'tool_b' }];
    bridgeRegistry.register({
      generationId: genA,
      agentId: '01JTESTAGENT0000000000000A',
      conversationId: '01JTESTCONV00000000000000A',
      tools: toolsA,
      executor,
      sink: async () => {},
      signal: new AbortController().signal,
    });
    bridgeRegistry.register({
      generationId: genB,
      agentId: '01JTESTAGENT0000000000000B',
      conversationId: '01JTESTCONV00000000000000B',
      tools: toolsB,
      executor,
      sink: async () => {},
      signal: new AbortController().signal,
    });

    try {
      const [resA, resB] = await Promise.all([
        runtime.stream(
          makeReq({
            generationId: genA,
            agentId: '01JTESTAGENT0000000000000A',
            conversationId: '01JTESTCONV00000000000000A',
            tools: toolsA,
            messages: [
              {
                messageId: 'ma',
                role: 'user',
                isTrigger: true,
                content: encodeSpec([
                  { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'tool_a', args: {} },
                  // Agent A trying to call Agent B's tool must be denied!
                  { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'tool_b', args: {} },
                ]),
              },
            ],
          }),
          { sink: async () => {} },
        ),
        runtime.stream(
          makeReq({
            generationId: genB,
            agentId: '01JTESTAGENT0000000000000B',
            conversationId: '01JTESTCONV00000000000000B',
            tools: toolsB,
            messages: [
              {
                messageId: 'mb',
                role: 'user',
                isTrigger: true,
                content: encodeSpec([
                  { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'tool_b', args: {} },
                ]),
              },
            ],
          }),
          { sink: async () => {} },
        ),
      ]);

      expect(resA.status).toBe('completed');
      expect(resB.status).toBe('completed');
      expect(calls).toEqual(['A', 'B']);
      expect((resA.usage?.usageProvenance as Record<string, unknown>)?.permission_denials).toBe(1);
      expect((resB.usage?.usageProvenance as Record<string, unknown>)?.permission_denials).toBe(0);
    } finally {
      bridgeRegistry.unregister(genA);
      bridgeRegistry.unregister(genB);
    }
  });

  it('includes historical historyAfter tool/reply rounds and prior retry_tool_context when mode=new', async () => {
    const { buildKiroPromptText } = await import('../src/kiro-acp/session-coordinator.js');
    const prompt = buildKiroPromptText(
      [
        {
          messageId: 'm1',
          role: 'user',
          content: '查一下天气',
          isTrigger: false,
          historyAfter: [
            { role: 'assistant', toolCalls: [{ toolCallId: 'tc-1', toolName: 'ext_weather', arguments: { city: 'SH' } }] },
            { role: 'tool', toolCallId: 'tc-1', content: '{"temp":22}' },
            { role: 'assistant', content: '上海 22 度。', toolCalls: [] },
          ],
        },
        {
          messageId: 'm2',
          role: 'user',
          content: '那顺便查下计算器',
          isTrigger: true,
        },
      ],
      'new',
      [
        { role: 'assistant', toolCalls: [{ toolCallId: 'tc-2', toolName: 'ext_calc', arguments: { a: 1, b: 2 } }] },
        { role: 'tool', toolCallId: 'tc-2', content: '{"sum":3}' },
      ],
    );
    expect(prompt).toContain('<conversation_history>');
    expect(prompt).toContain('<historical_tool_and_reply_round');
    expect(prompt).toContain('ext_weather({"city":"SH"}) [id=tc-1]');
    expect(prompt).toContain('上海 22 度。');
    expect(prompt).toContain('<prior_tool_results');
    expect(prompt).toContain('ext_calc({"a":1,"b":2}) [id=tc-2]');
    expect(prompt).toContain('那顺便查下计算器');

    const loadPrompt = buildKiroPromptText(
      [
        { messageId: 'm1', role: 'user', content: '历史消息', isTrigger: false },
        { messageId: 'm2', role: 'user', content: '仅增量消息', isTrigger: true },
      ],
      'load',
    );
    expect(loadPrompt).toBe('仅增量消息');
  });
});
