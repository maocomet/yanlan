import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentWorkspaceDir,
  filterKiroTools,
  hashToolArguments,
  isKiroAllowedToolName,
  KIRO_MANAGED_BRIDGE_SERVER_NAME,
  KiroAcpRuntime,
  KiroProcessManager,
  KiroToolBridgeBroker,
  planKiroSession,
} from '../src/kiro-acp/index.js';
import { MEMORY_TOOL_NAMES } from '../src/managed-memory/declarations.js';
import { TODO_TOOL_NAMES } from '../src/memory-checkup/tools.js';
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

describe('Kiro P2B Phase 1A security, ticket correlation, dynamic toolbox, and steering isolation', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function setupHarness(
    opts: {
      toolsEnabled?: boolean;
      memoryEnabled?: boolean;
      checkLiveAuthorization?: (agentId: string, toolName: string, args?: unknown) => Promise<boolean>;
    } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-p2b-sec-'));
    const registry = new ToolRegistry();
    const bridgeRegistry = new BridgeGenerationRegistry();
    const executor = new UnifiedToolExecutor({ registry, defaultTimeoutMs: 5_000 });
    const service = new PrivateToolRuntimeService({ registry: bridgeRegistry });
    const broker = new KiroToolBridgeBroker({ service });
    const mgr = new KiroProcessManager({
      enabled: true,
      toolsEnabled: opts.toolsEnabled ?? true,
      memoryEnabled: opts.memoryEnabled ?? true,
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
      generationId: '01JP2BGEN00000000000000001',
      conversationId: '01JP2BCONV0000000000000001',
      agentId: '01JP2BAGENT000000000000001',
      model: 'claude-sonnet-4.5',
      systemPrompt: '你是檐岚。',
      messages: [{ messageId: 'm1', role: 'user', content: '你好', isTrigger: true }],
      ...overrides,
    };
  }

  it('binds tickets to canonical arguments + toolCallId, supports out-of-order parallel distinct-arg calls, and rejects ambiguous/tampered/missing-input calls', async () => {
    const { registry, bridgeRegistry, executor, runtime, broker } = setupHarness();
    const executed: Array<{ callId: string; args: unknown }> = [];
    registry.registerBuiltin('yanlan_add', async (req, ctx) => {
      const args = (req.arguments ?? {}) as { a?: number; b?: number };
      executed.push({ callId: ctx.toolCallId, args });
      return { status: 'completed', result: { sum: Number(args.a ?? 0) + Number(args.b ?? 0) } };
    });

    const tools: RuntimeToolDeclaration[] = [
      {
        name: 'yanlan_add',
        description: 'Add two ints',
        parameters: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } } },
        read_only_hint: true,
      },
    ];

    // 1. Out-of-order parallel distinct-arg calls + 1 tampered-arg call + 1 missing-rawInput call
    const req1 = makeReq({
      generationId: '01JP2BGEN00000000000000011',
      tools,
      messages: [
        {
          messageId: 'm1',
          role: 'user',
          isTrigger: true,
          content: encodeSpec([
            {
              parallelGroup: 'par-1',
              forceToolCallId: 'tc-slow-first',
              toolName: 'yanlan_add',
              args: { a: 11, b: 22 },
              delayBeforeMcpCallMs: 80,
            },
            {
              parallelGroup: 'par-1',
              forceToolCallId: 'tc-fast-second',
              toolName: 'yanlan_add',
              args: { a: 33, b: 44 },
              delayBeforeMcpCallMs: 0,
            },
            {
              forceToolCallId: 'tc-tampered',
              toolName: 'yanlan_add',
              args: { a: 1, b: 2 },
              tamperCallArgs: { a: 999, b: 1 },
            },
            {
              forceToolCallId: 'tc-missing-raw',
              toolName: 'yanlan_add',
              args: { a: 7, b: 8 },
              omitPendingToolCallUpdate: true,
            },
          ]),
        },
      ],
    });

    const events1: Array<{ type: string; payload: unknown }> = [];
    bridgeRegistry.register({
      generationId: req1.generationId,
      agentId: req1.agentId,
      conversationId: req1.conversationId,
      tools,
      executor,
      sink: async (type, payload) => {
        events1.push({ type, payload });
      },
      signal: new AbortController().signal,
    });

    try {
      const res1 = await runtime.stream(req1, {
        sink: async (type, payload) => {
          events1.push({ type, payload });
        },
      });
      expect(res1.status).toBe('completed');
      // Only the 2 legitimate parallel calls executed; tampered + missing rawInput had zero executions!
      expect(executed).toHaveLength(2);
      expect(executed.map((e) => e.args)).toEqual([
        { a: 33, b: 44 },
        { a: 11, b: 22 },
      ]);

      // Verify each executed tool_call got its exact matching idempotencyKey (`kiro:<toolCallId>`)!
      const started = events1
        .filter((e) => e.type === 'tool.started')
        .map((e) => e.payload as { idempotency_key: string; arguments: { a: number } });
      expect(started).toEqual([
        expect.objectContaining({ idempotency_key: 'kiro:tc-fast-second', arguments: { a: 33, b: 44 } }),
        expect.objectContaining({ idempotency_key: 'kiro:tc-slow-first', arguments: { a: 11, b: 22 } }),
      ]);

      const completedMsg = events1.find((e) => e.type === 'message.completed')?.payload as { content: string };
      expect(completedMsg.content).toContain('permission_not_granted');
      expect((res1.usage?.usageProvenance as Record<string, unknown>)?.permission_denials).toBe(1);
    } finally {
      bridgeRegistry.unregister(req1.generationId);
    }

    // 2. Concurrent identical (toolName, args) in same parallel batch -> second ticket rejected cleanly
    executed.length = 0;
    const req2 = makeReq({
      generationId: '01JP2BGEN00000000000000012',
      tools,
      messages: [
        {
          messageId: 'm2',
          role: 'user',
          isTrigger: true,
          content: encodeSpec([
            { parallelGroup: 'par-dup', forceToolCallId: 'tc-dup-1', toolName: 'yanlan_add', args: { a: 5, b: 6 }, delayBeforeMcpCallMs: 50 },
            { parallelGroup: 'par-dup', forceToolCallId: 'tc-dup-2', toolName: 'yanlan_add', args: { a: 5, b: 6 }, delayBeforeMcpCallMs: 50 },
          ]),
        },
      ],
    });
    bridgeRegistry.register({
      generationId: req2.generationId,
      agentId: req2.agentId,
      conversationId: req2.conversationId,
      tools,
      executor,
      sink: async () => {},
      signal: new AbortController().signal,
    });
    try {
      const res2 = await runtime.stream(req2, { sink: async () => {} });
      expect(res2.status).toBe('completed');
      expect(executed).toHaveLength(1);
      expect((res2.usage?.usageProvenance as Record<string, unknown>)?.permission_denials).toBe(1);
    } finally {
      bridgeRegistry.unregister(req2.generationId);
    }

    // 3. Direct UDS broker ticket unit assertions (hash mismatch, session mismatch, late call after cancel)
    const sock = await broker.start();
    const handle = broker.createSessionHandle({
      agentId: 'agent-x',
      conversationId: 'conv-x',
      tools,
    });
    broker.bindActiveTurn(handle.handleId, {
      generationId: 'gen-x',
      agentId: 'agent-x',
      conversationId: 'conv-x',
      kiroSessionId: 'sess-x',
      allowedToolNames: new Set(['yanlan_add']),
    });
    const goodHash = hashToolArguments({ a: 1, b: 2 });
    expect(broker.recordPermissionApproval(handle.handleId, 'gen-x', 'tc-u1', 'yanlan_add', 'bad-hash', 'sess-x')).toBe(false);
    expect(broker.recordPermissionApproval(handle.handleId, 'gen-x', 'tc-u1', 'yanlan_add', goodHash, 'sess-wrong')).toBe(false);
    expect(broker.recordPermissionApproval(handle.handleId, 'gen-x', 'tc-u1', 'yanlan_add', goodHash, 'sess-x')).toBe(true);
    // Calling with wrong args -> rejected, ticket remains unconsumed for matching args unless aborted
    const badArgsCall = await udsPost(sock, '/v1/kiro-bridge/call', handle.token, {
      handle_id: handle.handleId,
      tool_name: 'yanlan_add',
      arguments: { a: 1, b: 999 },
    });
    expect(badArgsCall.status).toBe(403);
    expect((badArgsCall.json.error as { code: string }).code).toBe('permission_not_granted');
    // Abort active turn -> late call with exact matching args also rejected (409 generation_aborted)
    broker.abortActiveTurn('gen-x');
    const lateCall = await udsPost(sock, '/v1/kiro-bridge/call', handle.token, {
      handle_id: handle.handleId,
      tool_name: 'yanlan_add',
      arguments: { b: 2, a: 1 },
    });
    expect(lateCall.status).toBe(409);
    expect((lateCall.json.error as { code: string }).code).toBe('generation_aborted');
    broker.revokeSessionHandle(handle.handleId);
  });

  it('filters P2B memory/todo tools while keeping social/reading/wakeup/maintenance/attachment blocked and protecting toolbox_tool', async () => {
    const allTools: RuntimeToolDeclaration[] = [
      ...MEMORY_TOOL_NAMES.map((name) => ({ name, read_only_hint: name.endsWith('_search') || name.endsWith('_get') })),
      ...[...TODO_TOOL_NAMES].map((name) => ({ name, read_only_hint: name.startsWith('list_') || name.startsWith('get_') })),
      { name: 'reading_start' },
      { name: 'maintenance_propose' },
      { name: 'wakeup_schedule' },
      { name: 'read_attachment' },
      { name: 'read_history_result' },
      { name: 'ext_calc', tool_kind: 'mcp', mcp_server_id: 'srv-1' },
      {
        name: 'toolbox_search',
        toolbox_catalog: [
          { name: 'memory_create' },
          { name: 'social_person_get' },
          { name: 'reading_start' },
          { name: 'ext_calc', tool_kind: 'mcp', mcp_server_id: 'srv-1' },
        ],
      },
      { name: 'toolbox_tool' },
    ];

    const p2aFiltered = filterKiroTools(allTools, { memoryEnabled: false });
    expect(p2aFiltered.map((t) => t.name)).toEqual(['ext_calc', 'toolbox_search', 'toolbox_tool']);
    expect(p2aFiltered.find((t) => t.name === 'toolbox_search')?.toolbox_catalog?.map((c) => c.name)).toEqual(['ext_calc']);

    const p2bFiltered = filterKiroTools(allTools, { memoryEnabled: true });
    expect(p2bFiltered.some((t) => t.name === 'memory_create')).toBe(true);
    expect(p2bFiltered.some((t) => t.name === 'apply_memory_todo')).toBe(true);
    expect(p2bFiltered.some((t) => t.name.startsWith('social_'))).toBe(false);
    expect(p2bFiltered.some((t) => t.name.startsWith('reading_'))).toBe(false);
    expect(p2bFiltered.some((t) => t.name.startsWith('maintenance_'))).toBe(false);
    expect(p2bFiltered.some((t) => t.name.startsWith('wakeup_'))).toBe(false);
    expect(p2bFiltered.some((t) => t.name === 'read_attachment' || t.name === 'read_history_result')).toBe(false);
    expect(p2bFiltered.find((t) => t.name === 'toolbox_search')?.toolbox_catalog?.map((c) => c.name)).toEqual([
      'memory_create',
      'ext_calc',
    ]);

    // Never expose orphan toolbox_tool without non-empty toolbox_catalog
    expect(filterKiroTools([{ name: 'toolbox_tool' }], { memoryEnabled: true })).toEqual([]);
    expect(isKiroAllowedToolName('memory_unknown_future_tool', { memoryEnabled: true })).toBe(false);
  });

  it('enforces live dynamic toolbox target checks and zero side effects when target is blocked or revoked', async () => {
    let executed = 0;
    const { registry, bridgeRegistry, executor, runtime } = setupHarness({
      checkLiveAuthorization: async (_agentId, toolName, args) => {
        if (toolName === 'toolbox_tool') {
          const rec = (args ?? {}) as { tool_id?: string };
          return rec.tool_id === 'memory_create';
        }
        return toolName === 'toolbox_search' || toolName === 'toolbox_tool';
      },
    });

    registry.registerBuiltin('toolbox_tool', async (req) => {
      executed += 1;
      return { status: 'completed', result: { invoked: (req.arguments as { tool_id?: string })?.tool_id } };
    });

    const tools: RuntimeToolDeclaration[] = [
      {
        name: 'toolbox_search',
        toolbox_catalog: [{ name: 'memory_create' }],
      },
      { name: 'toolbox_tool' },
    ];

    const req = makeReq({
      generationId: '01JP2BGEN00000000000000013',
      tools,
      messages: [
        {
          messageId: 'm-tb',
          role: 'user',
          isTrigger: true,
          content: encodeSpec([
            {
              serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
              toolName: 'toolbox_tool',
              args: { action: 'execute', tool_id: 'social_person_get', version: '0'.repeat(64), arguments: {} },
            },
            {
              serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
              toolName: 'toolbox_tool',
              args: { action: 'execute', tool_id: 'toolbox_tool', version: '0'.repeat(64), arguments: {} },
            },
            {
              serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
              toolName: 'toolbox_tool',
              args: { action: 'execute', tool_id: 'memory_create', version: '0'.repeat(64), arguments: { title: 't' } },
            },
          ]),
        },
      ],
    });
    bridgeRegistry.register({
      generationId: req.generationId,
      agentId: req.agentId,
      conversationId: req.conversationId,
      tools,
      executor,
      sink: async () => {},
      signal: new AbortController().signal,
    });

    try {
      const res = await runtime.stream(req, { sink: async () => {} });
      expect(res.status).toBe('completed');
      expect(executed).toBe(1);
      expect((res.usage?.usageProvenance as Record<string, unknown>)?.permission_denials).toBe(2);
      expect((res.usage?.usageProvenance as Record<string, unknown>)?.permission_approvals).toBe(1);
    } finally {
      bridgeRegistry.unregister(req.generationId);
    }
  });

  it('isolates per-conversation steering workspaces with 0700/0600 permissions and defers writes until lane execution', async () => {
    const { dir, runtime } = setupHarness();
    const wsRoot = join(dir, 'ws');

    // Planning does NOT write steering files on disk (queued/cancelled generations cannot clobber active steering).
    const planA = planKiroSession({
      binding: undefined,
      workspaceRoot: wsRoot,
      agentId: 'agent-same',
      conversationId: 'conv-1',
      model: 'claude-sonnet-4.5',
      systemPrompt: 'Persona A',
      currentEpochId: null,
      expectedPreviousMessageId: null,
    });
    const planB = planKiroSession({
      binding: undefined,
      workspaceRoot: wsRoot,
      agentId: 'agent-same',
      conversationId: 'conv-2',
      model: 'claude-sonnet-4.5',
      systemPrompt: 'Persona B',
      currentEpochId: null,
      expectedPreviousMessageId: null,
    });
    expect(planA.cwd).toBe(agentWorkspaceDir(wsRoot, 'agent-same', 'conv-1'));
    expect(planB.cwd).toBe(agentWorkspaceDir(wsRoot, 'agent-same', 'conv-2'));
    expect(planA.cwd).not.toBe(planB.cwd);
    expect(existsSync(join(planA.cwd, '.kiro', 'steering', 'yanlan-persona.md'))).toBe(false);

    // Pre-aborted generation never writes steering file
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const abortRes = await runtime.stream(
      makeReq({
        generationId: 'gen-aborted-steer',
        agentId: 'agent-same',
        conversationId: 'conv-1',
        systemPrompt: 'SHOULD_NOT_BE_WRITTEN',
        params: { kiro_session: planA },
      }),
      { signal: abortedCtrl.signal, sink: async () => {} },
    );
    expect(abortRes.status).toBe('aborted');
    expect(existsSync(join(planA.cwd, '.kiro', 'steering', 'yanlan-persona.md'))).toBe(false);

    // Concurrent execution across two conversations of the same agent keeps each steering file isolated and restricted
    const [rA, rB] = await Promise.all([
      runtime.stream(
        makeReq({
          generationId: 'gen-steer-a',
          agentId: 'agent-same',
          conversationId: 'conv-1',
          systemPrompt: 'PERSONA-CONV-1',
          params: { kiro_session: planA },
          messages: [{ messageId: 'ma', role: 'user', content: 'hi a', isTrigger: true }],
        }),
        { sink: async () => {} },
      ),
      runtime.stream(
        makeReq({
          generationId: 'gen-steer-b',
          agentId: 'agent-same',
          conversationId: 'conv-2',
          systemPrompt: 'PERSONA-CONV-2',
          params: { kiro_session: planB },
          messages: [{ messageId: 'mb', role: 'user', content: 'hi b', isTrigger: true }],
        }),
        { sink: async () => {} },
      ),
    ]);
    expect(rA.status).toBe('completed');
    expect(rB.status).toBe('completed');

    const fileA = join(planA.cwd, '.kiro', 'steering', 'yanlan-persona.md');
    const fileB = join(planB.cwd, '.kiro', 'steering', 'yanlan-persona.md');
    expect(readFileSync(fileA, 'utf8')).toContain('PERSONA-CONV-1');
    expect(readFileSync(fileA, 'utf8')).not.toContain('PERSONA-CONV-2');
    expect(readFileSync(fileB, 'utf8')).toContain('PERSONA-CONV-2');
    expect(readFileSync(fileB, 'utf8')).not.toContain('PERSONA-CONV-1');

    expect(lstatSync(planA.cwd).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(planA.cwd, '.kiro', 'steering')).mode & 0o777).toBe(0o700);
    expect(lstatSync(fileA).mode & 0o777).toBe(0o600);
  });
});
