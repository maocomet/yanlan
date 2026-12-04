import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KiroAcpRuntime,
  KiroProcessManager,
  parseKiroSessionUpdate,
  verifySafetyConfigOptions,
} from '../src/kiro-acp/index.js';
import { prepareAgentSteeringWorkspace } from '../src/kiro-acp/steering.js';
import type { ChatEventType } from '../src/events/types.js';
import type { NormalizedGenerateRequest } from '../src/runtime/types.js';

const MOCK_ACP_SCRIPT = resolve('tests/helpers/kiro-mock-acp.mjs');

function createDummyDom() {
  class El {
    className = '';
    textContent = '';
    title = '';
    dateTime = '';
    children: El[] = [];
    constructor(readonly tagName: string) {}
    append(...nodes: El[]) {
      this.children.push(...nodes);
    }
    prepend(...nodes: El[]) {
      this.children.unshift(...nodes);
    }
    remove() {}
    querySelector(sel: string): El | null {
      const cls = sel.startsWith('.') ? sel.slice(1) : sel;
      if (this.className.split(/\s+/).includes(cls)) return this;
      for (const child of this.children) {
        const hit = child.querySelector(sel);
        if (hit) return hit;
      }
      return null;
    }
  }
  return {
    article: new El('article'),
    document: { createElement: (tag: string) => new El(tag) },
  };
}

describe('Kiro ACP V3 protocol, security & runtime unit suite', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeManager(overrides: Partial<ConstructorParameters<typeof KiroProcessManager>[0]> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-unit-ws-'));
    const mgr = new KiroProcessManager({
      enabled: true,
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
      generationId: 'gen-1',
      conversationId: 'conv-1',
      agentId: 'agent-1',
      model: 'claude-sonnet-4.5',
      systemPrompt: '你是檐岚，严格保持人设。',
      messages: [{ messageId: 'm1', role: 'user', content: '你好呀', isTrigger: true }],
      ...overrides,
    };
  }

  it('drops session/load replay frames from text and metering and never uses session_usage for footer', () => {
    expect(
      parseKiroSessionUpdate({
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'old reply' },
          _meta: { kiro: { replay: true } },
        },
      }),
    ).toEqual({ kind: 'replay_ignored' });

    expect(
      parseKiroSessionUpdate({
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            kiro: {
              replay: true,
              kind: 'turn_completion',
              status: 'success',
              elapsedTime: 1200,
              promptTurnSummaries: [{ unit: 'credit', unitPlural: 'credits', usage: 9.99 }],
            },
          },
        },
      }),
    ).toEqual({ kind: 'replay_ignored' });

    const turnEmpty = parseKiroSessionUpdate({
      update: {
        sessionUpdate: 'session_info_update',
        _meta: {
          kiro: {
            kind: 'turn_completion',
            status: 'success',
            elapsedTime: 1850,
            promptTurnSummaries: [],
          },
        },
      },
    });
    expect(turnEmpty).toMatchObject({ kind: 'turn_completion', credits: null, elapsedMs: 1850 });

    const safetyFail = verifySafetyConfigOptions([
      { id: 'autopilot', currentValue: 'on' },
      { id: 'contentCollection', currentValue: 'disabled' },
    ]);
    expect(safetyFail.ok).toBe(false);
  });

  it('1) streams single turn, writes steering persona, and captures exact Credits & elapsed time', async () => {
    const { mgr, dir } = makeManager();
    const runtime = new KiroAcpRuntime({ processManager: mgr });
    const events: Array<{ type: ChatEventType; payload: unknown }> = [];

    const res = await runtime.stream(makeReq(), {
      sink: (type, payload) => {
        events.push({ type, payload });
      },
    });

    expect(res.status).toBe('completed');
    expect(res.usage?.provider).toBe('kiro-cli');
    expect(res.usage?.credits).toBe('0.04');
    expect(res.usage?.runtimeElapsedMs).toBe(2100);
    expect(res.usage?.inputTokens).toBeNull();
    expect(res.usage?.outputTokens).toBeNull();
    expect(res.usage?.currency).toBeNull();
    expect(events.map((e) => e.type)).toContain('text.delta');

    const steering = readFileSync(
      join(dir, 'ws', 'agent-agent-1', 'conv-conv-1', '.kiro', 'steering', 'yanlan-persona.md'),
      'utf8',
    );
    expect(steering).toContain('inclusion: always');
    expect(steering).toContain('你是檐岚，严格保持人设。');
  });

  it.each(['[scenario:no-terminal-reason]', '[scenario:truncated-reply]'])('does not complete an uncertain call %s', async (prompt) => {
    const { mgr } = makeManager();
    const runtime = new KiroAcpRuntime({ processManager: mgr });
    const req = makeReq();
    req.realtimeCall = true;
    req.messages[0]!.content = prompt;
    const events: ChatEventType[] = [];
    const result = await runtime.stream(req, { sink: (type) => { events.push(type); } });
    expect(result).toMatchObject({ status: 'error', usage: { credits: '0.04' } });
    expect(events).toContain('text.delta');
    expect(events).toContain('generation.error');
    expect(events).not.toContain('message.completed');
  });

  it('2 & 7) reuses live session with delta prompt and ignores replay frames after session/load reload', async () => {
    const { mgr } = makeManager();
    const runtime = new KiroAcpRuntime({ processManager: mgr });
    const events1: Array<{ type: ChatEventType; payload: unknown }> = [];
    const r1 = await runtime.stream(
      makeReq({
        generationId: 'g1',
        messages: [{ messageId: 'u1', role: 'user', content: 'first message', isTrigger: true }],
      }),
      { sink: (t, p) => { events1.push({ type: t, payload: p }); } },
    );
    expect(r1.status).toBe('completed');
    const st = await mgr.getStatus();
    const sessionId = st.active_session_id!;
    expect(sessionId).toBeTruthy();

    // Simulate process restart (idle recycle) -> next turn uses session/load and emits replay=true frames
    await mgr.stopChild('test_recycle');

    let capturedText = '';
    const r2 = await runtime.stream(
      makeReq({
        generationId: 'g2',
        messages: [
          { messageId: 'u1', role: 'user', content: 'first message', isTrigger: false },
          { messageId: 'a1', role: 'assistant', content: 'first reply', isTrigger: false },
          { messageId: 'u2', role: 'user', content: 'delta second turn', isTrigger: true },
        ],
        params: {
          kiro_session: {
            mode: 'load',
            requestedSessionId: sessionId,
            cwd: join(mgr.getWorkspaceRoot(), 'agent-agent-1'),
            configHash: 'h',
          },
        },
      }),
      {
        sink: (t, p) => {
          if (t === 'message.completed') {
            capturedText = (p as { content: string }).content;
          }
        },
      },
    );
    expect(r2.status).toBe('completed');
    expect(r2.usage?.credits).toBe('0.04');
    // Replayed historical message must NEVER leak into live text or inflate credits!
    expect(capturedText).not.toContain('[REPLAYED_OLD_REPLY]');
    expect(capturedText).toContain('delta second turn');
    expect(capturedText).not.toContain('first message');
  });

  it('3) cancels mid-stream via AbortSignal and does not fabricate Credits', async () => {
    const { mgr } = makeManager();
    const runtime = new KiroAcpRuntime({ processManager: mgr });
    const ac = new AbortController();
    const events: Array<{ type: ChatEventType; payload: unknown }> = [];

    const streamPromise = runtime.stream(
      makeReq({
        generationId: 'g-cancel',
        messages: [{ messageId: 'u1', role: 'user', content: '[scenario:cancel]', isTrigger: true }],
      }),
      {
        signal: ac.signal,
        sink: (t, p) => {
          events.push({ type: t, payload: p });
          if (t === 'text.delta') {
            setTimeout(() => ac.abort(), 20);
          }
        },
      },
    );

    const res = await streamPromise;
    expect(res.status).toBe('aborted');
    expect(res.usage?.credits).toBeNull();
    expect(events.some((e) => e.type === 'generation.aborted')).toBe(true);
    expect(events.some((e) => e.type === 'generation.completed')).toBe(false);
  });

  it('4) handles child crash mid-turn cleanly with zero auto-resend', async () => {
    const { mgr } = makeManager();
    const runtime = new KiroAcpRuntime({ processManager: mgr });
    const events: Array<{ type: ChatEventType; payload: unknown }> = [];

    const res = await runtime.stream(
      makeReq({
        generationId: 'g-crash',
        messages: [{ messageId: 'u1', role: 'user', content: '[scenario:crash]', isTrigger: true }],
      }),
      { sink: (t, p) => { events.push({ type: t, payload: p }); } },
    );

    expect(res.status).toBe('error');
    expect(res.usage?.credits).toBeNull();
    expect(events.filter((e) => e.type === 'generation.started')).toHaveLength(1);
    expect(events.some((e) => e.type === 'generation.error')).toBe(true);
    const st = await mgr.getStatus();
    expect(st.process_state).toBe('stopped');
  });

  it('5) fails explicitly on invalid model (whitelist + server InvalidModelError) without silent fallback', async () => {
    const { mgr } = makeManager();
    await expect(mgr.validateModel('nonexistent-model')).rejects.toThrow(/not in Kiro CLI catalog/);

    const runtime = new KiroAcpRuntime({ processManager: mgr });
    const badWhitelistRes = await runtime.stream(
      makeReq({ model: 'nonexistent-model' }),
      { sink: () => {} },
    );
    expect(badWhitelistRes.status).toBe('error');
    expect(badWhitelistRes.error?.code).toBe('validation_error');

    const badServerRes = await runtime.stream(
      makeReq({
        model: 'claude-sonnet-4.5',
        messages: [{ messageId: 'u1', role: 'user', content: '[scenario:invalid_model_server]', isTrigger: true }],
      }),
      { sink: () => {} },
    );
    expect(badServerRes.status).toBe('error');
    expect(badServerRes.error?.code).toBe('validation_error');
    expect(badServerRes.error?.message).toContain('不可用');
  });

  it('6) keeps credits null when promptTurnSummaries missing even if session_usage reports non-zero credits', async () => {
    const { mgr } = makeManager();
    const runtime = new KiroAcpRuntime({ processManager: mgr });
    const res = await runtime.stream(
      makeReq({
        messages: [{ messageId: 'u1', role: 'user', content: '[scenario:missing_credits]', isTrigger: true }],
      }),
      { sink: () => {} },
    );
    expect(res.status).toBe('completed');
    expect(res.usage?.credits).toBeNull();
    expect(res.usage?.runtimeElapsedMs).toBe(1850);
    expect(res.usage?.accuracy).toBe('unavailable');
    expect(res.usage?.usageProvenance?.session_cumulative_credits).toBe('0.99');
  });

  it('8) denies session/request_permission and rejects fs/*/terminal/* methods fail-closed', async () => {
    const { mgr } = makeManager();
    const runtime = new KiroAcpRuntime({ processManager: mgr });
    let text = '';
    const res = await runtime.stream(
      makeReq({
        messages: [{ messageId: 'u1', role: 'user', content: '[scenario:permission_request]', isTrigger: true }],
      }),
      {
        sink: (t, p) => {
          if (t === 'message.completed') text = (p as { content: string }).content;
        },
      },
    );
    expect(res.status).toBe('completed');
    expect(text).toBe('[perm:cancelled;fs:-32601;term:-32601]');
    expect(res.usage?.usageProvenance?.permission_denials).toBe(1);
  });

  it('9) stays stopped with zero process spawn when toggle is OFF', async () => {
    const { mgr } = makeManager({ enabled: false });
    const status = await mgr.getStatus();
    expect(status.enabled).toBe(false);
    expect(status.process_state).toBe('stopped');
    await expect(mgr.getModels()).rejects.toThrow(/disabled/i);
    await expect(mgr.validateModel('claude-sonnet-4.5')).rejects.toThrow(/disabled/i);

    const runtime = new KiroAcpRuntime({ processManager: mgr });
    const res = await runtime.stream(makeReq(), { sink: () => {} });
    expect(res.status).toBe('error');
    expect(res.error?.code).toBe('provider_unconfigured');
  });

  it('ui/reply-usage.js renders Credits & elapsed for kiro-cli and leaves legacy token providers unchanged', () => {
    const context = { window: {} as Record<string, unknown> };
    vm.runInNewContext(readFileSync('ui/reply-usage.js', 'utf8'), context);
    const ReplyUsage = context.window.YanlanReplyUsage as {
      format: (u: Record<string, unknown>) => string;
      footer: (a: unknown, u: Record<string, unknown>, c?: string) => unknown;
    };

    expect(
      ReplyUsage.format({
        provider: 'kiro-cli',
        credits: '0.04',
        runtime_elapsed_ms: 2100,
      }),
    ).toBe('0.04 Credits · 2.1s');

    expect(
      ReplyUsage.format({
        provider: 'kiro-cli',
        credits: null,
        runtime_elapsed_ms: 1850,
      }),
    ).toBe('Credits 未提供 · 1.9s');

    expect(
      ReplyUsage.format({
        input_tokens: 1200,
        output_tokens: 340,
        cache_read_tokens: 500,
      }),
    ).toBe('↑1.2k tokens ↓340 tokens 500 cache read');

    const { article, document } = createDummyDom();
    (context as Record<string, unknown>).document = document;
    ReplyUsage.footer(article, { provider: 'kiro-cli', credits: '0.05', runtime_elapsed_ms: 3420 });
    expect(article.querySelector('.reply-usage')?.textContent).toBe('0.05 Credits · 3.4s');
  });

  it('preserves this-binding on pino-like loggers across info/warn/error and always writes baseline steering', async () => {
    const seenLevels: string[] = [];
    const strictLogger = {
      marker: Symbol('pino-instance'),
      info(this: { marker?: symbol }, _obj: Record<string, unknown>, msg?: string) {
        if (this?.marker !== strictLogger.marker) throw new TypeError('missing logger this binding in info');
        seenLevels.push(`info:${msg ?? ''}`);
      },
      warn(this: { marker?: symbol }, _obj: Record<string, unknown>, msg?: string) {
        if (this?.marker !== strictLogger.marker) throw new TypeError('missing logger this binding in warn');
        seenLevels.push(`warn:${msg ?? ''}`);
      },
      error(this: { marker?: symbol }, _obj: Record<string, unknown>, msg?: string) {
        if (this?.marker !== strictLogger.marker) throw new TypeError('missing logger this binding in error');
        seenLevels.push(`error:${msg ?? ''}`);
      },
    };

    const { mgr, dir } = makeManager({ log: strictLogger });
    const emptyWs = prepareAgentSteeringWorkspace(join(dir, 'ws'), 'agent-empty', '   ');
    const emptySteering = readFileSync(emptyWs.steeringFilePath, 'utf8');
    expect(emptySteering).toContain('inclusion: always');
    expect(emptySteering).toContain('Never introduce yourself as Kiro');

    const runtime = new KiroAcpRuntime({ processManager: mgr });
    const res = await runtime.stream(
      makeReq({
        agentId: 'agent-empty',
        systemPrompt: '',
        messages: [{ messageId: 'u1', role: 'user', content: '[scenario:permission_request]', isTrigger: true }],
      }),
      { sink: () => {} },
    );
    expect(res.status).toBe('completed');
    expect(seenLevels.some((l) => l.startsWith('warn:denied Kiro permission request'))).toBe(true);
    expect(seenLevels.some((l) => l.startsWith('info:Kiro ACP turn completed'))).toBe(true);
  });
});
