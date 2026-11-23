import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import type { Database, DbClient } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import type { ProviderConnectionSecretService } from '../secret/index.js';
import {
  ConversationRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MessageRepository,
} from '../repository/index.js';
import { ManagedMemoryService } from '../managed-memory/service.js';
import { ulid } from '../types/ulid.js';
import {
  earsFromEnvironment,
  MAX_VOICE_BYTES,
  processVoice,
  sttFromEnvironment,
  VoiceInputError,
  type VoiceInputResult,
  type VoiceTransport,
} from '../voice-input/adapter.js';
import { probeRecordedAudio } from '../voice-input/probe.js';
import { synthesize, type VoiceConfig } from '../tts/provider.js';
import type { VoiceService } from '../tts/service.js';
import type { GenerationAbortService } from '../chat/abort.js';
import type { GenerationCreateService } from '../chat/generation-create.js';
import type { RuntimeSnapshot } from '../chat/types.js';
import { currentEpoch } from '../rotation/epoch.js';
import { recordEpochRecallDeliveries } from '../context/recall-epoch-ledger.js';
import { measureContext } from '../rotation/auto-trigger.js';
import type { RotationService } from '../rotation/service.js';
import {
  computeHeardUnheard,
  extractSpeakableSegments,
  parseCallOutput,
  type CallTtsSegment,
} from './parser.js';

export const DEFAULT_CALL_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
export const STALE_ACTIVE_TURN_MS = 90 * 1000; // 90 seconds safety cap for dead tasks

export const CALL_STARTED_INSTRUCTION =
  '[内部通话状态：猫猫已与你接通实时语音电话。在通话结束前，请全程使用自然口语、简短句子回应，系统会自动将你的回复逐句合成为语音播放；请不要输出 [voice]...[/voice] 标签、不要输出舞台动作或神态括号（如“（笑）”“（耳朵竖起来）”）以及任何表情包标记（如“<表情：...>”）。如果在通话中聊完告别、你决定主动挂断电话，请在自然告别语的末尾附上控制标记 <通话：挂断>（仅在确定主动挂断时输出）。]';

export const CALL_ENDED_INSTRUCTION =
  '[内部通话状态：语音电话已挂断结束，现在回到普通文字聊天，请恢复正常的文字聊天表达习惯。]';

export function buildCallInterruptedInstruction(heardText: string, unheardText: string): string {
  const heard = heardText.trim();
  const unheard = unheardText.trim();
  if (heard) {
    return `[内部通话事件：你上一轮语音回复在说到“${heard.slice(-120)}”之后被猫猫插话打断。猫猫只听到了这一句及之前的内容，没有听到后续未播放的部分${unheard ? `（未听见内容：“${unheard.slice(0, 240)}”）` : ''}；请勿假设她已经听见未播放的后半段。]`;
  }
  return `[内部通话事件：你上一轮语音回复刚开始播放就被猫猫插话打断，猫猫没有听到你上一轮说的内容${unheard ? `（未听见内容：“${unheard.slice(0, 240)}”）` : ''}；请勿假设她已经听见。]`;
}

export interface CallSessionRow extends Record<string, unknown> {
  id: string;
  conversation_id: string;
  agent_id: string;
  owner_user_id: string;
  operation_key: string | null;
  status: 'active' | 'ended';
  end_reason: 'user_hangup' | 'assistant_hangup' | 'idle_timeout' | 'conflict' | 'error' | null;
  started_event_injected_generation_id: string | null;
  ended_event_pending: boolean;
  ended_event_injected_generation_id: string | null;
  rotation_deferred: boolean;
  deferred_epoch_key: string | null;
  post_call_text_rounds_required: number;
  post_call_text_rounds_completed: number;
  post_call_generation_ids: string[];
  active_turn_id: string | null;
  last_user_speech_at: Date | string;
  metadata: Record<string, unknown>;
  started_at: Date | string;
  ended_at: Date | string | null;
  updated_at: Date | string;
}

export interface CallTurnRow extends Record<string, unknown> {
  id: string;
  call_id: string;
  conversation_id: string;
  turn_seq: number;
  idempotency_key: string;
  user_message_id: string | null;
  assistant_message_id: string | null;
  generation_id: string | null;
  transcript_text: string;
  transcript_source: string | null;
  tone_data: { emotion?: string; hint?: string } | null;
  raw_text: string;
  speakable_text: string;
  tts_segments: CallTtsSegment[];
  played_segment_index: number;
  played_char_offset: number;
  heard_text: string;
  unheard_text: string;
  interrupted: boolean;
  interrupted_at: Date | string | null;
  interrupt_reminded_generation_id: string | null;
  assistant_hangup_requested: boolean;
  assistant_hangup_cancelled: boolean;
  using_tool: string | null;
  status: 'transcribing' | 'generating' | 'speaking' | 'completed' | 'interrupted' | 'failed';
  error_code: string | null;
  timings: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface CallServiceDeps {
  db: Database;
  connections?: ProviderConnectionSecretService;
  voice?: VoiceService;
  createGeneration: () => GenerationCreateService | undefined;
  abortGeneration: () => GenerationAbortService | undefined;
  rotation: () => RotationService | undefined;
  beforeNormal?: (conversationId: string) => Promise<void | (() => void)>;
  directory: string;
  voiceInputTransport?: VoiceTransport;
  idleTimeoutMs?: number;
  syncNotifier?: { bump(): void };
}

function toIso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function segmentDigest(callId: string, turnId: string, index: number, text: string): string {
  return createHash('sha256').update(JSON.stringify([callId, turnId, index, text])).digest('hex');
}

function detectAudioMimeFromBytes(bytes: Buffer, fallbackMime?: string): string | undefined {
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WAVE') {
    return 'audio/wav';
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'audio/webm';
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (bytes.length >= 8 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    return 'audio/mp4';
  }
  if (
    (bytes.length >= 3 && bytes.subarray(0, 3).toString('ascii') === 'ID3') ||
    (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  ) {
    return 'audio/mpeg';
  }
  if (fallbackMime && ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/wav', 'audio/mpeg'].includes(fallbackMime.split(';')[0]!.trim())) {
    return fallbackMime.split(';')[0]!.trim();
  }
  return undefined;
}

export class CallService {
  readonly idleTimeoutMs: number;
  private timer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  private readonly activeTtsControllers = new Map<string, Set<AbortController>>();
  private readonly runningTtsLoops = new Set<string>();
  private readonly hangupFallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: CallServiceDeps) {
    this.idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_CALL_IDLE_TIMEOUT_MS;
  }

  private get db(): Database {
    return this.deps.db;
  }

  private get tempDir(): string {
    return path.join(this.deps.directory, 'tmp');
  }

  private get ttsDir(): string {
    return path.join(this.deps.directory, 'tts');
  }

  start(): void {
    if (this.timer) return;
    void this.recover().catch(() => undefined);
    this.timer = setInterval(() => {
      void this.sweepIdleCalls().catch(() => undefined);
    }, 5000);
    this.timer.unref();
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const timer of this.hangupFallbackTimers.values()) {
      clearTimeout(timer);
    }
    this.hangupFallbackTimers.clear();
    for (const controllers of this.activeTtsControllers.values()) {
      for (const c of controllers) c.abort();
    }
    this.activeTtsControllers.clear();
  }

  async authorize(userId: string): Promise<void> {
    await new ManagedMemoryService(this.db).authorizeUser(userId);
  }

  async recover(now = new Date()): Promise<void> {
    await this.sweepIdleCalls(now);
    // Recover any turns whose generation finished or was interrupted across restart
    const orphanedTurns = (
      await this.db.execute<CallTurnRow>(
        sql`SELECT t.* FROM call_turn_v1 t JOIN call_session_v1 s ON s.id = t.call_id
            WHERE t.status IN ('transcribing', 'generating')
              AND (s.status = 'ended' OR t.updated_at < ${new Date(now.getTime() - STALE_ACTIVE_TURN_MS)})
            LIMIT 50`,
      )
    ).rows;
    for (const t of orphanedTurns) {
      await this.db.execute(
        sql`UPDATE call_turn_v1
            SET status = CASE WHEN interrupted THEN 'interrupted' ELSE 'failed' END,
                error_code = coalesce(error_code, 'stream_interrupted'),
                updated_at = now()
            WHERE id = ${t.id} AND status IN ('transcribing', 'generating')`,
      );
    }
  }

  /**
   * Server-side 10-minute no-user-speech automatic hangup (Section 6.2).
   * Coordinates with in-flight turns so a genuine ongoing user turn/generation is not race-cut,
   * while bounding stale turns (> 90s) so a dead task can never block hangup forever.
   */
  async sweepIdleCalls(now = new Date()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    let endedCount = 0;
    try {
      const cutoff = new Date(now.getTime() - this.idleTimeoutMs);
      const staleTurnCutoff = new Date(now.getTime() - STALE_ACTIVE_TURN_MS);
      const candidates = (
        await this.db.execute<CallSessionRow>(
          sql`SELECT * FROM call_session_v1
              WHERE status = 'active' AND last_user_speech_at <= ${cutoff}
              ORDER BY last_user_speech_at ASC
              LIMIT 20`,
        )
      ).rows;
      for (const c of candidates) {
        const didEnd = await this.db.transaction(async (tx) => {
          const locked = (
            await tx.execute<CallSessionRow>(
              sql`SELECT * FROM call_session_v1 WHERE id = ${c.id} FOR UPDATE`,
            )
          ).rows[0];
          if (!locked || locked.status !== 'active') return false;
          const lastSpeech = new Date(locked.last_user_speech_at);
          if (lastSpeech.getTime() > now.getTime() - this.idleTimeoutMs) return false;

          // Check if there is a non-stale active turn still in-flight
          const activeTurn = (
            await tx.execute<CallTurnRow>(
              sql`SELECT * FROM call_turn_v1
                  WHERE call_id = ${c.id}
                    AND status IN ('transcribing', 'generating', 'speaking')
                    AND updated_at > ${staleTurnCutoff}
                  ORDER BY turn_seq DESC LIMIT 1`,
            )
          ).rows[0];
          if (activeTurn) {
            // Also check if generation is genuinely active
            if (activeTurn.generation_id) {
              const gen = await new GenerationRepository(tx).findById(activeTurn.generation_id);
              if (gen && ['pending', 'running', 'streaming'].includes(gen.status)) {
                return false;
              }
            } else if (activeTurn.status === 'transcribing') {
              return false;
            }
          }

          await this.finalizeCallEndInTx(tx, locked, 'idle_timeout', now);
          return true;
        });
        if (didEnd) {
          endedCount += 1;
          this.cancelCallTts(c.id);
          await this.cleanupCallTtsFiles(c.id);
          this.deps.syncNotifier?.bump();
        }
      }
      return endedCount;
    } finally {
      this.sweeping = false;
    }
  }

  private async checkSingleCallIdleTimeout(callId: string, now = new Date()): Promise<void> {
    const row = (
      await this.db.execute<CallSessionRow>(sql`SELECT * FROM call_session_v1 WHERE id = ${callId}`)
    ).rows[0];
    if (!row || row.status !== 'active') return;
    if (new Date(row.last_user_speech_at).getTime() <= now.getTime() - this.idleTimeoutMs) {
      await this.sweepIdleCalls(now);
    }
  }

  private async finalizeCallEndInTx(
    tx: DbClient,
    lockedCall: CallSessionRow,
    reason: 'user_hangup' | 'assistant_hangup' | 'idle_timeout' | 'conflict' | 'error',
    now = new Date(),
  ): Promise<CallSessionRow> {
    const endedEventPending = Boolean(lockedCall.started_event_injected_generation_id);
    const epoch = await currentEpoch(tx, lockedCall.conversation_id);
    const epochKey = epoch?.id ?? 'initial';

    // Check if auto-rotation was already queued/waiting or threshold reached during the call
    let rotationDeferred = lockedCall.rotation_deferred;
    if (!rotationDeferred) {
      const queuedAuto = (
        await tx.execute(
          sql`SELECT id FROM rotation_task_v1
              WHERE conversation_id = ${lockedCall.conversation_id}
                AND mode = 'auto'
                AND status IN ('queued', 'waiting', 'retry_wait')
              LIMIT 1`,
        )
      ).rows.length > 0;
      if (queuedAuto) rotationDeferred = true;
    }

    const requiredRounds = rotationDeferred ? Math.max(2, lockedCall.post_call_text_rounds_required || 2) : 0;
    const effectiveReason = (lockedCall.end_reason ?? reason) as
      | 'user_hangup'
      | 'assistant_hangup'
      | 'idle_timeout'
      | 'conflict'
      | 'error';
    const startedDate =
      lockedCall.started_at instanceof Date ? lockedCall.started_at : new Date(lockedCall.started_at);
    const endedDate =
      lockedCall.ended_at instanceof Date
        ? lockedCall.ended_at
        : lockedCall.ended_at
          ? new Date(lockedCall.ended_at)
          : now;
    const durationSeconds = Math.max(
      1,
      Math.round((endedDate.getTime() - startedDate.getTime()) / 1000),
    );
    const initiatedBy =
      (lockedCall.metadata as { initiated_by?: string } | null)?.initiated_by === 'assistant'
        ? 'assistant'
        : 'user';
    const callMetaPatch = {
      initiated_by: initiatedBy,
      duration_seconds: durationSeconds,
    };

    const updated = (
      await tx.execute<CallSessionRow>(
        sql`UPDATE call_session_v1
            SET status = 'ended',
                end_reason = coalesce(end_reason, ${reason}),
                ended_event_pending = ${endedEventPending},
                rotation_deferred = ${rotationDeferred},
                deferred_epoch_key = CASE WHEN ${rotationDeferred} THEN coalesce(deferred_epoch_key, ${epochKey}) ELSE deferred_epoch_key END,
                post_call_text_rounds_required = ${requiredRounds},
                active_turn_id = NULL,
                metadata = coalesce(metadata, '{}'::jsonb) || ${JSON.stringify(callMetaPatch)}::jsonb,
                ended_at = coalesce(ended_at, ${now}),
                updated_at = ${now}
            WHERE id = ${lockedCall.id}
            RETURNING *`,
      )
    ).rows[0]!;

    const summaryEventPatch = {
      call_id: lockedCall.id,
      call_status: 'ended',
      end_reason: effectiveReason,
      duration_seconds: durationSeconds,
      initiated_by: initiatedBy,
      call_started_at: startedDate.toISOString(),
      call_ended_at: endedDate.toISOString(),
    };

    const existingCallMessages = (
      await tx.execute<{ id: string }>(
        sql`SELECT id FROM message
            WHERE conversation_id = ${lockedCall.conversation_id}
              AND source_event->>'call_id' = ${lockedCall.id}
              AND deleted_at IS NULL`,
      )
    ).rows;

    if (existingCallMessages.length > 0) {
      await tx.execute(
        sql`UPDATE message
            SET source_event = coalesce(source_event, '{}'::jsonb) || ${JSON.stringify(summaryEventPatch)}::jsonb
            WHERE conversation_id = ${lockedCall.conversation_id}
              AND source_event->>'call_id' = ${lockedCall.id}`,
      );
    } else {
      const convRepo = new ConversationRepository(tx);
      await convRepo.lockById(lockedCall.conversation_id);
      const msgRepo = new MessageRepository(tx);
      const cseq = await msgRepo.nextConversationSeq(lockedCall.conversation_id);
      await msgRepo.create({
        id: ulid(),
        conversationId: lockedCall.conversation_id,
        conversationSeq: cseq,
        authorKind: initiatedBy === 'assistant' ? 'ai' : 'user',
        agentId: initiatedBy === 'assistant' ? lockedCall.agent_id : null,
        role: initiatedBy === 'assistant' ? 'assistant' : 'user',
        contentType: 'text',
        content: '语音通话',
        status: 'complete',
        sourceEvent: {
          kind: 'call_summary',
          ...summaryEventPatch,
        },
        createdAt: endedDate,
      });
      await convRepo.update(lockedCall.conversation_id, { lastMessageAt: endedDate });
    }

    return updated;
  }

  /**
   * Starts a new CallSession on `conversationId` (or idempotently returns the matching active session).
   * Never calls the model and never modifies System Prompt.
   */
  async startCall(
    userId: string,
    conversationId: string,
    operationKey?: string,
    initiatedBy: 'user' | 'assistant' = 'user',
  ): Promise<{ call: Record<string, unknown> }> {
    await this.authorize(userId);
    await this.sweepIdleCalls();

    const release = await this.deps.beforeNormal?.(conversationId);
    try {
      const row = await this.db.transaction(async (tx) => {
        const conv = await new ConversationRepository(tx).lockById(conversationId);
        if (!conv || conv.deletedAt !== null || conv.internalTaskId !== null) {
          throw new AppError('not_found', {
            message: 'conversation unavailable for voice call',
            userMessage: '当前聊天不可发起通话',
          });
        }
        await tx.execute(sql`SELECT id FROM ai_actor WHERE id = ${conv.agentId} FOR UPDATE`);
        const activeGen = await new GenerationRepository(tx).findActiveByConversation(conversationId);
        if (activeGen) {
          throw new AppError('generation_in_progress', {
            message: `conversation ${conversationId} has an active generation ${activeGen.id}`,
            userMessage: '当前聊天正在生成回复，请稍后再拨打或先停止生成',
            generationId: activeGen.id,
          });
        }

        const existingActive = (
          await tx.execute<CallSessionRow>(
            sql`SELECT * FROM call_session_v1 WHERE conversation_id = ${conversationId} AND status = 'active' FOR UPDATE`,
          )
        ).rows[0];
        if (existingActive) {
          if (operationKey && existingActive.operation_key === operationKey) {
            return existingActive;
          }
          throw new AppError('conflict', {
            message: `conversation ${conversationId} already has an active call ${existingActive.id}`,
            userMessage: '当前聊天已有进行中的语音通话',
          });
        }

        if (operationKey) {
          const priorByOp = (
            await tx.execute<CallSessionRow>(
              sql`SELECT * FROM call_session_v1 WHERE conversation_id = ${conversationId} AND operation_key = ${operationKey} LIMIT 1`,
            )
          ).rows[0];
          if (priorByOp) return priorByOp;
        }

        // Check if auto-rotation task is already pending/queued for this conversation
        const epoch = await currentEpoch(tx, conversationId);
        const epochKey = epoch?.id ?? 'initial';
        const pendingAutoRotation = (
          await tx.execute(
            sql`SELECT id FROM rotation_task_v1
                WHERE conversation_id = ${conversationId}
                  AND mode = 'auto'
                  AND status IN ('queued', 'waiting', 'retry_wait')
                LIMIT 1`,
          )
        ).rows.length > 0;

        const id = ulid();
        const now = new Date();
        const normalizedInitiator = initiatedBy === 'assistant' ? 'assistant' : 'user';
        const created = (
          await tx.execute<CallSessionRow>(
            sql`INSERT INTO call_session_v1 (
                  id, conversation_id, agent_id, owner_user_id, operation_key,
                  status, rotation_deferred, deferred_epoch_key, post_call_text_rounds_required,
                  metadata, last_user_speech_at, started_at, updated_at
                ) VALUES (
                  ${id}, ${conversationId}, ${conv.agentId}, ${userId}, ${operationKey ?? null},
                  'active', ${pendingAutoRotation}, ${pendingAutoRotation ? epochKey : null}, ${pendingAutoRotation ? 2 : 0},
                  ${JSON.stringify({ initiated_by: normalizedInitiator })}::jsonb, ${now}, ${now}, ${now}
                )
                RETURNING *`,
          )
        ).rows[0]!;
        return created;
      });

      const voiceConfig = await this.deps.voice?.freeze(row.agent_id);
      return {
        call: this.toCallDto(row, voiceConfig),
      };
    } finally {
      release?.();
    }
  }

  async getActiveCall(
    userId: string,
    conversationId: string,
    includeRecentEnded = false,
  ): Promise<{ call: Record<string, unknown> | null; active_turn: Record<string, unknown> | null }> {
    await this.authorize(userId);
    await this.sweepIdleCalls();

    let row = (
      await this.db.execute<CallSessionRow>(
        sql`SELECT * FROM call_session_v1
            WHERE conversation_id = ${conversationId} AND owner_user_id = ${userId} AND status = 'active'
            LIMIT 1`,
      )
    ).rows[0];

    if (!row && includeRecentEnded) {
      row = (
        await this.db.execute<CallSessionRow>(
          sql`SELECT * FROM call_session_v1
              WHERE conversation_id = ${conversationId} AND owner_user_id = ${userId} AND status = 'ended'
              ORDER BY ended_at DESC, id DESC
              LIMIT 1`,
        )
      ).rows[0];
    }

    if (!row) return { call: null, active_turn: null };
    const voiceConfig = await this.deps.voice?.freeze(row.agent_id);
    const activeTurn = row.active_turn_id
      ? (await this.db.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${row.active_turn_id}`)).rows[0]
      : (
          await this.db.execute<CallTurnRow>(
            sql`SELECT * FROM call_turn_v1 WHERE call_id = ${row.id} ORDER BY turn_seq DESC LIMIT 1`,
          )
        ).rows[0];
    return {
      call: this.toCallDto(row, voiceConfig),
      active_turn: activeTurn ? this.toTurnDto(activeTurn) : null,
    };
  }

  async getCall(
    userId: string,
    callId: string,
  ): Promise<{
    call: Record<string, unknown>;
    active_turn: Record<string, unknown> | null;
    turns: Array<Record<string, unknown>>;
  }> {
    await this.authorize(userId);
    await this.checkSingleCallIdleTimeout(callId);

    const row = (
      await this.db.execute<CallSessionRow>(
        sql`SELECT * FROM call_session_v1 WHERE id = ${callId} AND owner_user_id = ${userId}`,
      )
    ).rows[0];
    if (!row) {
      throw new AppError('not_found', { message: 'call session not found', userMessage: '通话不存在' });
    }
    const turns = (
      await this.db.execute<CallTurnRow>(
        sql`SELECT * FROM call_turn_v1 WHERE call_id = ${callId} ORDER BY turn_seq ASC`,
      )
    ).rows;
    const activeTurn =
      (row.active_turn_id ? turns.find((t) => t.id === row.active_turn_id) : undefined) ?? turns.at(-1) ?? null;
    const voiceConfig = await this.deps.voice?.freeze(row.agent_id);
    return {
      call: this.toCallDto(row, voiceConfig),
      active_turn: activeTurn ? this.toTurnDto(activeTurn) : null,
      turns: turns.map((t) => this.toTurnDto(t)),
    };
  }

  /**
   * Updates `last_user_speech_at` when confirmed user speech starts so the 10-minute idle timer
   * does not race with a user currently speaking a long utterance.
   */
  async recordSpeechActivity(
    userId: string,
    callId: string,
  ): Promise<{ call: Record<string, unknown> }> {
    await this.authorize(userId);
    await this.checkSingleCallIdleTimeout(callId);
    const updated = (
      await this.db.execute<CallSessionRow>(
        sql`UPDATE call_session_v1
            SET last_user_speech_at = now(), updated_at = now()
            WHERE id = ${callId} AND owner_user_id = ${userId} AND status = 'active'
            RETURNING *`,
      )
    ).rows[0];
    if (!updated) {
      const existing = (
        await this.db.execute<CallSessionRow>(
          sql`SELECT * FROM call_session_v1 WHERE id = ${callId} AND owner_user_id = ${userId}`,
        )
      ).rows[0];
      if (!existing) throw new AppError('not_found', { message: 'call not found' });
      return { call: this.toCallDto(existing) };
    }
    return { call: this.toCallDto(updated) };
  }

  /**
   * Barge-in / User Interruption (Section 5.3 & 6.1):
   * - Stops TTS synthesis for the interrupted turn immediately.
   * - Records actual `heard_text` and `unheard_text` based on client playback progress.
   * - Cancels any pending `assistant_hangup_requested` on that turn so the call continues!
   * - For non-external (API) models, if the generation is still streaming, finalizes the assistant message
   *   and completes the generation cleanly; for Claude P (`external`), never kills the CLI process,
   *   allowing the native session to finish safely while local audio is stopped immediately.
   */
  async interrupt(
    userId: string,
    callId: string,
    input: {
      turn_id?: string;
      played_segment_index?: number;
      played_char_offset?: number;
      heard_text?: string;
    } = {},
  ): Promise<{ call: Record<string, unknown>; turn: Record<string, unknown> | null }> {
    await this.authorize(userId);
    const result = await this.db.transaction(async (tx) => {
      const call = (
        await tx.execute<CallSessionRow>(
          sql`SELECT * FROM call_session_v1 WHERE id = ${callId} AND owner_user_id = ${userId} FOR UPDATE`,
        )
      ).rows[0];
      if (!call) {
        throw new AppError('not_found', { message: 'call session not found', userMessage: '通话不存在' });
      }
      if (call.status === 'ended') {
        const lastTurn = (
          await tx.execute<CallTurnRow>(
            sql`SELECT * FROM call_turn_v1 WHERE call_id = ${callId} ORDER BY turn_seq DESC LIMIT 1`,
          )
        ).rows[0];
        return { call, turn: lastTurn ?? null, generationToSettle: null as string | null };
      }

      const targetTurnId = input.turn_id ?? call.active_turn_id;
      const turn = targetTurnId
        ? (
            await tx.execute<CallTurnRow>(
              sql`SELECT * FROM call_turn_v1 WHERE id = ${targetTurnId} AND call_id = ${callId} FOR UPDATE`,
            )
          ).rows[0]
        : (
            await tx.execute<CallTurnRow>(
              sql`SELECT * FROM call_turn_v1 WHERE call_id = ${callId} ORDER BY turn_seq DESC LIMIT 1 FOR UPDATE`,
            )
          ).rows[0];

      const now = new Date();
      const updatedCall = (
        await tx.execute<CallSessionRow>(
          sql`UPDATE call_session_v1
              SET last_user_speech_at = ${now}, updated_at = ${now}
              WHERE id = ${callId}
              RETURNING *`,
        )
      ).rows[0]!;

      if (!turn) {
        return { call: updatedCall, turn: null, generationToSettle: null as string | null };
      }

      this.clearHangupFallbackTimer(turn.id);
      this.cancelTurnTts(turn.id);

      const segments = Array.isArray(turn.tts_segments) ? [...turn.tts_segments] : [];
      const progress = computeHeardUnheard(turn.speakable_text, segments, {
        playedSegmentIndex: input.played_segment_index ?? turn.played_segment_index,
        playedCharOffset: input.played_char_offset ?? turn.played_char_offset,
        heardText: input.heard_text ?? (turn.heard_text || undefined),
      });

      // Mark unplayed pending/processing segments as cancelled so they won't synthesize or play
      const updatedSegments = segments.map((seg) =>
        seg.index > progress.playedSegmentIndex && ['pending', 'processing'].includes(seg.status)
          ? { ...seg, status: 'failed' as const, error_code: 'tts_interrupted' }
          : seg,
      );

      const updatedTurn = (
        await tx.execute<CallTurnRow>(
          sql`UPDATE call_turn_v1
              SET interrupted = true,
                  interrupted_at = coalesce(interrupted_at, ${now}),
                  played_segment_index = ${progress.playedSegmentIndex},
                  played_char_offset = ${progress.playedCharOffset},
                  heard_text = ${progress.heardText},
                  unheard_text = ${progress.unheardText},
                  tts_segments = ${JSON.stringify(updatedSegments)}::jsonb,
                  assistant_hangup_cancelled = CASE WHEN assistant_hangup_requested THEN true ELSE assistant_hangup_cancelled END,
                  status = 'interrupted',
                  updated_at = ${now}
              WHERE id = ${turn.id}
              RETURNING *`,
        )
      ).rows[0]!;

      if (updatedTurn.assistant_message_id) {
        await tx.execute(
          sql`UPDATE message
              SET source_event = coalesce(source_event, '{}'::jsonb) || ${JSON.stringify({
                kind: 'call_turn',
                call_id: callId,
                turn_id: updatedTurn.id,
                interrupted: true,
                heard_text: progress.heardText,
                unheard_text: progress.unheardText,
              })}::jsonb
              WHERE id = ${updatedTurn.assistant_message_id}`,
        );
      }

      return {
        call: updatedCall,
        turn: updatedTurn,
        generationToSettle: updatedTurn.generation_id,
      };
    });

    if (result.generationToSettle) {
      await this.settleInterruptedGeneration(result.generationToSettle, result.turn?.id);
    }

    const freshTurn = result.turn
      ? (await this.db.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${result.turn.id}`)).rows[0] ??
        result.turn
      : null;

    this.deps.syncNotifier?.bump();
    return {
      call: this.toCallDto(result.call),
      turn: freshTurn ? this.toTurnDto(freshTurn) : null,
    };
  }

  /**
   * Safely settles an interrupted turn's Generation:
   * - Never kills a Claude P (`external`) process so native session integrity is preserved.
   * - For API providers, if still active after a short grace wait, finalizes any streaming assistant
   *   message as complete with an output link so the turn remains a valid 1-message assistant reply in history.
   */
  private async settleInterruptedGeneration(generationId: string, turnId?: string): Promise<void> {
    const gen = await new GenerationRepository(this.db).findById(generationId);
    if (!gen || !['pending', 'running', 'streaming'].includes(gen.status)) return;
    const snap = gen.runtimeSnapshot as RuntimeSnapshot;
    const isExternal = snap.runtime_type === 'external';

    // Wait briefly for in-flight stream to finish naturally (especially fast mocks or near-complete responses)
    const waitMs = isExternal ? 8000 : 300;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const cur = await new GenerationRepository(this.db).findById(generationId);
      if (!cur || !['pending', 'running', 'streaming'].includes(cur.status)) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    if (isExternal) {
      // Do not kill Claude P native process; if still running, callers wait at turn boundary.
      return;
    }

    const afterWait = await new GenerationRepository(this.db).findById(generationId);
    if (!afterWait || !['pending', 'running', 'streaming'].includes(afterWait.status)) return;

    // For non-external API providers still streaming after grace period:
    // Finalize the streaming assistant message (so it is preserved as 1 valid message in history/rotation),
    // create its output generation_message_link, mark generation completed, and cancel the upstream HTTP stream.
    await this.db.transaction(async (tx) => {
      const genRepo = new GenerationRepository(tx);
      const locked = await genRepo.lockById(generationId);
      if (!locked || !['pending', 'running', 'streaming'].includes(locked.status)) return;

      const msgRepo = new MessageRepository(tx);
      const linkRepo = new GenerationMessageLinkRepository(tx);
      const streamingMsgs = await msgRepo.listStreamingByConversation(locked.conversationId);
      const existingOutputs = await linkRepo.listOutputsByGeneration(generationId);

      if (streamingMsgs.length > 0) {
        let seq = existingOutputs.length;
        for (const m of streamingMsgs) {
          const content = m.content.trim() || '（被打断）';
          await msgRepo.update(m.id, { content, status: 'complete' });
          await tx.execute(
            sql`UPDATE message
                SET source_event = coalesce(source_event, '{}'::jsonb) || ${JSON.stringify({
                  kind: 'call_turn',
                  ...(turnId ? { turn_id: turnId } : {}),
                  interrupted: true,
                })}::jsonb
                WHERE id = ${m.id}`,
          );
          if (turnId) {
            await tx.execute(
              sql`UPDATE call_turn_v1 SET assistant_message_id = coalesce(assistant_message_id, ${m.id}) WHERE id = ${turnId}`,
            );
          }
          if (!existingOutputs.some((o) => o.messageId === m.id)) {
            seq += 1;
            await linkRepo.create({
              id: ulid(),
              generationId,
              messageId: m.id,
              direction: 'output',
              seqInGeneration: seq,
              isTrigger: false,
              roleSnapshot: 'assistant',
              contentSnapshot: content,
            });
          }
        }
      } else if (existingOutputs.length === 0) {
        await new ConversationRepository(tx).lockById(locked.conversationId);
        const cseq = await msgRepo.nextConversationSeq(locked.conversationId);
        const turnRow = turnId
          ? (await tx.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${turnId}`)).rows[0]
          : undefined;
        const fallbackText = turnRow?.heard_text || turnRow?.speakable_text || '（被打断）';
        const createdMsg = await msgRepo.create({
          id: ulid(),
          conversationId: locked.conversationId,
          conversationSeq: cseq,
          authorKind: 'ai',
          agentId: locked.agentId,
          role: 'assistant',
          contentType: 'text',
          content: fallbackText,
          status: 'complete',
          sourceEvent: {
            kind: 'call_turn',
            ...(turnRow ? { call_id: turnRow.call_id, turn_id: turnRow.id } : {}),
            interrupted: true,
          },
          createdAt: new Date(),
        });
        await linkRepo.create({
          id: ulid(),
          generationId,
          messageId: createdMsg.id,
          direction: 'output',
          seqInGeneration: 1,
          isTrigger: false,
          roleSnapshot: 'assistant',
          contentSnapshot: fallbackText,
        });
        if (turnId) {
          await tx.execute(
            sql`UPDATE call_turn_v1 SET assistant_message_id = ${createdMsg.id} WHERE id = ${turnId}`,
          );
        }
      }

      const settled = await genRepo.casTerminal(generationId, 'completed', new Date());
      if (settled) await recordEpochRecallDeliveries(tx, generationId);
    });

    // Best-effort abort of the underlying HTTP fetch stream now that DB state is completed
    await this.deps.abortGeneration()?.abort(generationId).catch(() => undefined);
  }

  /**
   * Ephemeral audio transcription via Ears / fallback STT.
   * NEVER saves raw audio to `attachment_asset` or persistent disk!
   * Temporary file for ffprobe is unconditionally deleted in `finally`.
   */
  private async transcribeEphemeralAudio(
    ownerUserId: string,
    audioBytes: Buffer,
    hintMime?: string,
  ): Promise<VoiceInputResult> {
    if (!audioBytes.length || audioBytes.length > MAX_VOICE_BYTES) {
      throw new AppError('validation_error', {
        message: 'call voice audio size invalid',
        userMessage: '语音片段大小无效，请重试',
      });
    }

    await mkdir(this.tempDir, { recursive: true, mode: 0o700 });
    const tempFile = path.join(this.tempDir, `call-ephemeral-${ulid()}.tmp`);
    await writeFile(tempFile, audioBytes, { mode: 0o600 });

    try {
      const probe = await probeRecordedAudio(tempFile);
      const detectedMime = probe?.mime ?? detectAudioMimeFromBytes(audioBytes, hintMime);
      if (!detectedMime) {
        throw new AppError('validation_error', {
          message: 'call voice audio format invalid',
          userMessage: '无法识别语音音频格式，请重新说话',
        });
      }

      let transport = this.deps.voiceInputTransport;
      if (!transport) {
        const row = (
          await this.db.execute(sql`SELECT selection FROM voice_preferences_v1 WHERE owner_id = ${ownerUserId}`)
        ).rows[0];
        const selection = row?.selection as { connection_id?: string; model?: string } | undefined;
        let stt: VoiceTransport['stt'];
        if (selection?.connection_id && selection.model && this.deps.connections) {
          const c = await this.deps.connections.findById(selection.connection_id);
          if (c?.enabled && c.provider === 'openai-compatible' && c.baseUrl && c.keyRef) {
            stt = {
              baseUrl: c.baseUrl,
              key: await this.deps.connections.resolveApiKeyByRefOrThrow(c.keyRef),
              model: selection.model,
            };
          }
        }
        transport = {
          stt: stt ?? (await sttFromEnvironment()),
          ears: await earsFromEnvironment(),
        };
      }

      try {
        return await processVoice(audioBytes, detectedMime, 'voice', transport);
      } catch (err) {
        const reason = err instanceof VoiceInputError ? err.reason : 'voice_processing_failed';
        // Secondary tone/analysis failure degrades gracefully to pure STT if STT is configured,
        // unless Ears explicitly rejected speaker identity.
        if (
          transport.stt &&
          reason !== 'voice_identity_or_analysis_rejected' &&
          reason !== 'voice_access_denied' &&
          reason !== 'stt_empty_result'
        ) {
          try {
            return await processVoice(audioBytes, detectedMime, 'stt', transport);
          } catch {
            // Fall through to standard error reporting below
          }
        }
        throw new AppError('provider_error', {
          message: reason,
          userMessage:
            reason === 'stt_empty_result'
              ? '没有听清刚才的话，请再说一次'
              : reason === 'stt_not_configured'
                ? '尚未配置 Ears 或语音转文字服务'
                : reason.includes('reject') || reason === 'voice_access_denied'
                  ? '语音验证未通过'
                  : '语音转写暂不可用，可继续说话重试或挂断',
          technicalDetails: { stage: 'call_voice_input', reason },
        });
      }
    } finally {
      // HARD REQUIREMENT: Delete raw audio immediately after transcription!
      await unlink(tempFile).catch(() => undefined);
    }
  }

  /**
   * Submits a natural user speech segment in an active call:
   * 1. Ephemerally transcribes audio via Ears/STT (or uses pre-verified idempotent turn).
   * 2. Updates `last_user_speech_at`, cancels any uncompleted assistant hangup.
   * 3. Creates user message in the shared conversation + triggers normal GenerationCreateService.
   */
  async submitTurn(
    userId: string,
    callId: string,
    input: {
      audioBytes: Buffer;
      mimeType?: string;
      idempotencyKey: string;
      vadMs?: number;
      interrupt?: {
        turn_id?: string;
        played_segment_index?: number;
        played_char_offset?: number;
        heard_text?: string;
      };
    },
  ): Promise<{
    call: Record<string, unknown>;
    turn: Record<string, unknown> | null;
    ignored?: boolean;
    reason?: string;
  }> {
    await this.authorize(userId);
    await this.checkSingleCallIdleTimeout(callId);

    const idemKey = input.idempotencyKey.trim();
    if (!idemKey || idemKey.length > 160) {
      throw new AppError('validation_error', { message: 'invalid idempotency_key' });
    }

    // 1. Idempotency check BEFORE transcription (never re-transcribe or re-bill!)
    const existingTurn = (
      await this.db.execute<CallTurnRow>(
        sql`SELECT * FROM call_turn_v1 WHERE call_id = ${callId} AND idempotency_key = ${idemKey} LIMIT 1`,
      )
    ).rows[0];
    if (existingTurn) {
      const callRow = (
        await this.db.execute<CallSessionRow>(
          sql`SELECT * FROM call_session_v1 WHERE id = ${callId} AND owner_user_id = ${userId}`,
        )
      ).rows[0];
      if (!callRow) throw new AppError('not_found', { message: 'call not found' });
      return {
        call: this.toCallDto(callRow),
        turn: this.toTurnDto(existingTurn),
      };
    }

    const callRow = (
      await this.db.execute<CallSessionRow>(
        sql`SELECT * FROM call_session_v1 WHERE id = ${callId} AND owner_user_id = ${userId}`,
      )
    ).rows[0];
    if (!callRow) {
      throw new AppError('not_found', { message: 'call session not found', userMessage: '通话不存在' });
    }
    if (callRow.status !== 'active') {
      throw new AppError('invalid_state', {
        message: `call ${callId} already ended (${callRow.end_reason ?? 'ended'})`,
        userMessage: '通话已结束',
      });
    }

    // 2. If user interrupted an ongoing/speaking turn, apply interrupt first
    if (input.interrupt || callRow.active_turn_id) {
      const prevTurn = callRow.active_turn_id
        ? (await this.db.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${callRow.active_turn_id}`)).rows[0]
        : undefined;
      if (input.interrupt || (prevTurn && ['generating', 'speaking'].includes(prevTurn.status))) {
        await this.interrupt(userId, callId, {
          turn_id: input.interrupt?.turn_id ?? prevTurn?.id,
          played_segment_index: input.interrupt?.played_segment_index,
          played_char_offset: input.interrupt?.played_char_offset,
          heard_text: input.interrupt?.heard_text,
        });
      }
    }

    // Update last_user_speech_at right before transcription so 10-min timer does not race
    await this.db.execute(
      sql`UPDATE call_session_v1 SET last_user_speech_at = now(), updated_at = now() WHERE id = ${callId} AND status = 'active'`,
    );

    // 3. Ephemeral transcription (raw audio deleted in finally)
    const sttStart = Date.now();
    let transcription: VoiceInputResult;
    try {
      transcription = await this.transcribeEphemeralAudio(userId, input.audioBytes, input.mimeType);
    } catch (err) {
      if (err instanceof AppError && (err.message === 'stt_empty_result' || err.message === 'voice_invalid_audio')) {
        const latestCall = (
          await this.db.execute<CallSessionRow>(sql`SELECT * FROM call_session_v1 WHERE id = ${callId}`)
        ).rows[0]!;
        return {
          call: this.toCallDto(latestCall),
          turn: null,
          ignored: true,
          reason: err.message,
        };
      }
      throw err;
    }
    const sttMs = Date.now() - sttStart;

    const cleanTranscript = transcription.text.replace(/\r\n?/g, '\n').trim();
    if (!cleanTranscript) {
      const latestCall = (
        await this.db.execute<CallSessionRow>(sql`SELECT * FROM call_session_v1 WHERE id = ${callId}`)
      ).rows[0]!;
      return {
        call: this.toCallDto(latestCall),
        turn: null,
        ignored: true,
        reason: 'empty_transcript',
      };
    }

    // 4. Wait briefly if a previous Generation on this conversation is still finishing (e.g. Claude P safe finish)
    const waitDeadline = Date.now() + 12000;
    while (Date.now() < waitDeadline) {
      const activeGen = await new GenerationRepository(this.db).findActiveByConversation(callRow.conversation_id);
      if (!activeGen) break;
      await this.settleInterruptedGeneration(activeGen.id);
      const stillActive = await new GenerationRepository(this.db).findActiveByConversation(callRow.conversation_id);
      if (!stillActive) break;
      await new Promise((r) => setTimeout(r, 60));
    }

    // 5. Create user message and call_turn_v1 in one transaction
    const turnCreation = await this.db.transaction(async (tx) => {
      const lockedCall = (
        await tx.execute<CallSessionRow>(
          sql`SELECT * FROM call_session_v1 WHERE id = ${callId} AND owner_user_id = ${userId} FOR UPDATE`,
        )
      ).rows[0];
      if (!lockedCall || lockedCall.status !== 'active') {
        throw new AppError('invalid_state', { message: 'call ended while transcribing', userMessage: '通话已结束' });
      }

      const duplicate = (
        await tx.execute<CallTurnRow>(
          sql`SELECT * FROM call_turn_v1 WHERE call_id = ${callId} AND idempotency_key = ${idemKey} LIMIT 1`,
        )
      ).rows[0];
      if (duplicate) {
        return { call: lockedCall, turn: duplicate, alreadyExisted: true };
      }

      // Cancel any pending assistant hangup on previous turns since user spoke again before hangup!
      await tx.execute(
        sql`UPDATE call_turn_v1
            SET assistant_hangup_cancelled = true, updated_at = now()
            WHERE call_id = ${callId} AND assistant_hangup_requested = true AND NOT assistant_hangup_cancelled`,
      );

      const convRepo = new ConversationRepository(tx);
      const conv = await convRepo.lockById(lockedCall.conversation_id);
      if (!conv || conv.deletedAt !== null) {
        throw new AppError('invalid_state', { message: 'conversation deleted', userMessage: '会话已不可用' });
      }

      const nextSeqRow = (
        await tx.execute<{ n: number }>(
          sql`SELECT coalesce(max(turn_seq), 0)::int + 1 AS n FROM call_turn_v1 WHERE call_id = ${callId}`,
        )
      ).rows[0]!;
      const turnSeq = Number(nextSeqRow.n);
      const turnId = ulid();
      const now = new Date();

      const msgRepo = new MessageRepository(tx);
      const cseq = await msgRepo.nextConversationSeq(lockedCall.conversation_id);
      const initiatedBy =
        (lockedCall.metadata as { initiated_by?: string } | null)?.initiated_by === 'assistant'
          ? 'assistant'
          : 'user';
      const callStartedIso = toIso(lockedCall.started_at);
      const userMsg = await msgRepo.create({
        id: ulid(),
        conversationId: lockedCall.conversation_id,
        conversationSeq: cseq,
        authorKind: 'user',
        role: 'user',
        contentType: 'text',
        content: cleanTranscript,
        status: 'complete',
        sourceEvent: {
          kind: 'call_turn',
          call_id: callId,
          turn_id: turnId,
          turn_seq: turnSeq,
          initiated_by: initiatedBy,
          ...(callStartedIso ? { call_started_at: callStartedIso } : {}),
          source: transcription.source,
          ...(transcription.tone ? { tone: transcription.tone } : {}),
        },
        createdAt: now,
      });
      await convRepo.update(lockedCall.conversation_id, { lastMessageAt: now });

      const timings: Record<string, unknown> = {
        ...(typeof input.vadMs === 'number' && Number.isFinite(input.vadMs) ? { vad_ms: Math.round(input.vadMs) } : {}),
        stt_ms: sttMs,
        turn_started_at_ms: Date.now(),
      };

      const createdTurn = (
        await tx.execute<CallTurnRow>(
          sql`INSERT INTO call_turn_v1 (
                id, call_id, conversation_id, turn_seq, idempotency_key,
                user_message_id, transcript_text, transcript_source, tone_data,
                status, timings, created_at, updated_at
              ) VALUES (
                ${turnId}, ${callId}, ${lockedCall.conversation_id}, ${turnSeq}, ${idemKey},
                ${userMsg.id}, ${cleanTranscript}, ${transcription.source}, ${transcription.tone ? JSON.stringify(transcription.tone) : null}::jsonb,
                'generating', ${JSON.stringify(timings)}::jsonb, ${now}, ${now}
              )
              RETURNING *`,
        )
      ).rows[0]!;

      const updatedCall = (
        await tx.execute<CallSessionRow>(
          sql`UPDATE call_session_v1
              SET active_turn_id = ${turnId},
                  last_user_speech_at = ${now},
                  updated_at = ${now}
              WHERE id = ${callId}
              RETURNING *`,
        )
      ).rows[0]!;

      return { call: updatedCall, turn: createdTurn, alreadyExisted: false };
    });

    if (turnCreation.alreadyExisted) {
      return {
        call: this.toCallDto(turnCreation.call),
        turn: this.toTurnDto(turnCreation.turn),
      };
    }

    // 6. Trigger normal GenerationCreateService on the shared conversation!
    const createSvc = this.deps.createGeneration();
    if (!createSvc) {
      throw new AppError('internal_error', { message: 'generation service unavailable' });
    }

    const contextStart = Date.now();
    try {
      const genResult = await createSvc.create({
        conversationId: turnCreation.call.conversation_id,
        triggerMessageIds: [turnCreation.turn.user_message_id!],
        call: {
          callId,
          turnId: turnCreation.turn.id,
          turnSeq: turnCreation.turn.turn_seq,
          tone: transcription.tone,
        },
      });
      const contextMs = Date.now() - contextStart;
      const updatedTurn = (
        await this.db.execute<CallTurnRow>(
          sql`UPDATE call_turn_v1
              SET generation_id = ${genResult.generationId},
                  timings = timings || ${JSON.stringify({ context_ms: contextMs })}::jsonb,
                  updated_at = now()
              WHERE id = ${turnCreation.turn.id}
              RETURNING *`,
        )
      ).rows[0]!;
      this.deps.syncNotifier?.bump();
      return {
        call: this.toCallDto(turnCreation.call),
        turn: this.toTurnDto(updatedTurn),
      };
    } catch (err) {
      const code = err instanceof AppError ? err.code : 'generation_create_failed';
      await this.db.execute(
        sql`UPDATE call_turn_v1
            SET status = 'failed', error_code = ${code}, updated_at = now()
            WHERE id = ${turnCreation.turn.id}`,
      );
      throw err;
    }
  }

  /**
   * Called inside GenerationLifecycleSink transaction on `text.delta` and `message.completed`
   * when `snapshot.call` is present.
   * Strips `<通话：挂断>` from visible message content, filters stage actions/stickers for `speakable_text`,
   * and creates low-latency sentence TTS segments in real time.
   */
  async write(
    db: DbClient,
    generationId: string,
    messageId: string,
    snapshot: RuntimeSnapshot,
    deltaOrFull: string,
    final = false,
  ): Promise<{ content: string; delta: string; segments: CallTtsSegment[] }> {
    const callInfo = snapshot.call;
    if (!callInfo) {
      return { content: deltaOrFull, delta: deltaOrFull, segments: [] };
    }

    const turn = (
      await db.execute<CallTurnRow>(
        sql`SELECT * FROM call_turn_v1 WHERE id = ${callInfo.turnId} FOR UPDATE`,
      )
    ).rows[0];
    if (!turn) {
      const parsed = parseCallOutput(deltaOrFull, final);
      return { content: parsed.visibleContent, delta: parsed.visibleContent, segments: [] };
    }

    const prevParsed = parseCallOutput(turn.raw_text, false);
    const raw = final ? deltaOrFull : turn.raw_text + deltaOrFull;
    const parsed = parseCallOutput(raw, final);

    const existingSegments = Array.isArray(turn.tts_segments) ? [...turn.tts_segments] : [];
    const lastEnd = existingSegments.length > 0 ? existingSegments[existingSegments.length - 1]!.speakable_end : 0;

    const voiceConfig = this.deps.voice?.options.enabled === false ? undefined : snapshot.voice;
    const canSynthesize = Boolean(voiceConfig && !turn.interrupted);

    const newPieces = extractSpeakableSegments(
      parsed.speakableText,
      lastEnd,
      existingSegments.length,
      final,
    );

    const timings = { ...(turn.timings || {}) };
    const startedMs = Number(timings.turn_started_at_ms || Date.now());
    if (newPieces.length > 0 && timings.first_segment_ms === undefined) {
      timings.first_segment_ms = Math.max(0, Date.now() - startedMs);
    }

    for (const piece of newPieces) {
      const idx = existingSegments.length;
      const segId = segmentDigest(callInfo.callId, turn.id, idx, piece.text);
      existingSegments.push({
        segment_id: segId,
        index: idx,
        text: piece.text,
        speakable_start: piece.start,
        speakable_end: piece.end,
        status: canSynthesize ? 'pending' : 'failed',
        ...(canSynthesize ? {} : { error_code: turn.interrupted ? 'tts_interrupted' : 'tts_unconfigured' }),
      });
    }

    const nextStatus =
      turn.interrupted
        ? 'interrupted'
        : existingSegments.length > 0 && canSynthesize
          ? 'speaking'
          : final
            ? 'completed'
            : turn.status;

    await db.execute(
      sql`UPDATE call_turn_v1
          SET assistant_message_id = ${messageId},
              generation_id = coalesce(generation_id, ${generationId}),
              raw_text = ${raw},
              speakable_text = ${parsed.speakableText},
              tts_segments = ${JSON.stringify(existingSegments)}::jsonb,
              assistant_hangup_requested = assistant_hangup_requested OR ${parsed.hangupRequested},
              using_tool = CASE WHEN ${final} THEN NULL ELSE using_tool END,
              status = ${nextStatus},
              timings = ${JSON.stringify(timings)}::jsonb,
              updated_at = now()
          WHERE id = ${turn.id}`,
    );

    await db.execute(
      sql`UPDATE message
          SET source_event = coalesce(source_event, '{}'::jsonb) || ${JSON.stringify({
            kind: 'call_turn',
            call_id: callInfo.callId,
            turn_id: turn.id,
            turn_seq: turn.turn_seq,
            ...(turn.interrupted ? { interrupted: true } : {}),
            ...(parsed.hangupRequested ? { assistant_hangup: true } : {}),
          })}::jsonb
          WHERE id = ${messageId}`,
    );

    if (canSynthesize && existingSegments.some((s) => s.status === 'pending')) {
      setImmediate(() => {
        void this.kickTts(callInfo.callId, turn.id, voiceConfig!).catch(() => undefined);
      });
    }

    const beforeVisible = prevParsed.visibleContent;
    const delta = parsed.visibleContent.startsWith(beforeVisible)
      ? parsed.visibleContent.slice(beforeVisible.length)
      : parsed.visibleContent;
    return {
      content: parsed.visibleContent,
      delta,
      segments: existingSegments,
    };
  }

  async onToolEvent(generationId: string, toolName: string | null): Promise<void> {
    await this.db.execute(
      sql`UPDATE call_turn_v1
          SET using_tool = ${toolName}, updated_at = now()
          WHERE generation_id = ${generationId} AND status IN ('generating', 'speaking')`,
    );
  }

  async onGenerationTerminated(
    generationId: string,
    status: 'completed' | 'failed' | 'aborted',
    errorCode?: string,
  ): Promise<void> {
    const turn = (
      await this.db.execute<CallTurnRow>(
        sql`SELECT * FROM call_turn_v1 WHERE generation_id = ${generationId} LIMIT 1`,
      )
    ).rows[0];
    if (!turn) return;

    if (status === 'failed' || (status === 'aborted' && !turn.interrupted)) {
      await this.db.execute(
        sql`UPDATE call_turn_v1
            SET status = CASE WHEN interrupted THEN 'interrupted' ELSE 'failed' END,
                using_tool = NULL,
                error_code = coalesce(error_code, ${errorCode ?? status}),
                updated_at = now()
            WHERE id = ${turn.id}`,
      );
      return;
    }

    // Recompute unheard_text if the turn was interrupted while the generation was still streaming
    const refreshed = (
      await this.db.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${turn.id}`)
    ).rows[0];
    if (!refreshed) return;

    if (refreshed.interrupted) {
      const progress = computeHeardUnheard(refreshed.speakable_text, refreshed.tts_segments, {
        playedSegmentIndex: refreshed.played_segment_index,
        playedCharOffset: refreshed.played_char_offset,
        heardText: refreshed.heard_text || undefined,
      });
      await this.db.execute(
        sql`UPDATE call_turn_v1
            SET heard_text = ${progress.heardText},
                unheard_text = ${progress.unheardText},
                using_tool = NULL,
                updated_at = now()
            WHERE id = ${refreshed.id}`,
      );
      if (refreshed.assistant_message_id) {
        await this.db.execute(
          sql`UPDATE message
              SET source_event = coalesce(source_event, '{}'::jsonb) || ${JSON.stringify({
                interrupted: true,
                heard_text: progress.heardText,
                unheard_text: progress.unheardText,
              })}::jsonb
              WHERE id = ${refreshed.assistant_message_id}`,
        );
      }
      return;
    }

    const segments = Array.isArray(refreshed.tts_segments) ? refreshed.tts_segments : [];
    const hasPlayableOrPending = segments.some((s) => ['pending', 'processing', 'ready'].includes(s.status));

    if (!hasPlayableOrPending) {
      await this.db.execute(
        sql`UPDATE call_turn_v1
            SET status = 'completed', using_tool = NULL, updated_at = now()
            WHERE id = ${refreshed.id} AND status IN ('generating', 'speaking')`,
      );
    }
    if (refreshed.assistant_hangup_requested && !refreshed.assistant_hangup_cancelled) {
      this.scheduleHangupFallback(refreshed.call_id, refreshed.id);
    }
  }

  /**
   * Parallel low-latency TTS synthesizer for a call turn's sentence segments.
   * Synthesizes up to 2 segments in parallel so segment N+1 is ready before segment N finishes playing.
   */
  async kickTts(callId: string, turnId: string, fallbackConfig?: VoiceConfig): Promise<void> {
    if (this.runningTtsLoops.has(turnId)) return;
    this.runningTtsLoops.add(turnId);
    try {
      for (;;) {
        const turn = (
          await this.db.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${turnId}`)
        ).rows[0];
        if (!turn || turn.interrupted) break;
        const call = (
          await this.db.execute<CallSessionRow>(sql`SELECT * FROM call_session_v1 WHERE id = ${callId}`)
        ).rows[0];
        if (!call || call.status !== 'active') break;

        const config = fallbackConfig ?? (await this.deps.voice?.freeze(call.agent_id));
        if (!config || !this.deps.connections) break;

        // Claim up to 2 pending segments in order
        const claimed = await this.db.transaction(async (tx) => {
          const locked = (
            await tx.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${turnId} FOR UPDATE`)
          ).rows[0];
          if (!locked || locked.interrupted) return [];
          const segs = Array.isArray(locked.tts_segments) ? [...locked.tts_segments] : [];
          const toRun: CallTtsSegment[] = [];
          for (const seg of segs) {
            if (seg.status === 'pending') {
              seg.status = 'processing';
              toRun.push({ ...seg });
              if (toRun.length >= 2) break;
            }
          }
          if (toRun.length > 0) {
            await tx.execute(
              sql`UPDATE call_turn_v1
                  SET tts_segments = ${JSON.stringify(segs)}::jsonb, updated_at = now()
                  WHERE id = ${turnId}`,
            );
          }
          return toRun;
        });

        if (claimed.length === 0) break;

        await Promise.all(claimed.map((seg) => this.synthesizeSegment(callId, turnId, seg, config)));
      }

      // Check if all segments failed and turn generation already completed
      const afterTurn = (
        await this.db.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${turnId}`)
      ).rows[0];
      if (afterTurn && !afterTurn.interrupted) {
        const segs = Array.isArray(afterTurn.tts_segments) ? afterTurn.tts_segments : [];
        if (segs.length > 0 && segs.every((s) => s.status === 'failed')) {
          const gen = afterTurn.generation_id
            ? await new GenerationRepository(this.db).findById(afterTurn.generation_id)
            : undefined;
          if (!gen || ['completed', 'failed', 'aborted'].includes(gen.status)) {
            await this.db.execute(
              sql`UPDATE call_turn_v1 SET status = 'completed', updated_at = now() WHERE id = ${turnId}`,
            );
            if (afterTurn.assistant_hangup_requested && !afterTurn.assistant_hangup_cancelled) {
              this.scheduleHangupFallback(callId, turnId);
            }
          }
        } else if (afterTurn.assistant_hangup_requested && !afterTurn.assistant_hangup_cancelled) {
          this.scheduleHangupFallback(callId, turnId);
        }
      }
    } finally {
      this.runningTtsLoops.delete(turnId);
    }
  }

  private async synthesizeSegment(
    callId: string,
    turnId: string,
    segment: CallTtsSegment,
    config: VoiceConfig,
  ): Promise<void> {
    const controller = new AbortController();
    let set = this.activeTtsControllers.get(turnId);
    if (!set) {
      set = new Set();
      this.activeTtsControllers.set(turnId, set);
    }
    set.add(controller);

    const file = path.join(this.ttsDir, `${segment.segment_id}.mp3`);
    const tmp = `${file}.${ulid()}.tmp`;

    try {
      const key = await this.deps.connections!.resolveApiKeyByRefOrThrow(config.key_ref);
      const voiceOpts = this.deps.voice?.options ?? {};
      const limits = this.deps.voice?.limits;
      const result = await synthesize(config, segment.text, key, {
        fetchImpl: voiceOpts.fetchImpl,
        socketFactory: voiceOpts.socketFactory,
        signal: controller.signal,
        maxBytes: limits?.maxBytes ?? 8 * 1024 * 1024,
        timeoutMs: limits?.timeoutMs ?? 30000,
      });
      if (controller.signal.aborted) throw new Error('tts_cancelled');

      await mkdir(this.ttsDir, { recursive: true, mode: 0o700 });
      await writeFile(tmp, result.audio, { mode: 0o600 });
      await rename(tmp, file);

      await this.db.transaction(async (tx) => {
        const locked = (
          await tx.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${turnId} FOR UPDATE`)
        ).rows[0];
        if (!locked || locked.interrupted) {
          await unlink(file).catch(() => undefined);
          return;
        }
        const segs = Array.isArray(locked.tts_segments) ? [...locked.tts_segments] : [];
        const target = segs.find((s) => s.segment_id === segment.segment_id);
        if (target) {
          target.status = 'ready';
          target.duration_ms = result.durationMs;
          target.content_url = `/api/v1/calls/${encodeURIComponent(callId)}/turns/${encodeURIComponent(turnId)}/segments/${encodeURIComponent(segment.segment_id)}/audio`;
          delete target.error_code;
        }
        const timings = { ...(locked.timings || {}) };
        const startedMs = Number(timings.turn_started_at_ms || Date.now());
        if (timings.first_tts_ms === undefined) {
          timings.first_tts_ms = Math.max(0, Date.now() - startedMs);
        }
        await tx.execute(
          sql`UPDATE call_turn_v1
              SET tts_segments = ${JSON.stringify(segs)}::jsonb,
                  timings = ${JSON.stringify(timings)}::jsonb,
                  updated_at = now()
              WHERE id = ${turnId}`,
        );
      });
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      const code =
        err instanceof Error && /^tts_[a-z0-9_]+$/.test(err.message) ? err.message : 'tts_unavailable';
      await this.db.transaction(async (tx) => {
        const locked = (
          await tx.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${turnId} FOR UPDATE`)
        ).rows[0];
        if (!locked) return;
        const segs = Array.isArray(locked.tts_segments) ? [...locked.tts_segments] : [];
        const target = segs.find((s) => s.segment_id === segment.segment_id);
        if (target && target.status !== 'ready') {
          target.status = 'failed';
          target.error_code = code;
        }
        await tx.execute(
          sql`UPDATE call_turn_v1
              SET tts_segments = ${JSON.stringify(segs)}::jsonb, updated_at = now()
              WHERE id = ${turnId}`,
        );
      });
    } finally {
      set.delete(controller);
      if (set.size === 0) this.activeTtsControllers.delete(turnId);
    }
  }

  private cancelTurnTts(turnId: string): void {
    const controllers = this.activeTtsControllers.get(turnId);
    if (!controllers) return;
    for (const c of controllers) c.abort();
    this.activeTtsControllers.delete(turnId);
  }

  private cancelCallTts(callId: string): void {
    void this.db
      .execute<{ id: string }>(sql`SELECT id FROM call_turn_v1 WHERE call_id = ${callId}`)
      .then((res) => {
        for (const r of res.rows) {
          this.clearHangupFallbackTimer(r.id);
          this.cancelTurnTts(r.id);
        }
      })
      .catch(() => undefined);
  }

  private clearHangupFallbackTimer(turnId: string): void {
    const t = this.hangupFallbackTimers.get(turnId);
    if (t) {
      clearTimeout(t);
      this.hangupFallbackTimers.delete(turnId);
    }
  }

  private scheduleHangupFallback(callId: string, turnId: string): void {
    this.clearHangupFallbackTimer(turnId);
    const timer = setTimeout(() => {
      this.hangupFallbackTimers.delete(turnId);
      void this.completeAssistantHangup(callId, turnId).catch(() => undefined);
    }, 15000);
    timer.unref();
    this.hangupFallbackTimers.set(turnId, timer);
  }

  private async completeAssistantHangup(callId: string, turnId: string): Promise<void> {
    this.clearHangupFallbackTimer(turnId);
    const didEnd = await this.db.transaction(async (tx) => {
      const call = (
        await tx.execute<CallSessionRow>(sql`SELECT * FROM call_session_v1 WHERE id = ${callId} FOR UPDATE`)
      ).rows[0];
      if (!call || call.status !== 'active') return false;
      const turn = (
        await tx.execute<CallTurnRow>(sql`SELECT * FROM call_turn_v1 WHERE id = ${turnId} FOR UPDATE`)
      ).rows[0];
      if (!turn || !turn.assistant_hangup_requested || turn.assistant_hangup_cancelled || turn.interrupted) {
        return false;
      }
      // Do not hang up if a newer turn has already started
      if (call.active_turn_id && call.active_turn_id !== turnId) {
        return false;
      }
      await this.finalizeCallEndInTx(tx, call, 'assistant_hangup', new Date());
      return true;
    });
    if (didEnd) {
      this.cancelCallTts(callId);
      await this.cleanupCallTtsFiles(callId);
      this.deps.syncNotifier?.bump();
    }
  }

  /**
   * Client playback progress report (`POST /api/v1/calls/:callId/turns/:turnId/progress`).
   * Distinguishes TTS synthesis from actual playback completion on the user's device.
   */
  async reportProgress(
    userId: string,
    callId: string,
    turnId: string,
    input: {
      played_segment_index?: number;
      played_char_offset?: number;
      heard_text?: string;
      completed?: boolean;
      first_play_ms?: number;
    },
  ): Promise<{ call: Record<string, unknown>; turn: Record<string, unknown> }> {
    await this.authorize(userId);
    let triggerAssistantHangup = false;

    const result = await this.db.transaction(async (tx) => {
      const call = (
        await tx.execute<CallSessionRow>(
          sql`SELECT * FROM call_session_v1 WHERE id = ${callId} AND owner_user_id = ${userId} FOR UPDATE`,
        )
      ).rows[0];
      if (!call) throw new AppError('not_found', { message: 'call not found' });

      const turn = (
        await tx.execute<CallTurnRow>(
          sql`SELECT * FROM call_turn_v1 WHERE id = ${turnId} AND call_id = ${callId} FOR UPDATE`,
        )
      ).rows[0];
      if (!turn) throw new AppError('not_found', { message: 'call turn not found' });

      const segments = Array.isArray(turn.tts_segments) ? turn.tts_segments : [];
      const progress = input.completed
        ? {
            heardText: turn.speakable_text,
            unheardText: '',
            playedSegmentIndex: segments.length > 0 ? segments.length - 1 : turn.played_segment_index,
            playedCharOffset: turn.speakable_text.length,
          }
        : computeHeardUnheard(turn.speakable_text, segments, {
            playedSegmentIndex: input.played_segment_index ?? turn.played_segment_index,
            playedCharOffset: input.played_char_offset ?? turn.played_char_offset,
            heardText: input.heard_text ?? (turn.heard_text || undefined),
          });

      const timings = { ...(turn.timings || {}) };
      if (typeof input.first_play_ms === 'number' && Number.isFinite(input.first_play_ms) && timings.first_play_ms === undefined) {
        timings.first_play_ms = Math.max(0, Math.round(input.first_play_ms));
      }

      const nextStatus =
        turn.interrupted
          ? 'interrupted'
          : input.completed
            ? 'completed'
            : turn.status;

      const updatedTurn = (
        await tx.execute<CallTurnRow>(
          sql`UPDATE call_turn_v1
              SET played_segment_index = greatest(played_segment_index, ${progress.playedSegmentIndex}),
                  played_char_offset = greatest(played_char_offset, ${progress.playedCharOffset}),
                  heard_text = ${progress.heardText},
                  unheard_text = ${progress.unheardText},
                  status = ${nextStatus},
                  timings = ${JSON.stringify(timings)}::jsonb,
                  updated_at = now()
              WHERE id = ${turnId}
              RETURNING *`,
        )
      ).rows[0]!;

      if (
        input.completed &&
        updatedTurn.assistant_hangup_requested &&
        !updatedTurn.assistant_hangup_cancelled &&
        !updatedTurn.interrupted &&
        call.status === 'active'
      ) {
        triggerAssistantHangup = true;
      }

      return { call, turn: updatedTurn };
    });

    if (triggerAssistantHangup) {
      await this.completeAssistantHangup(callId, turnId);
    }

    const latestCall = (
      await this.db.execute<CallSessionRow>(sql`SELECT * FROM call_session_v1 WHERE id = ${callId}`)
    ).rows[0]!;

    return {
      call: this.toCallDto(latestCall),
      turn: this.toTurnDto(result.turn),
    };
  }

  /**
   * Idempotent call hangup (`POST /api/v1/calls/:callId/hangup`).
   * Concurrent hangup requests (user hangup, assistant hangup, idle timeout, disconnect)
   * resolve to a single durable terminal state without overwriting the first winning `end_reason`.
   */
  async hangup(
    userId: string,
    callId: string,
    input: {
      reason?: 'user_hangup' | 'assistant_hangup' | 'idle_timeout' | 'error';
      played_segment_index?: number;
      played_char_offset?: number;
      heard_text?: string;
    } = {},
  ): Promise<{ call: Record<string, unknown> }> {
    await this.authorize(userId);
    const reason = input.reason ?? 'user_hangup';

    const outcome = await this.db.transaction(async (tx) => {
      const locked = (
        await tx.execute<CallSessionRow>(
          sql`SELECT * FROM call_session_v1 WHERE id = ${callId} AND owner_user_id = ${userId} FOR UPDATE`,
        )
      ).rows[0];
      if (!locked) {
        throw new AppError('not_found', { message: 'call session not found', userMessage: '通话不存在' });
      }
      if (locked.status === 'ended') {
        return { call: locked, newlyEnded: false, generationToSettle: null as string | null, activeTurnId: null as string | null };
      }

      let generationToSettle: string | null = null;
      const activeTurn = locked.active_turn_id
        ? (
            await tx.execute<CallTurnRow>(
              sql`SELECT * FROM call_turn_v1 WHERE id = ${locked.active_turn_id} FOR UPDATE`,
            )
          ).rows[0]
        : undefined;

      if (activeTurn && ['generating', 'speaking'].includes(activeTurn.status)) {
        this.clearHangupFallbackTimer(activeTurn.id);
        this.cancelTurnTts(activeTurn.id);
        const segments = Array.isArray(activeTurn.tts_segments) ? activeTurn.tts_segments : [];
        const progress = computeHeardUnheard(activeTurn.speakable_text, segments, {
          playedSegmentIndex: input.played_segment_index ?? activeTurn.played_segment_index,
          playedCharOffset: input.played_char_offset ?? activeTurn.played_char_offset,
          heardText: input.heard_text ?? (activeTurn.heard_text || undefined),
        });
        const wasInterrupted =
          reason === 'user_hangup' &&
          (progress.unheardText.length > 0 || activeTurn.status === 'generating');
        await tx.execute(
          sql`UPDATE call_turn_v1
              SET played_segment_index = ${progress.playedSegmentIndex},
                  played_char_offset = ${progress.playedCharOffset},
                  heard_text = ${progress.heardText},
                  unheard_text = ${progress.unheardText},
                  interrupted = interrupted OR ${wasInterrupted},
                  interrupted_at = CASE WHEN ${wasInterrupted} THEN coalesce(interrupted_at, now()) ELSE interrupted_at END,
                  status = CASE WHEN ${wasInterrupted} THEN 'interrupted' ELSE 'completed' END,
                  updated_at = now()
              WHERE id = ${activeTurn.id}`,
        );
        if (wasInterrupted && activeTurn.assistant_message_id) {
          await tx.execute(
            sql`UPDATE message
                SET source_event = coalesce(source_event, '{}'::jsonb) || ${JSON.stringify({
                  interrupted: true,
                  heard_text: progress.heardText,
                  unheard_text: progress.unheardText,
                })}::jsonb
                WHERE id = ${activeTurn.assistant_message_id}`,
          );
        }
        generationToSettle = activeTurn.generation_id;
      }

      // Check if context rotation threshold was reached during the call
      const rot = this.deps.rotation();
      if (rot && !locked.rotation_deferred) {
        const cfg = await rot.config(locked.agent_id, tx);
        if (cfg.auto_enabled && cfg.conversation_id === locked.conversation_id) {
          const obs = await measureContext(rot, locked.conversation_id).catch(() => null);
          if (obs?.trigger_reason && !obs.blocked_reason) {
            locked.rotation_deferred = true;
          }
        }
      }

      const ended = await this.finalizeCallEndInTx(tx, locked, reason, new Date());
      return {
        call: ended,
        newlyEnded: true,
        generationToSettle,
        activeTurnId: activeTurn?.id ?? null,
      };
    });

    if (outcome.generationToSettle) {
      await this.settleInterruptedGeneration(outcome.generationToSettle, outcome.activeTurnId ?? undefined);
    }

    if (outcome.newlyEnded) {
      this.cancelCallTts(callId);
      await this.cleanupCallTtsFiles(callId);
      this.deps.syncNotifier?.bump();
    }

    return {
      call: this.toCallDto(outcome.call),
    };
  }

  async getSegmentAudio(
    userId: string,
    callId: string,
    turnId: string,
    segmentId: string,
  ): Promise<Buffer> {
    await this.authorize(userId);
    if (!/^[a-f0-9]{64}$/.test(segmentId)) {
      throw new AppError('not_found', { message: 'segment audio not found', userMessage: '语音片段不存在' });
    }
    const row = (
      await this.db.execute<CallTurnRow>(
        sql`SELECT t.tts_segments
            FROM call_turn_v1 t
            JOIN call_session_v1 s ON s.id = t.call_id
            WHERE t.id = ${turnId} AND t.call_id = ${callId} AND s.owner_user_id = ${userId}`,
      )
    ).rows[0];
    if (!row) {
      throw new AppError('not_found', { message: 'call turn not found', userMessage: '语音片段不存在' });
    }
    const segs = Array.isArray(row.tts_segments) ? row.tts_segments : [];
    const matched = segs.find((s) => s.segment_id === segmentId && s.status === 'ready');
    if (!matched) {
      throw new AppError('not_found', { message: 'segment not ready', userMessage: '语音片段尚未就绪' });
    }
    try {
      return await readFile(path.join(this.ttsDir, `${segmentId}.mp3`));
    } catch {
      throw new AppError('not_found', { message: 'segment audio file missing', userMessage: '语音片段已清理' });
    }
  }

  private async cleanupCallTtsFiles(callId: string): Promise<void> {
    try {
      const turns = (
        await this.db.execute<CallTurnRow>(sql`SELECT tts_segments FROM call_turn_v1 WHERE call_id = ${callId}`)
      ).rows;
      for (const t of turns) {
        for (const seg of Array.isArray(t.tts_segments) ? t.tts_segments : []) {
          if (seg?.segment_id && /^[a-f0-9]{64}$/.test(seg.segment_id)) {
            await unlink(path.join(this.ttsDir, `${seg.segment_id}.mp3`)).catch(() => undefined);
          }
        }
      }
    } catch {
      // Best-effort ephemeral TTS cache cleanup
    }
  }

  async cleanupAll(): Promise<void> {
    await rm(this.tempDir, { recursive: true, force: true }).catch(() => undefined);
  }

  private toCallDto(row: CallSessionRow, voiceConfig?: VoiceConfig): Record<string, unknown> {
    const meta = (row.metadata ?? {}) as { initiated_by?: string; duration_seconds?: number };
    const initiatedBy = meta.initiated_by === 'assistant' ? 'assistant' : 'user';
    const startedDate = row.started_at instanceof Date ? row.started_at : new Date(row.started_at);
    const endedDate = row.ended_at ? (row.ended_at instanceof Date ? row.ended_at : new Date(row.ended_at)) : null;
    const durationSeconds =
      typeof meta.duration_seconds === 'number' && Number.isFinite(meta.duration_seconds)
        ? meta.duration_seconds
        : endedDate && Number.isFinite(startedDate.getTime()) && Number.isFinite(endedDate.getTime())
          ? Math.max(1, Math.round((endedDate.getTime() - startedDate.getTime()) / 1000))
          : null;
    return {
      call_id: row.id,
      conversation_id: row.conversation_id,
      agent_id: row.agent_id,
      initiated_by: initiatedBy,
      duration_seconds: durationSeconds,
      status: row.status,
      end_reason: row.end_reason ?? null,
      active_turn_id: row.active_turn_id ?? null,
      started_event_injected: Boolean(row.started_event_injected_generation_id),
      ended_event_pending: Boolean(row.ended_event_pending),
      ended_event_injected: Boolean(row.ended_event_injected_generation_id),
      rotation_deferred: Boolean(row.rotation_deferred),
      post_call_text_rounds_required: Number(row.post_call_text_rounds_required ?? 0),
      post_call_text_rounds_completed: Number(row.post_call_text_rounds_completed ?? 0),
      tts_configured: voiceConfig !== undefined ? true : undefined,
      voice_provider: voiceConfig?.provider ?? null,
      idle_timeout_ms: this.idleTimeoutMs,
      last_user_speech_at: toIso(row.last_user_speech_at),
      started_at: toIso(row.started_at),
      ended_at: toIso(row.ended_at),
      updated_at: toIso(row.updated_at),
    };
  }

  private toTurnDto(row: CallTurnRow): Record<string, unknown> {
    return {
      turn_id: row.id,
      call_id: row.call_id,
      conversation_id: row.conversation_id,
      turn_seq: Number(row.turn_seq),
      user_message_id: row.user_message_id ?? null,
      assistant_message_id: row.assistant_message_id ?? null,
      generation_id: row.generation_id ?? null,
      transcript_text: row.transcript_text,
      transcript_source: row.transcript_source ?? null,
      tone: row.tone_data ?? null,
      raw_text: row.raw_text,
      speakable_text: row.speakable_text,
      tts_segments: Array.isArray(row.tts_segments) ? row.tts_segments : [],
      played_segment_index: Number(row.played_segment_index ?? -1),
      played_char_offset: Number(row.played_char_offset ?? 0),
      heard_text: row.heard_text,
      unheard_text: row.unheard_text,
      interrupted: Boolean(row.interrupted),
      interrupted_at: toIso(row.interrupted_at),
      interrupt_reminded_generation_id: row.interrupt_reminded_generation_id ?? null,
      assistant_hangup_requested: Boolean(row.assistant_hangup_requested),
      assistant_hangup_cancelled: Boolean(row.assistant_hangup_cancelled),
      using_tool: row.using_tool ?? null,
      status: row.status,
      error_code: row.error_code ?? null,
      timings: row.timings ?? {},
      created_at: toIso(row.created_at),
      updated_at: toIso(row.updated_at),
    };
  }
}
