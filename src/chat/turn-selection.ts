import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
/** The chosen reply is explicit; old generations and links are never deleted. */
export async function selectTurn(
  client: DbClient,
  messageId: string,
  generationId: string,
): Promise<void> {
  await client.execute(sql`INSERT INTO chat_turn_selection(message_id,generation_id,version) VALUES(${messageId},${generationId},1)
 ON CONFLICT(message_id) DO UPDATE SET generation_id=excluded.generation_id,version=chat_turn_selection.version+1`);
}
export async function assertTurnVersion(
  client: DbClient,
  messageId: string,
  expected: number,
): Promise<void> {
  const found = await client.execute(
    sql`SELECT version FROM chat_turn_selection WHERE message_id=${messageId}`,
  );
  if (Number(found.rows[0]?.version ?? 0) !== expected)
    throw new AppError('version_conflict', {
      message: 'turn changed; refresh before editing',
      userMessage: '这一轮已更新，请重新读取后再操作',
    });
}

/** Historical batched triggers need a dedicated split policy; never silently drop their siblings. */
export async function assertSingleTriggerSource(
  client: DbClient,
  messageId: string,
): Promise<void> {
  const result =
    await client.execute(sql`SELECT count(*)::integer AS n FROM generation_message_link WHERE is_trigger=true AND direction='input' AND generation_id=(
 SELECT l.generation_id FROM generation_message_link l JOIN generation g ON g.id=l.generation_id WHERE l.message_id=${messageId} AND l.direction='input' AND l.is_trigger=true ORDER BY g.created_at DESC,g.id DESC LIMIT 1)`);
  if (Number(result.rows[0]?.n ?? 0) > 1)
    throw new AppError('invalid_state', {
      message: 'batched trigger regeneration is not supported',
      userMessage:
        '这条消息属于旧版多消息批次，暂不支持单条编辑重生成，历史记录已保留',
    });
}
