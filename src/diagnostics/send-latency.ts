import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

type Operation = 'message' | 'generation' | 'stream';
interface Trace {
  log: FastifyRequest['log'];
  requestId: string;
  operation: Operation;
  started: number;
  generationRef?: string;
  runtimeDispatched?: number;
  firstText?: boolean;
  remaining: number;
}

const traces = new AsyncLocalStorage<Trace>();
const requests = new WeakMap<FastifyRequest, Trace>();
const sampledGenerations = new Map<string, string>();
const correlationSalt = randomBytes(32);
const sampleRate = 0.0625;
const maxSampledGenerations = 512;

function emit(trace: Trace, phase: string, ms: number, rows?: number) {
  if (trace.remaining-- <= 0) return;
  trace.log.info({
    event: 'chat_send_latency',
    request_id: trace.requestId,
    generation_ref: trace.generationRef,
    operation: trace.operation,
    phase,
    elapsed_ms: Math.round(ms * 10) / 10,
    ...(rows === undefined ? {} : { rows }),
  }, 'chat send latency');
}

export function traceSend<T>(
  request: FastifyRequest, operation: 'message' | 'generation', run: () => T,
): T {
  if (Math.random() >= sampleRate) return run();
  const trace: Trace = { log: request.log, requestId: request.id, operation, started: performance.now(), remaining: 48 };
  requests.set(request, trace);
  return traces.run(trace, run);
}

export function bindSendGeneration(id: string) {
  const trace = traces.getStore();
  if (trace?.operation !== 'generation' || trace.generationRef) return;
  const ref = createHmac('sha256', correlationSalt).update(id).digest('hex').slice(0, 20);
  trace.generationRef = ref;
  sampledGenerations.set(id, ref);
  if (sampledGenerations.size > maxSampledGenerations) {
    const oldest = sampledGenerations.keys().next().value;
    if (oldest) sampledGenerations.delete(oldest);
  }
}

export function reportSendResponse(request: FastifyRequest, reply: FastifyReply) {
  const trace = requests.get(request);
  if (!trace) return;
  emit(trace, reply.statusCode === 202 ? 'http_202' : 'http_response', reply.elapsedTime);
}

export function startSendPhase(phase: string): ((rows?: number) => void) | undefined {
  const trace = traces.getStore();
  if (!trace || trace.remaining <= 0) return undefined;
  const start = performance.now();
  return (rows) => emit(trace, phase, performance.now() - start, rows);
}

export async function timeSendPhase<T>(phase: string, run: () => T | Promise<T>): Promise<T> {
  const done = startSendPhase(phase);
  try {
    return await run();
  } finally {
    done?.();
  }
}

export function markSendDispatch() {
  const trace = traces.getStore();
  if (!trace || trace.runtimeDispatched !== undefined) return;
  trace.runtimeDispatched = performance.now();
  emit(trace, 'request_to_runtime_dispatch', trace.runtimeDispatched - trace.started);
}

export function markFirstPersistedText() {
  const trace = traces.getStore();
  if (!trace || trace.firstText) return;
  trace.firstText = true;
  const now = performance.now();
  emit(trace, 'request_to_persisted_text', now - trace.started);
  if (trace.runtimeDispatched !== undefined) {
    emit(trace, 'runtime_dispatch_to_persisted_text', now - trace.runtimeDispatched);
  }
}

export function startStreamTiming(request: FastifyRequest, generationId: string) {
  const ref = sampledGenerations.get(generationId);
  if (!ref) return undefined;
  const trace: Trace = { log: request.log, requestId: request.id, operation: 'stream', generationRef: ref, started: performance.now(), remaining: 2 };
  let first = true;
  return {
    headers: () => emit(trace, 'sse_headers_flushed', performance.now() - trace.started),
    frame: () => {
      if (!first) return;
      first = false;
      emit(trace, 'sse_first_frame_written', performance.now() - trace.started);
    },
  };
}
