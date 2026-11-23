import { describe, expect, it } from 'vitest';
import {
  isPureDeictic,
  lacksRetrievalCue,
  needsDisambiguation,
  planQuery,
} from '../src/memory-retrieval/scoring-experiment/query.js';
import { lexicalEvidence, qualifiesForReview } from '../src/memory-retrieval/reviewer/quality.js';
import { parseReview, ReviewerError } from '../src/memory-retrieval/reviewer/core.js';
import { bundleAndCapRecallUnits } from '../src/memory-retrieval/reviewer/units.js';
import { fitDeduplicatedRecall } from '../src/context/recall-dedup.js';
import { shouldRetryHttpStatus, retryAfterDelayMs, sleep } from '../src/runtime/retry.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { MAX_RECALL_UNITS } from '../src/context/recall-epoch-ledger.js';
import type { CandidateEvidence } from '../src/memory-retrieval/reviewer/scoring.js';
import type { MemoryRecallSnapshot } from '../src/memory-recall/types.js';

function makeCandidate(
  id: string,
  overrides: Partial<CandidateEvidence> = {},
): CandidateEvidence {
  return {
    id,
    kind: 'managed_memory',
    title: '标题-' + id,
    excerpt: '摘要-' + id,
    version: 1,
    append_epoch: 0,
    observed_live_version: 1,
    content_hash: 'hash-' + id,
    section: 'DAILY',
    bm25_rank: 1,
    vector_rank: null,
    score: 0.5,
    features: { E0: 0, B0: 1, E1: 0, B1: 0, D: 0, N: 0, T: 0 },
    reasons: [],
    ...overrides,
  };
}

describe('P1 query disambiguation, rare body, parseReview, and retry guards', () => {
  it('widens natural Chinese deictic follow-ups <=48 chars while guarding greetings and standalone sentences', () => {
    for (const q of [
      '那件事后来怎么处理的',
      '你刚刚提到的那个人叫什么',
      '为什么会这样呀',
      '那她现在还在那边吗',
      '上次说的那个最后解决了吗？',
    ]) {
      expect(needsDisambiguation(q), q).toBe(true);
      const planned = planQuery(
        [{ role: 'user', effective: true, internal: false, prose: q }],
        [{ role: 'assistant', effective: true, internal: false, prose: '昨天去见了林医生并取了报告' }],
        'src-key',
      );
      expect(planned.auxiliary).toContain('林医生');
    }

    for (const greeting of ['早安', '抱抱', '谢谢呀', '嗯嗯']) {
      expect(lacksRetrievalCue(greeting), greeting).toBe(true);
      expect(needsDisambiguation(greeting), greeting).toBe(false);
    }

    expect(isPureDeictic('她呢')).toBe(true);
    expect(isPureDeictic('那个')).toBe(true);
    expect(needsDisambiguation('我昨天去买了草莓蛋糕准备周末野餐')).toBe(false);
  });

  it('qualifies rare body lexical terms and calibrated vectors without opening high-DF noise', () => {
    // 200-doc corpus: df=2 body match qualifies via rareBody; df=40 remains too common alone.
    const rareBody = lexicalEvidence([{ term: '蓝花楹', df: 2, title: false, keyword: false, body: true }], 200, 3);
    const commonBody = lexicalEvidence([{ term: '今天', df: 40, title: false, keyword: false, body: true }], 200, 3);
    expect(rareBody.eligible).toBe(true);
    expect(commonBody.eligible).toBe(false);

    const noLex = lexicalEvidence([], 200, 3);
    const calibratedOnly = qualifiesForReview({
      current: noLex,
      auxiliary: noLex,
      currentVector: false,
      calibratedVector: true,
      auxiliaryVector: false,
      explicitEntity: false,
      auxiliaryAllowed: false,
      noCue: false,
    });
    expect(calibratedOnly).toEqual({ eligible: true, reason: 'calibrated_vector' });

    const calibratedDual = qualifiesForReview({
      current: commonBody,
      auxiliary: commonBody,
      currentVector: false,
      calibratedVector: true,
      auxiliaryVector: false,
      explicitEntity: false,
      auxiliaryAllowed: false,
      noCue: false,
    });
    expect(calibratedDual).toEqual({ eligible: true, reason: 'dual_route' });
  });

  it('parseReview cleanly unwraps a single json code fence and deduplicates valid repeated IDs while strictly rejecting unknown IDs/prose', () => {
    expect(parseReview('\n```json\n{"selected_ids":["m1","m2","m1"]}\n```\n', ['m1', 'm2'])).toEqual(['m1', 'm2']);
    expect(() => parseReview('说明文字\n```json\n{"selected_ids":["m1"]}\n```', ['m1'])).toThrow('reviewer_invalid_json');
    expect(() => parseReview('{"selected_ids":["m1"],"extra":1}', ['m1'])).toThrow('reviewer_invalid_schema');
    try {
      parseReview('{"selected_ids":["m1","bogus1","bogus2"]}', ['m1']);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ReviewerError);
      expect((err as ReviewerError).code).toBe('reviewer_invalid_ids');
      expect((err as ReviewerError).diagnostics?.invalid_id_count).toBe(2);
    }
  });

  it('supports 429-only retry with abortable Retry-After sleep while never retrying 5xx', async () => {
    const reviewerPolicy = {
      maxRetries: 2,
      baseDelayMs: 10,
      maxDelayMs: 50,
      maxRetryAfterMs: 200,
      retryStatuses: [429],
    };
    expect(shouldRetryHttpStatus(429, reviewerPolicy)).toBe(true);
    expect(shouldRetryHttpStatus(500, reviewerPolicy)).toBe(false);
    expect(shouldRetryHttpStatus(503, reviewerPolicy)).toBe(false);
    expect(retryAfterDelayMs('1', 500)).toBe(500);

    // Abort during backoff resolves immediately without waiting for timeout
    const controller = new AbortController();
    const start = Date.now();
    setTimeout(() => controller.abort(), 15);
    await sleep(5000, controller.signal);
    expect(Date.now() - start).toBeLessThan(1000);

    let attempts = 0;
    const rt = new OpenRouterRuntime({
      apiKey: 'fictional',
      baseUrl: 'https://fixture.invalid/v1',
      retry: reviewerPolicy,
      fetchImpl: async () => {
        attempts++;
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
            status: 429,
            headers: { 'retry-after': '0' },
          });
        }
        return new Response(
          'data: ' + JSON.stringify({ choices: [{ delta: { content: '{"selected_ids":[]}' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const outcome = await rt.stream(
      {
        generationId: 'g1',
        conversationId: 'c1',
        agentId: 'a1',
        model: 'fixture-model',
        systemPrompt: 'sys',
        messages: [{ messageId: 'm1', role: 'user', isTrigger: true, content: 'hi' }],
        tools: [],
        params: {},
        contextTokenBudget: 4096,
        outputTokenReserve: 256,
      },
      { signal: new AbortController().signal, sink: async () => {} },
    );
    expect(outcome.status).toBe('completed');
    expect(attempts).toBe(2);

    let err5xxAttempts = 0;
    const rt5xx = new OpenRouterRuntime({
      apiKey: 'fictional',
      baseUrl: 'https://fixture.invalid/v1',
      retry: reviewerPolicy,
      fetchImpl: async () => {
        err5xxAttempts++;
        return new Response('upstream 502', { status: 502 });
      },
    });
    const out5xx = await rt5xx.stream(
      {
        generationId: 'g2',
        conversationId: 'c1',
        agentId: 'a1',
        model: 'fixture-model',
        systemPrompt: 'sys',
        messages: [{ messageId: 'm1', role: 'user', isTrigger: true, content: 'hi' }],
        tools: [],
        params: {},
        contextTokenBudget: 4096,
        outputTokenReserve: 256,
      },
      { signal: new AbortController().signal, sink: async () => {} },
    );
    expect(out5xx.status).toBe('error');
    expect(err5xxAttempts).toBe(1);
  });
});

describe('P0 unit bundling, <=4 cap, and Epoch dedup invariants', () => {
  it('bundles social_event + FK social_person into 1 unit, caps at 4 units, and dedups shared/delivered persons', async () => {
    const p1 = makeCandidate('p1', { kind: 'social_person', section: 'SOCIAL_PERSON', person_id: 'p1', title: '小安' });
    const e1 = makeCandidate('e1', { kind: 'social_event', section: 'SOCIAL_EVENT', person_id: 'p1', event_id: 'e1' });
    const e2 = makeCandidate('e2', { kind: 'social_event', section: 'SOCIAL_EVENT', person_id: 'p1', event_id: 'e2' });
    const m1 = makeCandidate('m1');
    const m2 = makeCandidate('m2');
    const m3 = makeCandidate('m3');
    const byId = new Map<string, CandidateEvidence>([
      ['p1', p1],
      ['e1', e1],
      ['e2', e2],
      ['m1', m1],
      ['m2', m2],
      ['m3', m3],
    ]);

    const res = await bundleAndCapRecallUnits({
      orderedIds: ['p1', 'e1', 'e2', 'm1', 'm2', 'm3'],
      byId,
      resolvePerson: async (pid) => byId.get(pid) ?? null,
    });
    expect(MAX_RECALL_UNITS).toBe(4);
    expect(res.selectedIds).toEqual(['e1', 'e2', 'm1', 'm2']);
    expect(res.effectiveUnits).toBe(4);
    expect(res.includedDependencies).toBe(1);
    expect(res.cappedCount).toBe(1);
    const outE1 = res.candidates.find((c) => c.id === 'e1')!;
    const outE2 = res.candidates.find((c) => c.id === 'e2')!;
    const outP1 = res.candidates.find((c) => c.id === 'p1')!;
    expect(outE1.dependencies).toEqual(['p1']);
    expect(outE2.dependencies).toBeUndefined();
    expect(outP1.dependency_for).toEqual(['e1']);

    // When p1 was already delivered in the same Epoch, event stays eligible WITHOUT duplicating p1
    const resDeliveredPerson = await bundleAndCapRecallUnits({
      orderedIds: ['p1', 'e1'],
      byId,
      epochDeliveredIds: new Set(['p1']),
      resolvePerson: async (pid) => byId.get(pid) ?? null,
    });
    expect(resDeliveredPerson.selectedIds).toEqual(['e1']);
    expect(resDeliveredPerson.includedDependencies).toBe(0);
    expect(resDeliveredPerson.skippedSameEpoch).toBe(1);
  });

  it('skips social_event when FK social_person cannot be resolved and excludes epoch-delivered IDs/dependencies in fitDeduplicatedRecall', async () => {
    const eMissing = makeCandidate('eMissing', { kind: 'social_event', section: 'SOCIAL_EVENT', person_id: 'gone' });
    const byId = new Map<string, CandidateEvidence>([['eMissing', eMissing]]);
    const missingRes = await bundleAndCapRecallUnits({
      orderedIds: ['eMissing'],
      byId,
      resolvePerson: async () => null,
    });
    expect(missingRes.selectedIds).toEqual([]);
    expect(missingRes.skippedMissingPerson).toBe(1);

    const snapshot: MemoryRecallSnapshot = {
      schemaVersion: 1,
      mode: 'auto',
      query: 'q',
      normalizedQuery: 'q',
      queryHash: 'h',
      toolName: 'managed_memory',
      toolVersion: 'v1',
      bridgeVersion: 'yanlan',
      requestedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      budget: { topK: 4, maxItemChars: 4000, maxTotalChars: 16000, maxEstimatedTokens: 4000, timeoutMs: 800, maxConcurrent: 1 },
      items: [
        {
          id: 'e1',
          policy: 'RECALL',
          title: '事件',
          section: 'SOCIAL_EVENT',
          personId: 'p1',
          eventId: 'e1',
          memoryVersion: 2,
          content: '事件正文',
          contentHash: 'c1',
          truncated: false,
          dependencies: [
            {
              id: 'p1',
              kind: 'social_person',
              title: '小安',
              section: 'SOCIAL_PERSON',
              memoryVersion: 1,
              projectionHash: 'ph1',
              content: '人物：小安',
              contentHash: 'pc1',
            },
          ],
        },
        {
          id: 'mDelivered',
          policy: 'RECALL',
          title: '已发',
          section: 'DAILY',
          memoryVersion: 99,
          content: '新版正文',
          contentHash: 'new-hash',
          truncated: false,
        },
      ],
      truncated: false,
      contextTruncated: false,
      promptSections: { always: '', recall: '' },
    };

    const fitted = fitDeduplicatedRecall({
      snapshot,
      generationId: 'g-now',
      epochDeliveredIds: new Set(['p1', 'mDelivered']),
      recallLimit: 4,
      recallTokenBudget: 4000,
      fit: () => ({
        systemPrompt: 'sys',
        messages: [],
        triggerMessageIds: ['t1'],
        truncatedCount: 0,
        memoryContextTruncated: false,
      }),
    });
    expect(fitted.skippedSameEpochCount).toBe(1);
    expect(fitted.snapshot.items.map((i) => i.id)).toEqual(['e1']);
    expect(fitted.snapshot.items[0]?.dependencies).toBeUndefined();
    expect(fitted.snapshot.promptSections?.recall).toContain('event_id=e1');
    expect(fitted.snapshot.promptSections?.recall).not.toContain('linked_person_id=p1');
  });
});
