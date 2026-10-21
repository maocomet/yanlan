import { describe, expect, it, vi } from 'vitest';
import { activeSessionForPlan, CcSessionCoordinator, computeCcConfigHash, planCcSession } from '../src/cc-worker/index.js';

describe('CC session planning', () => {
  it('resumes unchanged config, but clears the active session for config rotation and stays new after failure', () => {
    const hash = computeCcConfigHash({ model: 'sonnet', tools: ['bridge'] });
    const resume = planCcSession({ ccSessionId: 'session-a', configHash: hash }, hash);
    expect(resume).toEqual({ mode: 'resume', requestedSessionId: 'session-a', configHash: hash });
    expect(activeSessionForPlan(resume, 'session-a')).toBe('session-a');
    const rotated = planCcSession({ ccSessionId: 'session-a', configHash: 'old' }, hash);
    expect(rotated).toEqual({ mode: 'new', configHash: hash, clearActiveSession: true,rebuildReason:'configuration_changed' });
    expect(activeSessionForPlan(rotated, 'session-a')).toBeNull();
    expect(planCcSession({ ccSessionId: null, configHash: hash }, hash)).toEqual({ mode: 'new', configHash: hash });
    expect(planCcSession({ ccSessionId: null, configHash: hash, forkedFromSessionId: 'session-a' }, hash)).toEqual({
      mode: 'fork', requestedSessionId: 'session-a', forkedFromSessionId: 'session-a', configHash: hash,
    });
  });
});

describe('CC session coordinator transaction/CAS', () => {
  function harness(failBinding = false) {
    let state = {
      run: {
        generationId: 'g1', conversationId: 'c1', sessionMode: 'resume', requestedSessionId: 'session-a',
        capturedSessionId: null as string | null, forkedFromSessionId: null as string | null, processId: null as string | null,
        configHash: 'hash', status: 'planned', errorCode: null as string | null, startedAt: null as Date | null,
        finishedAt: null as Date | null, lastSeenAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
      },
      binding: { conversationId: 'c1', ccSessionId: 'session-a' as string | null, activeGenerationId: 'g1' as string | null, status: 'new' },
    };
    let draft = structuredClone(state);
    const tx = { tx: vi.fn(async (fn: (client: never) => Promise<void>) => {
      draft = structuredClone(state);
      await fn({} as never);
      state = draft;
    }) };
    const factory = () => ({
      runs: {
        findByGeneration: vi.fn(async (id: string) => id === draft.run.generationId ? draft.run : undefined),
        update: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
          draft.run = { ...draft.run, ...patch } as typeof draft.run;
          return draft.run;
        }),
      },
      bindings: {
        captureIfActive: vi.fn(async (_conversationId: string, generationId: string, patch: Record<string, unknown>) => {
          if (failBinding || draft.binding.activeGenerationId !== generationId) return undefined;
          draft.binding = { ...draft.binding, ...patch } as typeof draft.binding;
          return draft.binding;
        }),
        finishIfActive: vi.fn(async (_conversationId: string, generationId: string, patch: Record<string, unknown>) => {
          if (draft.binding.activeGenerationId !== generationId) return undefined;
          draft.binding = { ...draft.binding, ...patch } as typeof draft.binding;
          return draft.binding;
        }),
      },
    });
    return { coordinator: new CcSessionCoordinator(tx as never, factory as never), getState: () => state };
  }

  it('captures run and active binding atomically', async () => {
    const h = harness();
    await h.coordinator.capture('g1', 'session-a', 'opaque-run-1');
    expect(h.getState().run).toMatchObject({ capturedSessionId: 'session-a', processId: 'opaque-run-1', status: 'running' });
    expect(h.getState().binding).toMatchObject({ ccSessionId: 'session-a', activeGenerationId: 'g1', status: 'running' });
  });

  it('rolls back run update when binding CAS fails', async () => {
    const h = harness(true);
    await expect(h.coordinator.capture('g1', 'session-a')).rejects.toThrow('no longer active');
    expect(h.getState().run).toMatchObject({ capturedSessionId: null, status: 'planned' });
    expect(h.getState().binding).toMatchObject({ activeGenerationId: 'g1', status: 'new' });
  });

  it('old generation finish cannot overwrite a newer active binding', async () => {
    const h = harness();
    h.getState().binding.activeGenerationId = 'g2';
    await h.coordinator.finish('g1', 'failed', 'stream_interrupted');
    expect(h.getState().run).toMatchObject({ status: 'failed', errorCode: 'stream_interrupted' });
    expect(h.getState().binding).toMatchObject({ activeGenerationId: 'g2', status: 'new' });
  });

  it('persists a safe Worker failure enum and interrupts only the active binding', async () => {
    const h = harness();
    await h.coordinator.finish('g1', 'failed', 'authentication');
    expect(h.getState().run).toMatchObject({ status: 'failed', errorCode: 'authentication', processId: null });
    expect(h.getState().binding).toMatchObject({ status: 'interrupted', activeGenerationId: null });
    expect(JSON.stringify(h.getState())).not.toContain('Bearer');
    expect(JSON.stringify(h.getState())).not.toContain('OAuth');
  });
});
