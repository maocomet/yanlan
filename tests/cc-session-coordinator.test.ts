import { describe, expect, it, vi } from 'vitest';
import { CcSessionCoordinator, computeCcConfigHash, planCcSession } from '../src/cc-worker/index.js';

describe('CC session planning', () => {
  it('uses new once, resumes an ordinary follow-up, and forks only an explicit history branch', () => {
    const hash = computeCcConfigHash({ model: 'sonnet', tools: ['bridge'] });
    expect(planCcSession(undefined, hash)).toEqual({ mode: 'new', configHash: hash });
    expect(planCcSession({ ccSessionId: 'session-a', configHash: hash }, hash)).toEqual({ mode: 'resume', requestedSessionId: 'session-a', configHash: hash });
    expect(planCcSession({ ccSessionId: null, configHash: hash, forkedFromSessionId: 'session-a' }, hash)).toEqual({
      mode: 'fork', requestedSessionId: 'session-a', forkedFromSessionId: 'session-a', configHash: hash,
    });
    expect(planCcSession({ ccSessionId: 'session-a', configHash: 'old' }, hash)).toEqual({ mode: 'new', configHash: hash });
    expect(hash).toBe(computeCcConfigHash({ tools: ['bridge'], model: 'sonnet' }));
  });

  it('captures the official init session id and rejects invalid resume/fork lineage', async () => {
    const binding = { conversationId: 'c1', ccSessionId: 'session-a', activeGenerationId: 'g1', createdAt: new Date(), forkedFromConversationId: null };
    const findBinding = vi.fn(async () => binding);
    const upsert = vi.fn(async (value) => value);
    const run = {
      generationId: 'g1', conversationId: 'c1', sessionMode: 'resume', requestedSessionId: 'session-a',
      capturedSessionId: null, forkedFromSessionId: null, processId: null, configHash: 'hash', status: 'planned',
      errorCode: null, startedAt: null, finishedAt: null, lastSeenAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    };
    const findRun = vi.fn(async () => run);
    const update = vi.fn(async (_id, patch) => ({ ...run, ...patch }));
    const coordinator = new CcSessionCoordinator(
      { findByConversation: findBinding, upsert, markInterrupted: vi.fn() } as never,
      { findByGeneration: findRun, update } as never,
    );
    await coordinator.capture('g1', 'session-a', 'opaque-run-1');
    expect(update).toHaveBeenCalledWith('g1', expect.objectContaining({ capturedSessionId: 'session-a', processId: 'opaque-run-1', status: 'running' }));
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ ccSessionId: 'session-a', activeGenerationId: 'g1' }));

    run.requestedSessionId = 'different';
    await expect(coordinator.capture('g1', 'session-a')).rejects.toThrow('resumed CC session id changed');
    run.sessionMode = 'fork';
    run.requestedSessionId = 'session-a';
    await expect(coordinator.capture('g1', 'session-a')).rejects.toThrow('fork did not create a distinct');
  });
});
