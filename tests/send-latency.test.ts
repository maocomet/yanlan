import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import {
  bindSendGeneration, markFirstPersistedText, markSendDispatch, reportSendResponse,
  startStreamTiming, timeSendPhase, traceSend,
} from '../src/diagnostics/send-latency.js';

afterEach(() => vi.restoreAllMocks());

it('links a sampled POST and SSE privately and reports only the first persisted text/frame', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const info = vi.fn<(event: Record<string, unknown>, label: string) => void>();
  const request = { id: 'fixture-request', log: { info }, body: { content: 'private-fixture-body' } } as unknown as FastifyRequest;
  const generationId = 'fixture-generation-id';
  await traceSend(request, 'generation', async () => {
    await timeSendPhase('reading_preflight', async () => undefined);
    bindSendGeneration(generationId);
    markSendDispatch();
    markFirstPersistedText();
    markFirstPersistedText();
  });
  reportSendResponse(request, { statusCode: 202, elapsedTime: 42 } as FastifyReply);
  const stream = startStreamTiming(request, generationId);
  expect(stream).toBeDefined();
  stream?.headers();
  stream?.frame();
  stream?.frame();

  const events = info.mock.calls.map(([event]) => event);
  expect(events.map(event => event.phase)).toEqual([
    'reading_preflight', 'request_to_runtime_dispatch', 'request_to_persisted_text',
    'runtime_dispatch_to_persisted_text', 'http_202', 'sse_headers_flushed', 'sse_first_frame_written',
  ]);
  expect(events[4]).toMatchObject({ event: 'chat_send_latency', elapsed_ms: 42 });
  expect(events[4]?.generation_ref).toBe(events[6]?.generation_ref);
  expect(events[4]?.generation_ref).toMatch(/^[a-f0-9]{20}$/);
  expect(JSON.stringify(events)).not.toMatch(/private-fixture-body|fixture-generation-id/);
});

it('does not register unsampled generation IDs', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.9);
  const info = vi.fn();
  const request = { id: 'fixture-request-miss', log: { info } } as unknown as FastifyRequest;
  traceSend(request, 'generation', () => bindSendGeneration('fixture-unsampled'));
  expect(startStreamTiming(request, 'fixture-unsampled')).toBeUndefined();
  expect(info).not.toHaveBeenCalled();
});
