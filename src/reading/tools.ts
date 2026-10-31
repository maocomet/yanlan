import { estimateTokens, estimateMessageTokens } from '../context/truncation.js';
import { AppError } from '../errors/AppError.js';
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
    def('reading_list_books', '查找书架上的书。返回当前账号书籍的ID、书名、作者和段落数量，适合寻找某本书或查看有哪些书；只返回目录信息，不读取正文。', {}),
    def('reading_get_state', '查询阅读进度或本助手的共读任务。自己读书时提供book_id查看独立保存的阅读位置，不创建任务；共读中可查看当前进度与近期讨论。不读取正文。', { book_id: string, task_id: string }),
    def('reading_start', '邀请用户一起读书，并创建独立共读房间和可点击的邀请卡。仅用于发起共读，需book_id，可指定时长，并须从已绑定的主聊天调用。若只是自己读书，不要调用此工具，直接使用reading_read。', { book_id: string, minutes: { type: 'integer', minimum: 5, maximum: 240 } }, ['book_id']),
    def('reading_read', '自己读书、继续往下读或重读指定段落。普通聊天提供book_id即可直接读原文，不创建共读任务；共读中使用当前房间的书。省略位置时沿已保存的阅读游标继续；每次最多6000个Unicode字符，预算不足时减少。', { book_id: string, after: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 6000 }, offset: { type: 'integer', minimum: 0 } }),
    def('reading_get_annotations', '查看书中对本助手可见的划线、批注和书签。普通聊天提供book_id即可查询，无需先开始共读；共读中使用当前房间的书。分页返回，每次最多10条，不读取正文。', { book_id: string, after: string, limit: { type: 'integer', minimum: 1, maximum: 10 } }),
    def('reading_annotate', '对已读文字划线、写批注、加书签或回复批注。自己读书时提供book_id，无需共读任务；共读中使用房间书籍。需段落ID、指纹和已读范围。默认公开给用户和可见伙伴；visibility为private时只有自己可见，用户也看不到。不用于普通发消息。', { book_id: string, paragraph_id: string, fingerprint: string, start: { type: 'integer', minimum: 0 }, end: { type: 'integer', minimum: 0 }, kind: { type: 'string', enum: ['highlight', 'comment', 'bookmark'] }, content: { type: 'string', maxLength: 4000 }, visibility: { default: 'public', description: '省略或public：对用户和当前共读参与者可见；自己读书时对本账号伙伴公开。private：仅作者本人可见，用户也不可见。也兼容显式可见对象数组，human代表用户，助手使用其ID。', anyOf: [{ type: 'string', enum: ['public', 'private'] }, { type: 'array', minItems: 1, maxItems: 7, items: string }] }, reply_to: string }, ['paragraph_id', 'fingerprint', 'kind']),
    def('reading_send_message', '向用户发送一条读书聊天消息，用于讨论书中内容、回答用户或分享阅读感想，不绑定具体文字片段。每条最多4000字符，不会自动唤醒其他助手；仅共读任务可用，不会创建新聊天框。', { content: { type: 'string', minLength: 1, maxLength: 4000 } }, ['content']),
    def('reading_finish', '结束本助手的这轮共读并安排结束摘要，不结束其他伙伴的阅读，不删除书籍、聊天或笔记。仅共读任务可用；自己在普通聊天读书时无需调用，不用于结束一次发言。', {}),
];
export const MAIN_READING_TOOLS = READING_TOOLS.filter(t => !['reading_send_message', 'reading_finish'].includes(t.name));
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
                    fail('阅读工具参数格式不正确');
                const args = object(req.arguments), props = object(object(d.parameters).properties);
                if (Object.keys(args).some(k => !(k in props)))
                    fail('包含未知阅读参数');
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
                    if (task.agent_id !== agent || (snapshot.reading.sharedConversation?task.parent_conversation_id:task.child_conversation_id) !== row.conversation_id)
                        fail('共读身份不符', 'invalid_state');
                    const active = (await this.s.db.execute(sql `SELECT id FROM reading_work_v1 WHERE id=${snapshot.reading.workId} AND task_id=${task.id} AND generation_id=${String(row.id)} AND status='running' AND lease_until>now()`)).rows.length;
                    if (!active)
                        fail('共读租约已失效', 'invalid_state');
                }
                let resultTokenBudget: number | undefined;
                if (d.name === 'reading_read') {
                    const budget = snapshot.context_policy?.budget.inputTokens;
                    if (budget) {
                        const prior = (await this.s.db.execute(sql `SELECT t.model_result,t.result FROM tool_call t WHERE t.generation_id=${String(row.id)}`)).rows;
                        const system = (await this.s.db.execute(sql `SELECT system_prompt_snapshot FROM generation WHERE id=${String(row.id)}`)).rows[0];
                        const remaining = budget - estimateTokens(String(system?.system_prompt_snapshot ?? '')) - (snapshot.context_messages ?? []).reduce((n, m) => n + estimateMessageTokens(m), 0) - prior.reduce((n,t)=>n+estimateTokens(JSON.stringify(t.model_result??t.result??'')),0) - 1024;
                        resultTokenBudget = Math.max(0, remaining - 512);
                        const available = Math.floor(remaining / 2);
                        if (available < 100)
                            fail('本次阅读输入预算已接近上限，请在下一轮继续读取', 'invalid_state');
                        args.limit = Math.min(Number(args.limit ?? 6000), available);
                    }
                }
                if ((await this.s.assertAgentEnabled(agent)).tools[d.name] === false) fail('当前伙伴未获授权使用此阅读工具', 'invalid_state');
                const declared = snapshot.tools?.flatMap(t => [t, ...(t.toolbox_catalog ?? [])]).find(t => t.name === d.name);
                if (d.name === 'reading_annotate' && args.visibility === undefined) {
                    // Honor the declaration frozen for this Generation: an older model was told
                    // that omitted visibility meant private, so never expose its notes on upgrade.
                    const visibility = object(object(object(declared?.parameters).properties).visibility);
                    args.visibility = visibility.default === 'public' ? 'public' : 'private';
                }
                const result = await this.invoke(d.name, args, { user, agent, task, resultTokenBudget, operation: 'tool:' + ctx.toolCallId, conversation: String(row.conversation_id), emitInvitation: d.name==='reading_start' ? declared?.description?.startsWith('邀请用户一起读书')===true : undefined });
                return { status: 'completed' as const, result };
            });
    }
    async invoke(name: string, args: Record<string, unknown>, ctx: {
        user: string;
        agent: string;
        task?: ReadingTask;
        operation: string;
        conversation: string;
        emitInvitation?: boolean;
        resultTokenBudget?: number;
    }) {
        const { user, agent, task } = ctx, db = this.s.db;
        if (name === 'reading_list_books')
            return { books: (await db.execute(sql `SELECT b.id,b.title,b.author,b.sha256,b.paragraph_count FROM reading_book_v1 b WHERE b.owner_id=${user} AND b.deleted_at IS NULL ORDER BY b.id LIMIT 50`)).rows };
        if (name === 'reading_start') {
            const binding = (await db.execute(sql `SELECT conversation_id FROM reading_binding_v1 WHERE agent_id=${agent} AND owner_id=${user}`)).rows[0];
            if (binding?.conversation_id !== ctx.conversation || task)
                fail('请从书房绑定的主聊天发起', 'invalid_state');
            return this.s.createRoom(user, { book_id: text(args.book_id, 160), agent_ids: [agent], minutes: args.minutes ?? 60, operation_key: ctx.operation }, ctx.emitInvitation===false?undefined:{ agentId: agent, conversationId: ctx.conversation });
        }
        if (name === 'reading_get_state' && !task) {
            if (args.book_id) {
                const bookId=text(args.book_id,160);await this.s.assertBook(user,bookId);
                return { book_id:bookId, progress:await this.s.progress(user,bookId,agent) };
            }
            return { tasks: (await db.execute(sql `SELECT id,room_id,status FROM reading_task_v1 WHERE owner_id=${user} AND agent_id=${agent} AND (${!args.task_id} OR id=${String(args.task_id ?? '')}) ORDER BY created_at DESC LIMIT 10`)).rows };
        }
        const room = task ? await this.s.room(user, task.room_id) : undefined;
        if (!task && !['reading_read','reading_get_annotations','reading_annotate'].includes(name))
            fail('此操作仅供共读任务使用', 'invalid_state');
        if(!room&&typeof args.book_id!=='string')fail('自己读书请提供book_id，无需发起共读');
        const bookId = room ? String(room.book_id) : text(args.book_id,160);
        if (room && args.book_id !== undefined && args.book_id !== bookId) fail('不能在当前共读任务中切换到另一本书');
        await this.s.assertBook(user, bookId);
        if (name === 'reading_get_state' && task && room)
            return { task_id: task.id, book_id: bookId, status: room.status, progress: await this.s.progress(user, bookId, agent), events: (await db.execute(sql `SELECT id,seq,kind,left(content,800) AS content FROM reading_event_v1 WHERE room_id=${task.room_id} AND (actor_key=${agent} OR visible_to ? ${agent} OR (actor_key=${'human:' + user} AND kind IN ('user_message','start'))) AND seq<=${task.cutoff_seq ?? Number(room.event_seq)} ORDER BY seq DESC LIMIT 20`)).rows.reverse() };
        if (room && room.status !== 'active') fail('共读已暂停或正在结束', 'invalid_state');
        if (name === 'reading_read') {
            const book = await this.s.book(user, bookId), current = await this.s.progress(user, bookId, agent), settings=object(current.settings), continuing=args.after===undefined&&args.offset===undefined;
            if(continuing&&settings.read_next_ordinal===null)return{book_id:bookId,sha256:book.sha256,paragraphs:[],next_ordinal:null,next_offset:0,eof:true};
            const after=integer(args.after ?? (continuing ? settings.read_next_ordinal ?? current.current_ordinal : current.current_ordinal),0,book.paragraph_count-1),limit=integer(args.limit??6000,1,6000),offset=integer(args.offset ?? (continuing?settings.read_next_offset??0:0),0,6000);
            let used = 0, resultTokens = 128, metadataLimited = false;
            const paragraphs = [];
            for (const p of book.chapters.flatMap(c => c.paragraphs).filter(p => p.ordinal >= after)) {
                const chars = Array.from(p.text), start = p.ordinal === after ? offset : 0;
                if (start >= chars.length)
                    fail('段落分页位置超出正文');
                const take = Math.min(chars.length - start, limit - used);
                if (take <= 0)
                    break;
                const part = { ...p, text: chars.slice(start, start + take).join(''), start_offset: start, end_offset: start + take, complete: start + take === chars.length };
                const cost = estimateTokens(JSON.stringify(part));
                if (ctx.resultTokenBudget !== undefined && resultTokens + cost > ctx.resultTokenBudget) { metadataLimited = true; break; }
                paragraphs.push(part); resultTokens += cost;
                used += take;
                if (start + take < chars.length || used >= limit)
                    break;
            }
            if (metadataLimited && !paragraphs.length) throw new AppError('context_budget_exceeded', {message:'本次阅读结果无法容纳段落信息，请减少limit或在下一轮继续'});
            const last = paragraphs.at(-1);
            if (last)
                await db.execute(sql `INSERT INTO reading_progress_v1(book_id,actor_key,current_ordinal,max_ordinal,settings) VALUES(${bookId},${agent},${last.ordinal},${last.ordinal},${JSON.stringify({ read_ends: Object.fromEntries(paragraphs.map(p => [p.id, p.end_offset])), read_next_ordinal:last.complete?(last.ordinal+1<book.paragraph_count?last.ordinal+1:null):last.ordinal, read_next_offset:last.complete?0:last.end_offset })}::jsonb) ON CONFLICT(book_id,actor_key) DO UPDATE SET current_ordinal=excluded.current_ordinal,max_ordinal=greatest(reading_progress_v1.max_ordinal,excluded.max_ordinal),settings=jsonb_set(reading_progress_v1.settings||(excluded.settings-'read_ends'),'{read_ends}',(SELECT coalesce(jsonb_object_agg(k,v),'{}'::jsonb) FROM (SELECT key AS k,max(value::int) AS v FROM (SELECT * FROM jsonb_each_text(coalesce(reading_progress_v1.settings->'read_ends','{}'::jsonb)) UNION ALL SELECT * FROM jsonb_each_text(excluded.settings->'read_ends')) ends GROUP BY key) merged)),updated_at=now()`);
            return { book_id: bookId, sha256: book.sha256, paragraphs, next_ordinal: last ? (last.complete ? (last.ordinal + 1 < book.paragraph_count ? last.ordinal + 1 : null) : last.ordinal) : null, next_offset: last && !last.complete ? last.end_offset : 0, budget_limited: limit < 6000 || metadataLimited };
        }
        if (name === 'reading_get_annotations') {
            const all = await this.s.annotations(user, bookId, agent, typeof args.after === 'string' ? args.after : ''), limit = integer(args.limit ?? 10, 1, 10), notes = [];
            let chars = 0;
            const annotatedBook = await this.s.book(user, bookId);
            for (const n of all) {
                const paragraph = this.s.paragraph(annotatedBook, String(n.paragraph_id));
                const selected = Array.from(paragraph.text).slice(Number(n.start_offset), Number(n.end_offset));
                const quote = selected.slice(0, 1200).join('');
                const size = Array.from(String(n.content ?? '')).length + Array.from(quote).length + 300;
                if (notes.length >= limit || chars + size > 6000)
                    break;
                chars += size;
                notes.push({ id: n.id, actor: n.author_name, paragraph_id: n.paragraph_id, fingerprint: n.fingerprint, start: n.start_offset, end: n.end_offset, kind: n.kind, content: n.content, quote, quote_truncated: selected.length > 1200, reply_to: n.reply_to, visibility: n.visibility });
            }
            return { notes, next_after: notes.length && (notes.length < all.length || all.length === 50) ? notes.at(-1)!.id : null };
        }
        if (name === 'reading_annotate') {
            const book = await this.s.book(user, bookId), p = this.s.paragraph(book, String(args.paragraph_id)), progress = await this.s.progress(user, bookId, agent);
            if (p.ordinal > Number(progress.max_ordinal) || Number(object(object(progress.settings).read_ends)[p.id] ?? -1) < Number(args.end ?? Array.from(p.text).length))
                fail('请先读取批注所处文字；分页批注请填写已读 start/end');
            return this.s.annotate(user, bookId, { ...args, ...(task?{room_id:task.room_id}:{}), operation_key: ctx.operation }, agent, task?.id);
        }
        if (name === 'reading_send_message' && task) {
            const progress = await this.s.progress(user, bookId, agent);
            return db.transaction(async (tx) => {
                const r = (await tx.execute(sql `SELECT status FROM reading_room_v1 WHERE id=${task.room_id} FOR UPDATE`)).rows[0];
                if (r?.status !== 'active')
                    fail('共读正在结束', 'invalid_state');
                return this.s.event(tx, task.room_id, agent, 'assistant_message', text(args.content), {}, ctx.operation, task.id, ['human'], Number(progress.max_ordinal));
            });
        }
        if (name === 'reading_finish' && task)
            return this.s.finishParticipant(user, task.id);
        return fail('工具不存在', 'not_found');
    }
}
