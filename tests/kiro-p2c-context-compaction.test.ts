import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveContextBudget, resolveMaintenanceBudget } from '../src/context/budget.js';
import { KiroAcpRuntime, KiroProcessManager } from '../src/kiro-acp/index.js';
import { parseKiroLoadTimingEventCount, parseKiroSessionUpdate } from '../src/kiro-acp/protocol.js';
import { agentWorkspaceDir, computeKiroConfigHash } from '../src/kiro-acp/steering.js';
import { isKiroAllowedToolName, planKiroSession } from '../src/kiro-acp/session-coordinator.js';
import type { ChatEventType } from '../src/events/types.js';
import type { NormalizedGenerateRequest } from '../src/runtime/types.js';

const MOCK_ACP_SCRIPT = resolve('tests/helpers/kiro-mock-acp.mjs');

describe('Kiro P2C C1 compaction, load fallback, budget & maintenance unit suite', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeManager(overrides: Partial<ConstructorParameters<typeof KiroProcessManager>[0]> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-p2c-unit-'));
    const mgr = new KiroProcessManager({
      enabled: true,
      toolsEnabled: true,
      memoryEnabled: true,
      rotationEnabled: true,
      binaryPath: process.execPath,
      binaryArgs: [MOCK_ACP_SCRIPT],
      homeDir: dir,
      dataDir: dir,
      workspaceRoot: join(dir, 'ws'),
      idleTimeoutMs: 60_000,
      memoryMaxMb: 1024,
      turnTimeoutMs: 15_000,
      ...overrides,
    });
    cleanups.push(async () => {
      await mgr.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });
    return { mgr, dir };
  }

  function makeReq(overrides: Partial<NormalizedGenerateRequest> = {}): NormalizedGenerateRequest {
    return {
      generationId: 'gen-p2c-1',
      conversationId: 'conv-p2c-1',
      agentId: 'agent-p2c-1',
      model: 'claude-sonnet-4.5',
      systemPrompt: '你是檐岚，严格保持人设。',
      messages: [{ messageId: 'm1', role: 'user', content: '你好', isTrigger: true }],
      ...overrides,
    };
  }

  it('parses context_usage threshold, summarization events, and loadTiming counts', () => {
    expect(
      parseKiroSessionUpdate({
        sessionId: 's1',
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            kiro: {
              kind: 'context_usage',
              usagePercentage: 80.97,
              summarizationThreshold: 80,
            },
          },
        },
      }),
    ).toEqual({
      kind: 'context_usage',
      usagePercentage: 80.97,
      summarizationThreshold: 80,
    });

    expect(
      parseKiroSessionUpdate({
        sessionId: 's1',
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            kiro: {
              kind: 'summarization_started',
              summarization: { status: 'started' },
            },
          },
        },
      }),
    ).toEqual({
      kind: 'summarization_started',
      status: 'started',
    });

    expect(
      parseKiroSessionUpdate({
        sessionId: 's1',
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            kiro: {
              kind: 'summarization_completed',
              summarization: {
                status: 'success',
                summary: { truncated: true },
              },
            },
          },
        },
      }),
    ).toEqual({
      kind: 'summarization_completed',
      status: 'success',
      truncated: true,
    });

    expect(
      parseKiroLoadTimingEventCount({
        _meta: { kiro: { loadTiming: { counts: { events: 0 } } } },
      }),
    ).toBe(0);
    expect(
      parseKiroLoadTimingEventCount({
        _meta: { kiro: { loadTiming: { counts: { events: 14 } } } },
      }),
    ).toBe(14);
    expect(parseKiroLoadTimingEventCount({})).toBeNull();
  });

  it('forces mode=new rebuild on compacted-unverified and enforces maintenance tool isolation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-p2c-plan-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const cwd = agentWorkspaceDir(dir, 'agent-1', 'conv-1');
    const configHash = computeKiroConfigHash({
      agentId: 'agent-1',
      model: 'claude-sonnet-4.5',
      systemPrompt: 'persona',
      cwd,
      historyEditStamp: null,
      toolsEnabled: false,
      tools: [],
    });

    const baseInput = {
      binding: {
        kiroSessionId: 'kiro-s1',
        cwd,
        configHash,
        contextEpochId: 'epoch-1',
        lastMessageId: 'msg-1',
        status: 'ready',
      },
      workspaceRoot: dir,
      agentId: 'agent-1',
      conversationId: 'conv-1',
      model: 'claude-sonnet-4.5',
      systemPrompt: 'persona',
      currentEpochId: 'epoch-1',
      expectedPreviousMessageId: 'msg-1',
      toolsEnabled: false,
      tools: [],
    };

    expect(planKiroSession(baseInput).mode).toBe('load');

    const compactedPlan = planKiroSession({
      ...baseInput,
      lastGenerationCompactedUnverified: true,
    });
    expect(compactedPlan.mode).toBe('new');
    expect(compactedPlan.rebuildReason).toBe('context_compacted');
    expect(compactedPlan.clearActiveSession).toBe(true);

    const epochPlan = planKiroSession({
      ...baseInput,
      currentEpochId: 'epoch-2',
      lastGenerationCompactedUnverified: true,
    });
    expect(epochPlan.rebuildReason).toBe('context_epoch_changed');

    // Maintenance allowlists exclude social_*, toolbox, browser, wakeup, reading
    expect(isKiroAllowedToolName('memory_create', { memoryEnabled: true, maintenanceMode: 'auto_v1' })).toBe(true);
    expect(isKiroAllowedToolName('memory_get', { memoryEnabled: true, maintenanceMode: 'auto_v1' })).toBe(true);
    expect(isKiroAllowedToolName('skill_read', { memoryEnabled: true, maintenanceMode: 'auto_v1' })).toBe(true);
    expect(isKiroAllowedToolName('social_person_upsert', { memoryEnabled: true, maintenanceMode: 'auto_v1' })).toBe(false);
    expect(isKiroAllowedToolName('toolbox_tool', { memoryEnabled: true, maintenanceMode: 'auto_v1' })).toBe(false);
    expect(isKiroAllowedToolName('memory_todo_list', { memoryEnabled: true, maintenanceMode: 'auto_v1' })).toBe(false);
    expect(isKiroAllowedToolName('maintenance_propose', { memoryEnabled: true, maintenanceMode: 'legacy' })).toBe(true);
    expect(isKiroAllowedToolName('maintenance_finish', { memoryEnabled: true, maintenanceMode: 'legacy' })).toBe(true);
    expect(isKiroAllowedToolName('maintenance_propose', { memoryEnabled: true })).toBe(false);
  });

  it('uses verified 200K reference windows for Kiro sonnet/haiku 4.5 and keeps conservative fallback otherwise', () => {
    const sonnetBudget = resolveContextBudget({
      runtimeType: 'kiro-cli',
      model: 'claude-sonnet-4.5',
      params: {},
      capabilities: {},
      tools: [],
    });
    expect(sonnetBudget.windowTokens).toBe(200000);
    expect(sonnetBudget.source).toBe('claude-model-reference');

    const haikuMaintBudget = resolveMaintenanceBudget({
      runtimeType: 'kiro-cli',
      model: 'claude-haiku-4.5',
      params: {},
      capabilities: {},
      tools: [],
    });
    expect(haikuMaintBudget.budget.windowTokens).toBe(200000);
    expect(haikuMaintBudget.budget.source).toBe('claude-model-reference');

    expect(() =>
      resolveContextBudget({
        runtimeType: 'kiro-cli',
        model: 'claude-sonnet-4.5',
        params: {},
        capabilities: { context_window_mode: 'manual', context_window_tokens: 1000000 },
        tools: [],
      }),
    ).toThrow(/Unverified extended Kiro model window/);

    const unknownBudget = resolveContextBudget({
      runtimeType: 'kiro-cli',
      model: 'deepseek-3.2',
      params: {},
      capabilities: {},
      tools: [],
    });
    expect(unknownBudget.windowTokens).toBe(32768);
    expect(unknownBudget.source).toBe('conservative-fallback');
  });

  it('falls back from session/load to session/new on missing or zero-event load before prompt dispatch', async () => {
    const { mgr } = makeManager();

    for (const badSessionId of ['missing-sess-1', 'empty-sess-1']) {
      const promptModes: string[] = [];
      const captured: Array<{ mode: string; sessionId: string }> = [];
      let streamedText = '';
      const res = await mgr.runTurn({
        generationId: `gen-${badSessionId}`,
        conversationId: `conv-${badSessionId}`,
        agentId: 'agent-load-fallback',
        model: 'claude-sonnet-4.5',
        systemPrompt: 'persona',
        mode: 'load',
        requestedSessionId: badSessionId,
        cwd: '',
        configHash: 'hash-1',
        buildPromptText: (mode) => {
          promptModes.push(mode);
          return `prompt-${mode}`;
        },
        onSessionResolved: async (info) => {
          captured.push({ mode: info.effectiveMode, sessionId: info.sessionId });
        },
        onTextDelta: (delta) => {
          streamedText += delta;
        },
      });
      expect(promptModes).toEqual(['new']);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.mode).toBe('new');
      expect(captured[0]!.sessionId).toMatch(/^mock-sess-/);
      expect(res.effectiveMode).toBe('new');
      expect(streamedText).toContain('prompt-new');
    }
  });

  it('does not auto-resend on post-dispatch crash', async () => {
    const { mgr } = makeManager();
    const promptModes: string[] = [];

    await expect(
      mgr.runTurn({
        generationId: 'gen-crash',
        conversationId: 'conv-crash',
        agentId: 'agent-crash',
        model: 'claude-sonnet-4.5',
        systemPrompt: 'persona',
        mode: 'load',
        requestedSessionId: 'existing-sess-1',
        cwd: '',
        configHash: 'hash-crash',
        buildPromptText: (mode) => {
          promptModes.push(mode);
          return '[scenario:crash] crash after dispatch';
        },
      }),
    ).rejects.toThrow();

    expect(promptModes).toEqual(['load']);
  });

  it('captures compaction provenance, emits context.compacted, gates maintenanceTask, and invalidates sessions', async () => {
    const { mgr: gatedMgr } = makeManager({ rotationEnabled: false });
    expect(gatedMgr.isRotationEnabled()).toBe(false);
    expect((await gatedMgr.getStatus()).rotation_enabled).toBe(false);
    const gatedRuntime = new KiroAcpRuntime({ processManager: gatedMgr });
    const eventsGated: Array<{ type: ChatEventType; payload: Record<string, unknown> }> = [];

    const gatedRes = await gatedRuntime.stream(makeReq({ maintenanceTask: true, generationId: 'gen-maint-gated' }), {
      sink: async (type, payload) => {
        eventsGated.push({ type, payload });
      },
    });
    expect(gatedRes.status).toBe('error');
    expect(gatedRes.error?.code).toBe('validation_error');

    const { mgr } = makeManager({ rotationEnabled: true });
    expect(mgr.isRotationEnabled()).toBe(true);
    expect((await mgr.getStatus()).rotation_enabled).toBe(true);

    const controlEvents: Array<Record<string, unknown>> = [];
    const runtime = new KiroAcpRuntime({
      processManager: mgr,
      onKiroControl: async (evt) => {
        controlEvents.push(evt as unknown as Record<string, unknown>);
      },
    });
    const streamEvents: Array<{ type: ChatEventType; payload: Record<string, unknown> }> = [];

    const streamRes = await runtime.stream(
      makeReq({
        generationId: 'gen-compact-1',
        conversationId: 'conv-compact-1',
        messages: [{ messageId: 'm-c1', role: 'user', content: '[scenario:compact]', isTrigger: true }],
      }),
      {
        sink: async (type, payload) => {
          streamEvents.push({ type, payload });
        },
      },
    );
    expect(streamRes.status).toBe('completed');

    const compactedIdx = controlEvents.findIndex((e) => e.type === 'context.compacted');
    const completedIdx = streamEvents.findIndex((e) => e.type === 'generation.completed');
    expect(compactedIdx).toBeGreaterThanOrEqual(0);
    expect(completedIdx).toBeGreaterThanOrEqual(0);
    expect(controlEvents[compactedIdx]).toMatchObject({
      type: 'context.compacted',
      generationId: 'gen-compact-1',
      reason: 'native_summarization_completed',
    });

    const completed = streamEvents[completedIdx]!.payload;
    expect(completed.usage).toMatchObject({
      provider: 'kiro-cli',
      contextUsagePercent: 5.2,
      usageProvenance: {
        compaction_detected: true,
        summarization_threshold: 80,
      },
    });

    expect((await mgr.getStatus()).active_session_id).not.toBeNull();
    await mgr.invalidateConversationSession('conv-compact-1');
    expect((await mgr.getStatus()).active_session_id).toBeNull();

    const maintEvents: Array<{ type: ChatEventType; payload: Record<string, unknown> }> = [];
    const maintRes = await runtime.stream(
      makeReq({
        generationId: 'gen-maint-enabled',
        conversationId: 'conv-maint-1',
        maintenanceTask: true,
        messages: [{ messageId: 'm-m1', role: 'user', content: '维护检查 [scenario:maintenance]', isTrigger: true }],
      }),
      {
        sink: async (type, payload) => {
          maintEvents.push({ type, payload });
        },
      },
    );
    expect(maintRes.status).toBe('completed');
    const maintCompleted = maintEvents.find((e) => e.type === 'generation.completed')!.payload;
    expect(maintCompleted.maintenance_diagnostics).toMatchObject({
      version: 1,
      rounds: [expect.objectContaining({ finish_reason: 'stop' })],
    });
  });
});
