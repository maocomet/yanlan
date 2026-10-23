import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import { ConversationRepository, GenerationRepository, UserPreferencesRepository, SyncTombstoneRepository, AuditLogRepository } from '../repository/index.js';

/** Caller holds any parent agent lock. Transaction rollback protects the entire purge. */
export async function purgeConversation(client: DbClient, id: string, userId: string,
  options: { requireArchived: boolean; requestId: string; ip: string }): Promise<void> {
      const repo = new ConversationRepository(client), conv = await repo.lockById(id);
      if (!conv) return; // Idempotent repeated deletion; no message can be recreated by this route.
      if((await client.execute(sql`SELECT id FROM rotation_task_v1 WHERE conversation_id=${id} AND status='running' LIMIT 1`)).rows.length)throw new AppError('invalid_state',{message:'请先取消或等待当前整理完成，再删除聊天'});
      await client.execute(sql`SELECT user_id FROM user_preferences WHERE user_id=${userId} FOR UPDATE`);
      const pref = await new UserPreferencesRepository(client).getByUser(userId);
      const diary = (pref?.data as Record<string, unknown> | undefined)?.diary_v1 as { conversations?: Record<string, { archived?: boolean }> } | undefined;
      const archived = diary?.conversations?.[id]?.archived;
      if (options.requireArchived && !(typeof archived === 'boolean' ? archived : conv.status === 'archived'))
        throw new AppError('invalid_state', { message: 'only archived conversations can be purged', userMessage: '请先归档这段聊天' });
      if (await new GenerationRepository(client).findActiveByConversation(id))
        throw new AppError('generation_in_progress', { message: 'generation is active', userMessage: '请先停止回复并确认结束，再删除聊天' });
      const cc = await client.execute(sql`SELECT 1 FROM cc_session_binding WHERE conversation_id=${id}
        AND (status IN ('running','rotating') OR active_generation_id IS NOT NULL)
        UNION ALL SELECT 1 FROM cc_generation_run WHERE conversation_id=${id} AND status IN ('planned','running') LIMIT 1`);
      if (cc.rows.length) throw new AppError('generation_in_progress', { message: 'Claude run not confirmed terminal', userMessage: 'Claude 会话仍在运行或状态待确认，请先确认停止后再删除' });
      // Preserve idempotency keys as content-free tombstones: replay must not resurrect deleted chats.
      await client.execute(sql`UPDATE idempotency_record SET response_status=410,
        response_snapshot='{"error":{"code":"not_found","user_message":"聊天已永久删除"}}'::jsonb
        WHERE resource_id=${id}
          OR resource_id IN (SELECT id FROM message WHERE conversation_id=${id})
          OR resource_id IN (SELECT id FROM generation WHERE conversation_id=${id})
          OR left(scope,length(${'POST /api/v1/conversations/' + id + '/'}))=${'POST /api/v1/conversations/' + id + '/'}`);
      if (pref) await client.execute(sql`UPDATE user_preferences SET data=
        (CASE WHEN data#>>'{diary_v1,last}'=${id} THEN data #- ARRAY['diary_v1','last'] ELSE data END)
        #- ARRAY['diary_v1','conversations',${id}] #- ARRAY['diary_v1','active',${id}],
        version=version+1,updated_at=now() WHERE user_id=${userId}`);
      // A selected reply RESTRICTs deleting its generation. Remove only this
      // conversation's selections first; sibling cascade order is not guaranteed.
      // This remains in the same transaction, including audit and tombstone writes.
      await client.execute(sql`DELETE FROM chat_turn_selection
        WHERE message_id IN (SELECT id FROM message WHERE conversation_id=${id})`);
      await repo.delete(id); // Existing FKs cascade messages/revisions/generations/events/snapshots/bindings.
      await new SyncTombstoneRepository(client).record('conversation', id);
      await new AuditLogRepository(client).create({ actor: 'user', action: 'conversation.purge', targetType: 'conversation', targetId: id, after: { permanently_deleted: true }, requestId: options.requestId, ip: options.ip });
}
