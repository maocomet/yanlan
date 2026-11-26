import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import { requireSession } from '../routes/session-guard.js';
import { MAX_VOICE_BYTES } from '../voice-input/adapter.js';
import type { CallService } from './service.js';

export function registerCallRoutes(app: FastifyInstance, service: CallService): void {
  const auth = async (
    req: Parameters<typeof requireSession>[0],
    reply: { header: (k: string, v: string) => unknown },
  ): Promise<string> => {
    const userId = requireSession(req).userId;
    await service.authorize(userId);
    reply.header('cache-control', 'private, no-store');
    return userId;
  };

  app.post(
    '/api/v1/conversations/:conversationId/calls',
    {
      schema: {
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            operation_key: { type: 'string', minLength: 1, maxLength: 160 },
            initiated_by: { enum: ['user', 'assistant'] },
          },
        },
      },
    },
    async (req, reply) => {
      const userId = await auth(req, reply);
      const { conversationId } = req.params as { conversationId: string };
      const body = (req.body ?? {}) as {
        operation_key?: string;
        initiated_by?: 'user' | 'assistant';
      };
      const headerKey =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key'].trim()
          : undefined;
      const opKey = body.operation_key ?? headerKey;
      const result = await service.startCall(
        userId,
        conversationId,
        opKey,
        body.initiated_by ?? 'user',
      );
      reply.code(201);
      return result;
    },
  );

  app.get('/api/v1/conversations/:conversationId/active-call', async (req, reply) => {
    const userId = await auth(req, reply);
    const { conversationId } = req.params as { conversationId: string };
    const query = (req.query ?? {}) as { include_recent_ended?: string };
    return service.getActiveCall(userId, conversationId, query.include_recent_ended === '1');
  });

  app.get('/api/v1/calls/:callId', async (req, reply) => {
    const userId = await auth(req, reply);
    const { callId } = req.params as { callId: string };
    return service.getCall(userId, callId);
  });

  app.post(
    '/api/v1/calls/:callId/speech-activity',
    {
      schema: {
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            speaking: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const userId = await auth(req, reply);
      const { callId } = req.params as { callId: string };
      return service.recordSpeechActivity(userId, callId);
    },
  );

  app.post(
    '/api/v1/calls/:callId/interrupt',
    {
      schema: {
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            turn_id: { type: 'string', minLength: 1, maxLength: 64 },
            played_segment_index: { type: 'integer', minimum: -1, maximum: 1000 },
            played_char_offset: { type: 'integer', minimum: 0, maximum: 500000 },
            heard_text: { type: 'string', maxLength: 262144 },
          },
        },
      },
    },
    async (req, reply) => {
      const userId = await auth(req, reply);
      const { callId } = req.params as { callId: string };
      const body = (req.body ?? {}) as {
        turn_id?: string;
        played_segment_index?: number;
        played_char_offset?: number;
        heard_text?: string;
      };
      return service.interrupt(userId, callId, body);
    },
  );

  app.post('/api/v1/calls/:callId/turns', async (req, reply) => {
    const userId = await auth(req, reply);
    const { callId } = req.params as { callId: string };
    const headerKey =
      typeof req.headers['idempotency-key'] === 'string'
        ? req.headers['idempotency-key'].trim()
        : undefined;

    let audioBytes: Buffer | undefined;
    let mimeType: string | undefined;
    let idempotencyKey = headerKey ?? '';
    let candidateId: string | undefined;
    let candidateStats: unknown;
    let vadMs: number | undefined;
    let vadTailMs: number | undefined;
    let interrupt:
      | {
          turn_id?: string;
          played_segment_index?: number;
          played_char_offset?: number;
          heard_text?: string;
        }
      | undefined;

    const contentType = String(req.headers['content-type'] ?? '');
    if (contentType.includes('multipart/form-data')) {
      const parts = req.parts();
      for await (const part of parts) {
        if (part.type === 'file') {
          if (audioBytes !== undefined) {
            part.file.resume();
            throw new AppError('validation_error', { message: 'only one audio file allowed per turn' });
          }
          mimeType = part.mimetype;
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const chunk of part.file) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > MAX_VOICE_BYTES) {
              throw new AppError('payload_too_large', {
                message: 'call turn audio exceeds limit',
                userMessage: '单段语音超过 8 MiB 上限',
              });
            }
            chunks.push(buf);
          }
          audioBytes = Buffer.concat(chunks);
        } else {
          const val = String(part.value ?? '').trim();
          if (part.fieldname === 'idempotency_key' && val) idempotencyKey = val;
          else if(part.fieldname==='candidate_stats' && val.length<=512) {
            try {candidateStats=JSON.parse(val);} catch { /* optional diagnostics */ }
          }
          else if (part.fieldname === 'candidate_id') candidateId=val;
          else if (part.fieldname === 'vad_ms' && val) vadMs = Number(val);
          else if (part.fieldname === 'vad_tail_ms' && val) vadTailMs = Number(val);
          else if (part.fieldname === 'interrupt' && val) {
            try {
              interrupt = JSON.parse(val);
            } catch {
              // ignore malformed optional interrupt JSON
            }
          }
        }
      }
    } else {
      const body = (req.body ?? {}) as {
        candidate_id?: string;
        audio_base64?: string;
        mime_type?: string;
        idempotency_key?: string;
        vad_ms?: number;
        vad_tail_ms?: number;
        interrupt?: {
          turn_id?: string;
          played_segment_index?: number;
          played_char_offset?: number;
          heard_text?: string;
        };
      };
      if (typeof body.idempotency_key === 'string' && body.idempotency_key.trim()) {
        idempotencyKey = body.idempotency_key.trim();
      }
      if (typeof body.audio_base64 === 'string') {
        audioBytes = Buffer.from(body.audio_base64, 'base64');
      }
      candidateId = body.candidate_id;
      mimeType = body.mime_type;
      vadMs = body.vad_ms;
      vadTailMs = body.vad_tail_ms;
      interrupt = body.interrupt;
    }

    if (!audioBytes || audioBytes.length === 0) {
      throw new AppError('validation_error', {
        message: 'missing audio payload for call turn',
        userMessage: '未收到有效语音数据',
      });
    }
    if (!idempotencyKey) {
      throw new AppError('validation_error', {
        message: 'missing idempotency_key for call turn',
        userMessage: '缺少语音轮次幂等标识',
      });
    }

    const result = await service.submitTurn(userId, callId, {
      audioBytes,
      mimeType,
      idempotencyKey,
      candidateId,
      candidateStats,
      vadMs,
      vadTailMs,
      interrupt,
    });
    reply.code(result.ignored ? 200 : 201);
    return candidateId ? {...result,candidate_id:candidateId,outcome:result.ignored?'ignored':'accepted'} : result;
  });

  app.post(
    '/api/v1/calls/:callId/turns/:turnId/progress',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            played_segment_index: { type: 'integer', minimum: -1, maximum: 1000 },
            played_char_offset: { type: 'integer', minimum: 0, maximum: 500000 },
            heard_text: { type: 'string', maxLength: 262144 },
            completed: { type: 'boolean' },
            first_play_ms: { type: 'number', minimum: 0, maximum: 600000 },
            client_first_audio_byte_ms: { type: 'number', minimum: 0, maximum: 600000 },
            client_decode_ms: { type: 'number', minimum: 0, maximum: 600000 },
          },
        },
      },
    },
    async (req, reply) => {
      const userId = await auth(req, reply);
      const { callId, turnId } = req.params as { callId: string; turnId: string };
      const body = (req.body ?? {}) as {
        played_segment_index?: number;
        played_char_offset?: number;
        heard_text?: string;
        completed?: boolean;
        first_play_ms?: number;
        client_first_audio_byte_ms?: number;
        client_decode_ms?: number;
      };
      return service.reportProgress(userId, callId, turnId, body);
    },
  );

  app.get('/api/v1/calls/:callId/events', async (req, reply) => {
    const userId = await auth(req, reply);
    const { callId } = req.params as { callId: string };
    const query = (req.query ?? {}) as { last_event_id?: string };
    const rawCursor =
      typeof req.headers['last-event-id'] === 'string'
        ? req.headers['last-event-id']
        : query.last_event_id;
    const parsedCursor = rawCursor !== undefined && /^\d+$/.test(rawCursor.trim()) ? Number(rawCursor.trim()) : undefined;

    const subscription = await service.prepareEventSubscription(userId, callId, parsedCursor);
    const socket = reply.raw;
    reply.hijack();
    socket.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    const writeFrame = (frame: { id?: number; event: string; data: unknown }) => {
      if (closed || socket.destroyed || socket.writableEnded) return;
      const idLine = frame.id !== undefined ? `id: ${frame.id}\n` : '';
      socket.write(`${idLine}event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
    };

    for (const initial of subscription.initialFrames) {
      writeFrame(initial);
    }

    if (subscription.terminal) {
      closed = true;
      socket.end();
      return reply;
    }

    const pingTimer = setInterval(() => {
      writeFrame({ event: 'ping', data: { t: Date.now() } });
    }, 20_000);
    pingTimer.unref();

    const unsubscribe = subscription.subscribe((frame) => {
      writeFrame(frame);
      if (frame.event === 'call.ended') {
        cleanup(true);
      }
    });

    const cleanup = (gracefulEnd = false) => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      unregisterCloser();
      unsubscribe();
      if (!socket.destroyed && !socket.writableEnded) {
        if (gracefulEnd) socket.end();
        else socket.destroy();
      }
    };
    const unregisterCloser = service.registerStreamCloser(() => cleanup(false));

    socket.on('close', () => cleanup(false));
    socket.on('error', () => cleanup(false));
    return reply;
  });

  app.get('/api/v1/calls/:callId/turns/:turnId/segments/:segmentId/stream', async (req, reply) => {
    const userId = await auth(req, reply);
    const { callId, turnId, segmentId } = req.params as {
      callId: string;
      turnId: string;
      segmentId: string;
    };
    const source = await service.getSegmentAudioStream(userId, callId, turnId, segmentId);
    if (source.type === 'file') {
      return reply
        .header('content-type', 'audio/mpeg')
        .header('content-length', String(source.buffer.length))
        .header('x-content-type-options', 'nosniff')
        .send(source.buffer);
    }

    const socket = reply.raw;
    reply.hijack();
    socket.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'private, no-store, no-transform',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    let unsubscribe: (() => void) | undefined;
    const cleanup = (gracefulEnd = false) => {
      if (closed) return;
      closed = true;
      unregisterCloser();
      unsubscribe?.();
      unsubscribe = undefined;
      if (!socket.destroyed && !socket.writableEnded) {
        if (gracefulEnd) socket.end();
        else socket.destroy();
      }
    };
    const unregisterCloser = service.registerStreamCloser(() => cleanup(false));

    socket.on('close', () => cleanup(false));
    socket.on('error', () => cleanup(false));

    unsubscribe = source.stream.subscribe((evt) => {
      if (closed) return;
      if (evt.chunk && evt.chunk.length > 0) {
        socket.write(evt.chunk);
      }
      if (evt.done) {
        cleanup(true);
      } else if (evt.error) {
        cleanup(false);
      }
    });

    return reply;
  });

  app.get('/api/v1/calls/:callId/turns/:turnId/segments/:segmentId/audio', async (req, reply) => {
    const userId = await auth(req, reply);
    const { callId, turnId, segmentId } = req.params as {
      callId: string;
      turnId: string;
      segmentId: string;
    };
    const bytes = await service.getSegmentAudio(userId, callId, turnId, segmentId);
    return reply
      .header('content-type', 'audio/mpeg')
      .header('content-length', String(bytes.length))
      .header('x-content-type-options', 'nosniff')
      .send(bytes);
  });

  app.post(
    '/api/v1/calls/:callId/hangup',
    {
      schema: {
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            reason: { enum: ['user_hangup', 'assistant_hangup', 'idle_timeout', 'error'] },
            played_segment_index: { type: 'integer', minimum: -1, maximum: 1000 },
            played_char_offset: { type: 'integer', minimum: 0, maximum: 500000 },
            heard_text: { type: 'string', maxLength: 262144 },
          },
        },
      },
    },
    async (req, reply) => {
      const userId = await auth(req, reply);
      const { callId } = req.params as { callId: string };
      const body = (req.body ?? {}) as {
        reason?: 'user_hangup' | 'assistant_hangup' | 'idle_timeout' | 'error';
        played_segment_index?: number;
        played_char_offset?: number;
        heard_text?: string;
      };
      return service.hangup(userId, callId, body);
    },
  );
}
