import { estimateTokens, estimateMessageTokens } from '../context/truncation.js';
import { sql } from 'drizzle-orm';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import type { RuntimeSnapshot } from '../chat/types.js';
import { argumentErrors } from '../toolbox/core.js';
import type { ToolRegistry } from '../tools/registry.js';
import { UserAccountRepository } from '../repository/index.js';
import { ReadingService, object, integer, text, fail, type ReadingTask } from './service.js';
const string = { type: 'string', minLength: 1, maxLength: 160 };
const def = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): RuntimeToolDeclaration => ({ name, description, parameters: { type: 'object', additionalProperties: false, properties, required } });
export const READING_TOOLS: RuntimeToolDeclaration[] = [
    def('reading_list_books', '查看本人已获授权的书籍目录，不返回整本原文。', {}),
    def('reading_get_state', '查看本助手共读状态与有权查看的近期事件。', { task_id: string }),
    def('reading_start', '按书房中已保存的主聊天绑定发起独立共读；不在主聊天读取原文。', { book_id: string, minutes: { type: 'integer', minimum: 5, maximum: 240 } }, ['book_id']),
    def('reading_read', '仅共读子任务：按稳定段落序号分页读原文，每次最多6000 Unicode字符。', { after: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 6000 }, offset: { type: 'integer', minimum: 0 } }),
    def('reading_get_annotations', '仅共读子任务：分页读取明确对本助手可见的批注，不返回整本笔记。', { after: string, limit: { type: 'integer', minimum: 1, maximum: 10 } }),
    def('reading_annotate', '仅共读子任务：在已读段落划线、批注或回复；默认仅本人可见。', { paragraph_id: string, fingerprint: string, start: { type: 'integer', minimum: 0 }, end: { type: 'integer', minimum: 0 }, kind: { type: 'string', enum: ['highlight', 'comment', 'bookmark'] }, content: { type: 'string', maxLength: 4000 }, visibility: { type: 'array', maxItems: 7, items: string }, reply_to: string }, ['paragraph_id', 'fingerprint', 'kind']),
    def('reading_send_message', '仅共读子任务：向共读浮层发送一条消息；不会自动唤醒其他助手。', { content: { type: 'string', minLength: 1, maxLength: 4000 } }, ['content']),
    def('reading_finish', '仅共读子任务：请求冻结本轮并生成结束摘要；不是立即删除上下文。', {}),
];
export const MAIN_READING_TOOLS = READING_TOOLS.slice(0, 3);
/** Persisted tool-call + frozen generation identity, never model-supplied task/actor IDs. */
export class ReadingTools {
    constructor(readonly s: ReadingService) { }
    register(registry: ToolRegistry) {
        for (const d of READING_TOOLS)
            registry.registerBuiltin(d.name, async (req, ctx) => {
                this.s.writable();
                if (ctx.signal?.aborted)
                    fail('共读已取消', 'invalid_state');
                if (argumentErrors(d.parameters, req.arguments ?? {}).length)
                    fail('共读参数格式不正确');
                const args = object(req.arguments), props = object(object(d.parameters).properties);
                if (Object.keys(args).some(k => !(k in props)))
                    fail('包含未知共读参数');
                const row = (await this.s.db.execute(sql `SELECT g.id,g.agent_id,g.conversation_id,g.runtime_snapshot,t.parent_call_id FROM tool_call t JOIN generation g ON g.id=t.generation_id JOIN conversation c ON c.id=g.conversation_id WHERE t.id=${ctx.toolCallId} AND t.tool_name=${d.name} AND t.status='running' AND g.agent_id=${ctx.agentId ?? ''} AND c.agent_id=g.agent_id AND c.deleted_at IS NULL AND g.status IN ('pending','running','streaming')`)).rows[0];
                const snapshot = row?.runtime_snapshot as RuntimeSnapshot | undefined;
                if (!row || !snapshot?.tools?.some(t => t.name === d.name || row.parent_call_id && t.toolbox_catalog?.some(c => c.name === d.name)))
                    fail('当前生成未获授权使用共读工具', 'invalid_state');
                const user = (await new UserAccountRepository(this.s.db).getPrimary())?.id;
                if (!user)
                    fail('账号不存在', 'not_found');
                const agent = String(row.agent_id);
                let task: ReadingTask | undefined;
                if (snapshot.reading?.taskId) {
                    task = await this.s.task(user, snapshot.reading.taskId);
                    if (task.agent_id !== agent || task.child_conversation_id !== row.conversation_id)
                        fail('共读身份不符', 'invalid_state');
                    const active = (await this.s.db.execute(sql `SELECT id FROM reading_work_v1 WHERE id=${snapshot.reading.workId} AND task_id=${task.id} AND generation_id=${String(row.id)} AND status='running' AND lease_until>now()`)).rows.length;
                    if (!active)
                        fail('共读租约已失效', 'invalid_state');
                }
                if (d.name === 'reading_read') {
                    const budget = snapshot.context_policy?.budget.inputTokens;
                    if (budget) {
                        const prior = (await this.s.db.execute(sql `SELECT coalesce(sum(length(coalesce(t.model_result::text,t.result::text,''))),0)::int AS bytes FROM tool_call t WHERE t.generation_id=${String(row.id)}`)).rows[0];
                        const system = (await this.s.db.execute(sql `SELECT system_prompt_snapshot FROM generation WHERE id=${String(row.id)}`)).rows[0];
                        const remaining = budget - estimateTokens(String(system?.system_prompt_snapshot ?? '')) - (snapshot.context_messages ?? []).reduce((n, m) => n + estimateMessageTokens(m), 0) - Number(prior?.bytes ?? 0) - 1024;
                        const limit = Math.min(Number(args.limit ?? 6000), Math.floor(remaining / 2));
                        if (limit < 100)
                            fail('本次共读输入预算已接近上限，请结束本次生成后建立检查点', 'invalid_state');
                        args.limit = limit;
                    }
                }
                if ((await this.s.assertAgentEnabled(agent)).tools[d.name] === false) fail('当前伙伴未获授权使用此共读工具', 'invalid_state');
                const result = await this.invoke(d.name, args, { user, agent, task, operation: 'tool:' + ctx.toolCallId, conversation: String(row.conversation_id) });
                return { status: 'completed' as const, result };
            });
    }
    async invoke(name: string, args: Record<string, unknown>, ctx: {
        user: string;
        agent: string;
        task?: ReadingTask;
        operation: string;
        conversation: string;
    }) {
        const { user, agent, task } = ctx, db = this.s.db;
        if (name === 'reading_list_books')
            return { books: (await db.execute(sql `SELECT b.id,b.title,b.author,b.sha256,b.paragraph_count FROM reading_book_v1 b JOIN reading_grant_v1 g ON g.book_id=b.id WHERE b.owner_id=${user} AND g.owner_id=${user} AND g.agent_id=${agent} AND b.deleted_at IS NULL ORDER BY b.id LIMIT 50`)).rows };
        if (name === 'reading_start') {
            const binding = (await db.execute(sql `SELECT conversation_id FROM reading_binding_v1 WHERE agent_id=${agent} AND owner_id=${user}`)).rows[0];
            if (binding?.conversation_id !== ctx.conversation || task)
                fail('请从书房绑定的主聊天发起', 'invalid_state');
            return this.s.createRoom(user, { book_id: text(args.book_id, 160), agent_ids: [agent], minutes: args.minutes ?? 60, operation_key: ctx.operation });
        }
        if (name === 'reading_get_state' && !task)
            return { tasks: (await db.execute(sql `SELECT id,room_id,status FROM reading_task_v1 WHERE owner_id=${user} AND agent_id=${agent} ORDER BY created_at DESC LIMIT 10`)).rows };
        if (!task)
            fail('此操作仅供隔离共读子任务使用', 'invalid_state');
        const room = await this.s.room(user, task.room_id), bookId = String(room.book_id);
        if (!(await db.execute(sql `SELECT book_id FROM reading_grant_v1 WHERE book_id=${bookId} AND agent_id=${agent} AND owner_id=${user}`)).rows.length)
            fail('书籍授权已撤销', 'invalid_state');
        if (name === 'reading_get_state')
            return { task_id: task.id, book_id: bookId, status: room.status, progress: await this.s.progress(user, bookId, agent), events: (await db.execute(sql `SELECT id,seq,kind,left(content,800) AS content FROM reading_event_v1 WHERE room_id=${task.room_id} AND (actor_key=${agent} OR visible_to ? ${agent} OR (actor_key=${'human:' + user} AND kind IN ('user_message','start'))) AND seq<=${task.cutoff_seq ?? Number(room.event_seq)} ORDER BY seq DESC LIMIT 20`)).rows.reverse() };
        if (room.status !== 'active')
            fail('共读已暂停或正在结束', 'invalid_state');
        if (name === 'reading_read') {
            const book = await this.s.book(user, bookId), current = await this.s.progress(user, bookId, agent), after = integer(args.after ?? current.current_ordinal, 0, book.paragraph_count - 1), limit = integer(args.limit ?? 6000, 1, 6000), offset = integer(args.offset ?? 0, 0, 6000);
            let used = 0;
            const paragraphs = [];
            for (const p of book.chapters.flatMap(c => c.paragraphs).filter(p => p.ordinal >= after)) {
                const chars = Array.from(p.text), start = p.ordinal === after ? offset : 0;
                if (start >= chars.length)
                    fail('段落分页位置超出正文');
                const take = Math.min(chars.length - start, limit - used);
                if (take <= 0)
                    break;
                paragraphs.push({ ...p, text: chars.slice(start, start + take).join(''), start_offset: start, end_offset: start + take, complete: start + take === chars.length });
                used += take;
                if (start + take < chars.length || paragraphs.length >= 30 || used >= limit)
                    break;
            }
            const last = paragraphs.at(-1);
            if (last)
                await db.execute(sql `INSERT INTO reading_progress_v1(book_id,actor_key,current_ordinal,max_ordinal,settings) VALUES(${bookId},${agent},${last.ordinal},${last.ordinal},${JSON.stringify({ read_ends: Object.fromEntries(paragraphs.map(p => [p.id, p.end_offset])) })}::jsonb) ON CONFLICT(book_id,actor_key) DO UPDATE SET current_ordinal=excluded.current_ordinal,max_ordinal=greatest(reading_progress_v1.max_ordinal,excluded.max_ordinal),settings=jsonb_set(reading_progress_v1.settings,'{read_ends}',coalesce(reading_progress_v1.settings->'read_ends','{}'::jsonb)||(excluded.settings->'read_ends')),updated_at=now()`);
            return { book_id: bookId, sha256: book.sha256, paragraphs, next_ordinal: last ? (last.complete ? (last.ordinal + 1 < book.paragraph_count ? last.ordinal + 1 : null) : last.ordinal) : null, next_offset: last && !last.complete ? last.end_offset : 0, budget_limited: limit < 6000 };
        }
        if (name === 'reading_get_annotations') {
            const all = await this.s.annotations(user, bookId, agent, typeof args.after === 'string' ? args.after : ''), limit = integer(args.limit ?? 10, 1, 10), notes = [];
            let chars = 0;
            for (const n of all) {
                const size = Array.from(String(n.content ?? '')).length + 300;
                if (notes.length >= limit || chars + size > 6000)
                    break;
                chars += size;
                notes.push({ id: n.id, actor: n.author_name, paragraph_id: n.paragraph_id, fingerprint: n.fingerprint, start: n.start_offset, end: n.end_offset, kind: n.kind, content: n.content, reply_to: n.reply_to, visibility: n.visibility });
            }
            return { notes, next_after: notes.length && (notes.length < all.length || all.length === 50) ? notes.at(-1)!.id : null };
        }
        if (name === 'reading_annotate') {
            const book = await this.s.book(user, bookId), p = this.s.paragraph(book, String(args.paragraph_id)), progress = await this.s.progress(user, bookId, agent);
            if (p.ordinal > Number(progress.max_ordinal) || Number(object(object(progress.settings).read_ends)[p.id] ?? -1) < Number(args.end ?? Array.from(p.text).length))
                fail('请先读取批注所处文字；分页批注请填写已读 start/end');
            return this.s.annotate(user, bookId, { ...args, room_id: task.room_id, operation_key: ctx.operation }, agent, task.id);
        }
        if (name === 'reading_send_message') {
            const progress = await this.s.progress(user, bookId, agent);
            return db.transaction(async (tx) => {
                const r = (await tx.execute(sql `SELECT status FROM reading_room_v1 WHERE id=${task.room_id} FOR UPDATE`)).rows[0];
                if (r?.status !== 'active')
                    fail('共读正在结束', 'invalid_state');
                return this.s.event(tx, task.room_id, agent, 'assistant_message', text(args.content), {}, ctx.operation, task.id, ['human'], Number(progress.max_ordinal));
            });
        }
        if (name === 'reading_finish')
            return this.s.control(user, task.room_id, 'finish');
        return fail('工具不存在', 'not_found');
    }
}
