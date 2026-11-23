import{assertCurrentEpoch}from'../rotation/epoch.js';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/db.js';
import type {
  GenerationCreateService,
  GenerationAbortService,
} from '../chat/index.js';
import { AppError } from '../errors/AppError.js';
import { assertTurnVersion, selectTurn } from '../chat/turn-selection.js';
import {
  MessageRepository,
  MessageRevisionRepository,
  ConversationRepository,
  RuntimeConfigRepository,
  GenerationRepository,
  GenerationMessageLinkRepository,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { toGenerationCreatedDto } from './generation.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
export function registerLastTurnRoutes(
  app: FastifyInstance,
  deps: {
    db: Database;
    create: GenerationCreateService;
    abort?: GenerationAbortService;
    sync?: GlobalEventBus;
  },
): void {
  app.get('/api/v1/conversations/:id/last-turn', async (req) => {
    const { id } = req.params as { id: string };
    const conv = await new ConversationRepository(deps.db).findById(id);
    if (!conv || conv.deletedAt !== null)
      throw new AppError('not_found', { message: 'conversation unavailable' });
    const runtime = await new RuntimeConfigRepository(deps.db).findByAgent(
      conv.agentId,
    );
    if (!runtime || runtime.runtimeType === 'external')
      return { supported: false, hidden_message_ids: [] };
    const last = await deps.db.execute(
      sql`SELECT id,content,source_event FROM message WHERE conversation_id=${id} AND author_kind='user' AND deleted_at IS NULL ORDER BY conversation_seq DESC LIMIT 1`,
    );
    const lastKind = String(
      (last.rows[0]?.source_event as { kind?: string } | null)?.kind ?? '',
    );
    if (!last.rows[0] || lastKind === 'call_turn' || lastKind === 'call_summary')
      return {
        supported: true,
        message_id: null,
        version: 0,
        versions: [],
        hidden_message_ids: [],
      };
    const mid = String(last.rows[0].id);
    const state = await deps.db.execute(
      sql`SELECT generation_id,version FROM chat_turn_selection WHERE message_id=${mid}`,
    );
    const versions = await deps.db
      .execute(sql`SELECT g.id AS generation_id,g.status,g.created_at,l.content_snapshot AS user_content,
    COALESCE((SELECT json_agg(o.message_id ORDER BY o.seq_in_generation) FROM generation_message_link o WHERE o.generation_id=g.id AND o.direction='output'),'[]'::json) AS output_message_ids
    FROM generation g JOIN generation_message_link l ON l.generation_id=g.id
    WHERE g.conversation_id=${id} AND l.message_id=${mid} AND l.direction='input' AND l.is_trigger=true ORDER BY g.created_at,g.id`);
    const hidden = await deps.db
      .execute(sql`SELECT DISTINCT o.message_id FROM generation_message_link o JOIN generation g ON g.id=o.generation_id
    WHERE g.conversation_id=${id} AND o.direction='output' AND EXISTS(
      SELECT 1 FROM generation_message_link l JOIN message m ON m.id=l.message_id LEFT JOIN chat_turn_selection s ON s.message_id=l.message_id
      WHERE l.generation_id=g.id AND l.direction='input' AND l.is_trigger=true AND
        (m.content IS DISTINCT FROM l.content_snapshot OR (s.message_id IS NOT NULL AND s.generation_id<>g.id) OR
        (s.message_id IS NULL AND EXISTS(SELECT 1 FROM generation_message_link n JOIN generation newer ON newer.id=n.generation_id WHERE n.message_id=l.message_id AND n.is_trigger=true AND n.direction='input' AND newer.conversation_id=${id} AND (newer.created_at,newer.id)>(g.created_at,g.id))))
    )`);
    return {
      supported: true,
      message_id: mid,
      content: last.rows[0].content,
      version: Number(state.rows[0]?.version ?? 0),
      selected_generation_id:
        state.rows[0]?.generation_id ??
        versions.rows.at(-1)?.generation_id ??
        null,
      versions: versions.rows,
      hidden_message_ids: hidden.rows.map((r) => r.message_id),
    };
  });
  app.post(
    '/api/v1/conversations/:id/last-turn/generate',
    {
      config: { idempotent: true, resourceType: 'generation' },
      schema: {
        body: {
          type: 'object',
          required: ['message_id', 'expected_content', 'expected_version'],
          additionalProperties: false,
          properties: {
            message_id: { type: 'string', minLength: 1 },
            expected_content: { type: 'string' },
            expected_version: { type: 'integer', minimum: 0 },
            content: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const b = req.body as {
        message_id: string;
        expected_content: string;
        expected_version: number;
        content?: string;
      };
      const { active } = await deps.create.inspectLastTurn(
        id,
        b.message_id,
        b.expected_version,
        b.expected_content,
      );
      if (active) {
        if (!deps.abort)
          throw new AppError('generation_in_progress', {
            message: 'abort service unavailable',
          });
        await deps.abort.abort(active.id);
        const current = await new GenerationRepository(deps.db).findById(
          active.id,
        );
        if (
          !current ||
          !['completed', 'failed', 'aborted'].includes(current.status)
        )
          throw new AppError('generation_in_progress', {
            message: 'abort not confirmed',
          });
      }
      const result = await deps.create.regenerateLastTurn({
        conversationId: id,
        messageId: b.message_id,
        expectedContent: b.expected_content,
        content: b.content,
        expectedVersion: b.expected_version,
      });
      req.idemResourceId = result.generationId;
      deps.sync?.bump();
      reply.code(202);
      return { generation: toGenerationCreatedDto(result) };
    },
  );
  app.post(
    '/api/v1/conversations/:id/last-turn/select',
    {
      config: { idempotent: true, resourceType: 'turn_selection' },
      schema: {
        body: {
          type: 'object',
          required: ['message_id', 'generation_id', 'expected_version'],
          additionalProperties: false,
          properties: {
            message_id: { type: 'string', minLength: 1 },
            generation_id: { type: 'string', minLength: 1 },
            expected_version: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const b = req.body as {
        message_id: string;
        generation_id: string;
        expected_version: number;
      };
      await deps.create.inspectLastTurn(id, b.message_id, b.expected_version);
      await deps.db.transaction(async (client) => {
        const conv = await new ConversationRepository(client).lockById(id);
        if (!conv || conv.deletedAt !== null)
          throw new AppError('not_found', {
            message: 'conversation unavailable',
          });
        const currentRuntime = await new RuntimeConfigRepository(
          client,
        ).findByAgent(conv.agentId);
        if (!currentRuntime || currentRuntime.runtimeType === 'external')
          throw new AppError('invalid_state', {
            message: 'API-only operation',
          });
        const newest = await client.execute(
          sql`SELECT id FROM message WHERE conversation_id=${id} AND author_kind='user' AND deleted_at IS NULL ORDER BY conversation_seq DESC LIMIT 1`,
        );
        if (newest.rows[0]?.id !== b.message_id)
          throw new AppError('invalid_state', { message: 'last turn changed' });
        if (await new GenerationRepository(client).findActiveByConversation(id))
          throw new AppError('generation_in_progress', {
            message: 'stop generation before selecting another version',
          });
        await assertTurnVersion(client, b.message_id, b.expected_version);
        const target = await new GenerationRepository(client).findById(
          b.generation_id,
        );
        if (
          !target ||
          target.conversationId !== id ||
          !['completed', 'failed', 'aborted'].includes(target.status)
        )
          throw new AppError('invalid_state', {
            message: 'invalid reply version',
          });
        await assertCurrentEpoch(client,id,target.runtimeSnapshot as {context_epoch_id?:string});
        const triggers = (
          await new GenerationMessageLinkRepository(
            client,
          ).listInputsByGeneration(target.id)
        ).filter((l) => l.isTrigger);
        if (triggers.length !== 1 || triggers[0]?.messageId !== b.message_id)
          throw new AppError('invalid_state', {
            message: 'version does not belong to a single-message last turn',
          });
        const message = await new MessageRepository(client).lockById(
          b.message_id,
        );
        if (!message || message.deletedAt !== null)
          throw new AppError('not_found', { message: 'message unavailable' });
        if (message.content !== triggers[0].contentSnapshot) {
          const revisions = new MessageRevisionRepository(client);
          await revisions.create({
            id: ulid(),
            messageId: message.id,
            revisionSeq: await revisions.nextRevisionSeq(message.id),
            contentBefore: message.content,
            editedAt: new Date(),
            editedBy: 'user',
          });
          await new MessageRepository(client).update(message.id, {
            content: triggers[0].contentSnapshot,
            editedAt: new Date(),
          });
        }
        await selectTurn(client, b.message_id, b.generation_id);
        await new ConversationRepository(client).touch(id);
      });
      deps.sync?.bump();
      req.idemResourceId = b.generation_id;
      return { selected_generation_id: b.generation_id };
    },
  );
}
