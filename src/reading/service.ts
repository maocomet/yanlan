import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import { ulid } from '../types/ulid.js';
import { ManagedMemoryService } from '../managed-memory/service.js';
import { conversationTitles } from '../chat/conversation-title.js';
import { ConversationRepository, RuntimeConfigRepository, MessageRepository } from '../repository/index.js';
import { runtimeIdentity } from '../rotation/service.js';
import { parseBook, type BookChapter } from './book.js';
export const READING_TOOL_NAMES = ['reading_list_books','reading_get_state','reading_start','reading_read','reading_get_annotations','reading_annotate','reading_send_message','reading_finish'] as const;
export type Row = Record<string, unknown>;
export const object = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
export function fail(message: string, code: 'validation_error' | 'invalid_state' | 'not_found' | 'version_conflict' = 'validation_error'): never { throw new AppError(code, { message }); }
export function text(v: unknown, max = 4000): string {
    if (typeof v !== 'string' || !v.trim() || Array.from(v).length > max)
        fail('文字为空或超过长度限制');
    return v.trim();
}
export function integer(v: unknown, min: number, max: number) {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max)
        fail('数值超出允许范围');
    return v;
}
export function key(v: unknown) {
    if (typeof v !== 'string' || !/^[-_a-zA-Z0-9:.]{8,160}$/u.test(v))
        fail('缺少有效操作标识');
    return v;
}
export interface ReadingBook extends Row {
    id: string;
    owner_id: string;
    title: string;
    sha256: string;
    chapters: BookChapter[];
    paragraph_count: number;
}
export interface ReadingTask extends Row {
    id: string;
    room_id: string;
    owner_id: string;
    agent_id: string;
    parent_conversation_id: string | null;
    child_conversation_id: string | null;
    binding_snapshot: Row;
    status: string;
    runtime_identity: string;
    checkpoint: Row;
    checkpoint_seq: number;
    model_calls: number;
    max_calls: number;
    cutoff_seq: number | null;
    summary: string | null;
    delivered_message_id: string | null;
}
export class ReadingService {
    constructor(readonly db: DbClient, readonly enabled = false) { }
    async authorize(user: string) { await new ManagedMemoryService(this.db).authorizeUser(user); }
    writable() {
        if (!this.enabled)
            fail('书房共读暂未启用，已有资料保留', 'invalid_state');
    }
    async library(user: string) { await this.authorize(user); return (await this.db.execute(sql `SELECT id,title,author,sha256,original_name,paragraph_count,created_at,(cover_data IS NOT NULL) AS has_cover FROM reading_book_v1 WHERE owner_id=${user} AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 200`)).rows; }
    async assertBook(user:string,id:string){await this.authorize(user);if(!(await this.db.execute(sql`SELECT id FROM reading_book_v1 WHERE id=${id} AND owner_id=${user} AND deleted_at IS NULL`)).rows.length)fail('书籍不存在','not_found');}
    async book(user: string, id: string): Promise<ReadingBook> { await this.authorize(user); const r = (await this.db.execute<ReadingBook>(sql `SELECT id,owner_id,title,author,sha256,chapters,paragraph_count,created_at FROM reading_book_v1 WHERE id=${id} AND owner_id=${user} AND deleted_at IS NULL`)).rows[0]; return r ?? fail('书籍不存在', 'not_found'); }
    async import(user: string, bytes: Buffer, name: string) {
        this.writable();
        await this.authorize(user);
        const parsed = await parseBook(bytes, name);
        return this.db.transaction(async (db) => {
            await db.execute(sql `SELECT id FROM user_account WHERE id=${user} FOR UPDATE`);
            const existing = (await db.execute(sql `SELECT id FROM reading_book_v1 WHERE owner_id=${user} AND sha256=${parsed.sha256}`)).rows[0];
            if (existing)
                return { id: existing.id, duplicate: true };
            const usage = (await db.execute(sql `SELECT count(*)::int n,coalesce(sum(octet_length(original_data)),0)::bigint bytes FROM reading_book_v1 WHERE owner_id=${user}`)).rows[0]!;
            if (Number(usage.n) >= 200 || Number(usage.bytes) + bytes.length > 512 * 1024 * 1024)
                fail('书库已达到 200 本或 512 MiB 限制');
            const id = ulid();
            await db.execute(sql `INSERT INTO reading_book_v1(id,owner_id,title,author,sha256,original_name,original_data,chapters,paragraph_count,cover_data,cover_mime) VALUES(${id},${user},${parsed.title},${parsed.author},${parsed.sha256},${name.slice(0, 250)},${bytes},${JSON.stringify(parsed.chapters)}::jsonb,${parsed.paragraphCount},${parsed.cover?.data ?? null},${parsed.cover?.mime ?? null})`);
            return { id, duplicate: false };
        });
    }
    async settings(user: string) {
        await this.authorize(user);
        const agents = (await this.db.execute(sql `SELECT a.id,a.name,b.conversation_id,b.revision FROM ai_actor a LEFT JOIN reading_binding_v1 b ON b.agent_id=a.id AND b.owner_id=${user} WHERE a.kind='ai' AND NOT EXISTS(SELECT 1 FROM sync_tombstone st WHERE st.entity_type='agent' AND st.entity_id=a.id) ORDER BY a.created_at LIMIT 200`)).rows;
        const conversations = [];
        for (const a of agents) {
            const settings = await new ManagedMemoryService(this.db).settings(String(a.id));
            a.reading_enabled = READING_TOOL_NAMES.some(name => settings.tools[name] !== false);
            const rows = (await new ConversationRepository(this.db).listByAgent(String(a.id), { limit: 200 })).items;
            conversations.push(...await conversationTitles(this.db, user, rows.filter(c => !c.deletedAt && c.status === 'active')));
        }
        const active = (await this.db.execute(sql `SELECT agent_id,parent_conversation_id,room_id FROM reading_task_v1 WHERE owner_id=${user} AND status NOT IN ('delivered','cancelled')`)).rows;
        return { enabled: this.enabled, agents, conversations: conversations.map(c => ({ id: c.id, agent_id: c.agentId, title: c.title || '新的一页' })), active };
    }
    async bind(user: string, agent: string, raw: Row) {
        this.writable();
        await this.authorize(user);
        const revision = integer(raw.revision ?? 0, 0, 2147483646), conversation = typeof raw.conversation_id === 'string' ? raw.conversation_id : null;
        return this.db.transaction(async (db) => {
            if (!(await db.execute(sql `SELECT id FROM ai_actor WHERE id=${agent} AND kind='ai' AND NOT EXISTS(SELECT 1 FROM sync_tombstone st WHERE st.entity_type='agent' AND st.entity_id=ai_actor.id) FOR UPDATE`)).rows.length)
                fail('伙伴不存在', 'not_found');
            if (conversation) {
                const c = await new ConversationRepository(db).findById(conversation);
                if (!c || c.agentId !== agent || c.internalTaskId || c.deletedAt || c.status !== 'active')
                    fail('请选择这位伙伴有效的主聊天框');
            }
            const old = (await db.execute(sql `SELECT * FROM reading_binding_v1 WHERE agent_id=${agent} FOR UPDATE`)).rows[0];
            if (Number(old?.revision ?? 0) !== revision)
                fail('绑定已经变化，请重新读取', 'version_conflict');
            const active = (await db.execute(sql `SELECT id FROM reading_task_v1 WHERE agent_id=${agent} AND status NOT IN ('delivered','cancelled') LIMIT 1`)).rows.length;
            if (active && raw.confirm_active !== true)
                fail('还有未结束的共读；确认后更换只影响之后的邀请，当前共读继续使用原绑定', 'invalid_state');
            await db.execute(sql `INSERT INTO reading_binding_v1(agent_id,owner_id,conversation_id,revision) VALUES(${agent},${user},${conversation},1) ON CONFLICT(agent_id) DO UPDATE SET conversation_id=excluded.conversation_id,revision=reading_binding_v1.revision+1,updated_at=now()`);
            return (await db.execute(sql `SELECT * FROM reading_binding_v1 WHERE agent_id=${agent}`)).rows[0];
        });
    }
    paragraph(book: ReadingBook, id: string) {
        for (const c of book.chapters) {
            const p = c.paragraphs.find(p => p.id === id);
            if (p)
                return p;
        }
        return fail('段落锚点不属于当前版本', 'version_conflict');
    }
    async progress(user: string, bookId: string, actor = 'human') { await this.assertBook(user, bookId); return (await this.db.execute(sql `SELECT current_ordinal,max_ordinal,settings FROM reading_progress_v1 WHERE book_id=${bookId} AND actor_key=${actor === 'human' ? 'human:' + user : actor}`)).rows[0] ?? { current_ordinal: 0, max_ordinal: 0, settings: {} }; }
    async saveProgress(user: string, bookId: string, raw: Row) {
        this.writable();
        const book = await this.book(user, bookId);
        const ordinal = integer(raw.ordinal, 0, book.paragraph_count - 1), s = object(raw.settings);
        const settings = { anchor_offset: integer(s.anchor_offset ?? 0, 0, Array.from(book.chapters.flatMap(c => c.paragraphs).find(p => p.ordinal === ordinal)!.text).length), font: integer(s.font ?? 18, 12, 40), line_height: typeof s.line_height === 'number' && s.line_height >= 1.4 && s.line_height <= 2.4 ? s.line_height : 1.8, theme: ['paper', 'night', 'sage'].includes(String(s.theme)) ? s.theme : 'paper' };
        await this.db.execute(sql `INSERT INTO reading_progress_v1(book_id,actor_key,current_ordinal,max_ordinal,settings) VALUES(${bookId},${'human:' + user},${ordinal},${ordinal},${JSON.stringify(settings)}::jsonb) ON CONFLICT(book_id,actor_key) DO UPDATE SET current_ordinal=excluded.current_ordinal,max_ordinal=greatest(reading_progress_v1.max_ordinal,excluded.max_ordinal),settings=excluded.settings,updated_at=now()`);
        return this.progress(user, bookId);
    }
    async page(user: string, bookId: string, after = 0) {
        const book = await this.book(user, bookId);
        integer(after, 0, book.paragraph_count - 1);
        let size = 0;
        const paragraphs = [];
        for (const p of book.chapters.flatMap(chapter => chapter.paragraphs)) {
            if (p.ordinal < after)
                continue;
            if (paragraphs.length >= 50 || size + Array.from(p.text).length > 12000 && paragraphs.length)
                break;
            size += Array.from(p.text).length;
            paragraphs.push({ ...p, chapter_id: book.chapters.find(c => c.paragraphs.some(v => v.id === p.id))!.id });
        }
        return { id: book.id, title: book.title, sha256: book.sha256, paragraph_count: book.paragraph_count, toc: book.chapters.map(c => ({ id: c.id, title: c.title, ordinal: c.paragraphs[0]!.ordinal })), paragraphs, next_ordinal: paragraphs.length && paragraphs.at(-1)!.ordinal + 1 < book.paragraph_count ? paragraphs.at(-1)!.ordinal + 1 : null, progress: await this.progress(user, bookId) };
    }
    async grant(user: string, bookId: string, agent: string, enabled: boolean) {
        this.writable();
        await this.assertBook(user, bookId);
        if (!(await this.db.execute(sql `SELECT id FROM ai_actor WHERE id=${agent} AND kind='ai' AND NOT EXISTS(SELECT 1 FROM sync_tombstone st WHERE st.entity_type='agent' AND st.entity_id=ai_actor.id)`)).rows.length)
            fail('伙伴不存在', 'not_found');
        if (typeof enabled !== 'boolean') fail('访问选项无效');
        // Legacy endpoint retained; books now belong to the user library, not per-book grants.
        return { enabled: true };
    }
    async task(user: string, id: string): Promise<ReadingTask> { await this.authorize(user); const r = (await this.db.execute<ReadingTask>(sql `SELECT * FROM reading_task_v1 WHERE id=${id} AND owner_id=${user}`)).rows[0]; return r ?? fail('共读任务不存在', 'not_found'); }
    async room(user: string, id: string) { await this.authorize(user); const r = (await this.db.execute(sql `SELECT * FROM reading_room_v1 WHERE id=${id} AND owner_id=${user}`)).rows[0]; return r ?? fail('共读房间不存在', 'not_found'); }
    async rooms(user: string, before = '') { await this.authorize(user); return (await this.db.execute(sql `SELECT r.id,r.book_id,b.title,r.status,r.created_at,r.finished_at,r.event_seq,r.seen_seq,(SELECT coalesce(jsonb_agg(a.name ORDER BY t.id),'[]'::jsonb) FROM reading_task_v1 t JOIN ai_actor a ON a.id=t.agent_id WHERE t.room_id=r.id AND t.owner_id=${user}) AS participants FROM reading_room_v1 r JOIN reading_book_v1 b ON b.id=r.book_id WHERE r.owner_id=${user} AND (${before === ''} OR r.id<${before}) ORDER BY r.id DESC LIMIT 51`)).rows; }
    async assertAgentEnabled(agent: string, db: DbClient = this.db) {
        const settings = await new ManagedMemoryService(db).settings(agent);
        if (!READING_TOOL_NAMES.some(name => settings.tools[name] !== false)) fail('请先在伙伴本地工具中开启共读', 'invalid_state');
        return settings;
    }
    async createRoom(user: string, raw: Row, invitation?: {agentId:string;conversationId:string}) {
        this.writable();
        const book = await this.book(user, String(raw.book_id));
        const agents = Array.isArray(raw.agent_ids) ? [...new Set(raw.agent_ids)] : [];
        if (agents.length > 6 || agents.some(a => typeof a !== 'string'))
            fail('每次最多邀请六位伙伴');
        const minutes = integer(raw.minutes ?? 60, 5, 240), idle = integer(raw.idle_minutes ?? 30, 5, 120), operation = key(raw.operation_key);
        return this.db.transaction(async (db) => {
            await db.execute(sql `SELECT id FROM user_account WHERE id=${user} FOR UPDATE`);
            const duplicate = (await db.execute(sql `SELECT room_id,data FROM reading_event_v1 WHERE actor_key=${'human:' + user} AND operation_key=${'start:' + operation} LIMIT 1`)).rows[0];
            if (duplicate) {
                if (object(duplicate.data).book_id !== book.id || (object(duplicate.data).room_id ?? null) !== (raw.room_id ?? null) || JSON.stringify(object(duplicate.data).agent_ids) !== JSON.stringify([...agents].sort()) || (object(duplicate.data).invitation_conversation_id ?? null)!==(invitation?.conversationId??null))
                    fail('操作标识已用于另一轮共读', 'version_conflict');
                return { id: duplicate.room_id, duplicate: true, ...(object(duplicate.data).invitation_message_id?{invitation_message_id:object(duplicate.data).invitation_message_id}:{}) };
            }
            let targetRoom=typeof raw.room_id==='string'?raw.room_id:undefined;
            if(invitation&&!targetRoom){
                const prior=(await db.execute(sql`SELECT r.id FROM reading_room_v1 r JOIN reading_task_v1 t ON t.room_id=r.id WHERE r.owner_id=${user} AND r.book_id=${book.id} AND r.status IN ('active','paused') AND t.agent_id=${invitation.agentId} AND t.parent_conversation_id=${invitation.conversationId} AND t.status IN ('queued','active','error') ORDER BY r.created_at DESC LIMIT 1`)).rows[0];
                if(prior)targetRoom=String(prior.id);
            }
            const existing = targetRoom ? (await db.execute(sql`SELECT * FROM reading_room_v1 WHERE id=${targetRoom} AND owner_id=${user} AND book_id=${book.id} FOR UPDATE`)).rows[0] : undefined;
            if (targetRoom && (!existing || existing.status !== 'active' && !(invitation&&existing.status==='paused'))) fail('本轮共读已不可邀请', 'invalid_state');
            const members = existing ? (await db.execute(sql`SELECT agent_id FROM reading_task_v1 WHERE room_id=${String(existing.id)}`)).rows.map(t => String(t.agent_id)) : [];
            if (new Set([...members, ...agents]).size > 6) fail('每轮最多六位伙伴');
            const bindings = [];
            for (const agent of agents) {
                if (members.includes(String(agent))) continue;
                await this.assertAgentEnabled(String(agent), db);
                if (!(await db.execute(sql `SELECT id FROM ai_actor WHERE id=${String(agent)} AND NOT EXISTS(SELECT 1 FROM sync_tombstone st WHERE st.entity_type='agent' AND st.entity_id=ai_actor.id)`)).rows.length)
                    fail('伙伴不存在', 'not_found');
                const b = (await db.execute(sql `SELECT b.*,c.deleted_at,c.status,c.internal_task_id FROM reading_binding_v1 b JOIN conversation c ON c.id=b.conversation_id WHERE b.agent_id=${String(agent)} AND b.owner_id=${user} AND c.agent_id=b.agent_id FOR UPDATE OF b,c`)).rows[0];
                if (!b || b.deleted_at || b.status !== 'active' || b.internal_task_id)
                    fail('请先为受邀伙伴选择有效主聊天框', 'invalid_state');
                const runtime = await new RuntimeConfigRepository(db).findByAgent(String(agent));
                if (!runtime)
                    fail('伙伴尚未配置模型', 'invalid_state');
                bindings.push({ agent: String(agent), binding: b, identity: runtimeIdentity(runtime) });
            }
            if(existing?.status==='paused'&&bindings.length)fail('请先恢复共读再邀请新伙伴','invalid_state');
            if(invitation && !bindings.some(b=>b.agent===invitation.agentId&&b.binding.conversation_id===invitation.conversationId) && !(existing&&(await db.execute(sql`SELECT id FROM reading_task_v1 WHERE room_id=${String(existing.id)} AND agent_id=${invitation.agentId} AND parent_conversation_id=${invitation.conversationId}`)).rows.length)) fail('邀请与已绑定的伙伴聊天不符','invalid_state');
            const room = existing ? String(existing.id) : ulid(), now = new Date(), expires = new Date(now.getTime() + minutes * 60000), idleAt = new Date(now.getTime() + idle * 60000);
            if (!existing) await db.execute(sql `INSERT INTO reading_room_v1(id,owner_id,book_id,config,expires_at,idle_deadline,next_random_at) VALUES(${room},${user},${book.id},${JSON.stringify({ minutes, idle_minutes: idle, random_enabled: raw.random_enabled === true })}::jsonb,${expires},${idleAt},${raw.random_enabled === true ? new Date(now.getTime() + (5 + Math.floor(Math.random() * 10)) * 60000) : null})`);
            for (const b of bindings) {
                const task = ulid();
                await db.execute(sql `INSERT INTO reading_task_v1(id,room_id,owner_id,agent_id,parent_conversation_id,binding_snapshot,runtime_identity,max_calls) VALUES(${task},${room},${user},${b.agent},${String(b.binding.conversation_id)},${JSON.stringify(b.binding)}::jsonb,${b.identity},${integer(raw.max_calls ?? 20, 2, 200)})`);
                await this.enqueue(db, task, 'message', 'start:' + operation, null);
            }
            let invitationMessageId:string|undefined;
            if(invitation){
                const messages=new MessageRepository(db);
                const prior=(await db.execute(sql`SELECT id FROM message WHERE conversation_id=${invitation.conversationId} AND agent_id=${invitation.agentId} AND deleted_at IS NULL AND source_event->>'kind'='reading_invitation' AND source_event->>'room_id'=${room} LIMIT 1`)).rows[0];
                if(prior)invitationMessageId=String(prior.id);
                else{
                    const message=await messages.create({id:ulid(),createdAt:now,conversationId:invitation.conversationId,conversationSeq:await messages.nextConversationSeq(invitation.conversationId),agentId:invitation.agentId,authorKind:'ai',role:'assistant',contentType:'text',content:'邀请你一起读《'+book.title+'》',status:'complete',sourceEvent:{kind:'reading_invitation',room_id:room,book_id:book.id,book_title:book.title}});
                    invitationMessageId=message.id;await new ConversationRepository(db).touch(invitation.conversationId);
                }
            }
            await this.event(db, room, 'human:' + user, 'start', '开始共读', { book_id: book.id, agent_ids: [...agents].sort(), ...(raw.room_id ? { room_id: raw.room_id } : {}),...(invitation?{invitation_conversation_id:invitation.conversationId,invitation_message_id:invitationMessageId}:{}) }, 'start:' + operation);
            return { id: room, duplicate: false,...(invitationMessageId?{invitation_message_id:invitationMessageId}:{}) };

        });
    }
    async event(db: DbClient, room: string, actor: string, kind: string, content: string, data: Row, operation: string, task: string | null = null, visible: string[] = ['human'], spoiler = 0) {
        const prior = (await db.execute(sql `SELECT * FROM reading_event_v1 WHERE room_id=${room} AND actor_key=${actor} AND operation_key=${operation}`)).rows[0];
        if (prior) {
            if (prior.kind !== kind || prior.content !== content || (prior.task_id ?? null) !== task || Object.keys({ ...object(prior.data), ...data }).some(k => JSON.stringify(object(prior.data)[k]) !== JSON.stringify(data[k])))
                fail('操作标识已用于不同内容', 'version_conflict');
            return prior;
        }
        const r = (await db.execute(sql `UPDATE reading_room_v1 SET event_seq=event_seq+1 WHERE id=${room} RETURNING event_seq`)).rows[0];
        if (!r)
            fail('房间不存在', 'not_found');
        const id = ulid();
        return (await db.execute(sql `INSERT INTO reading_event_v1(id,room_id,seq,task_id,actor_key,kind,content,data,operation_key,visible_to,spoiler_ordinal) VALUES(${id},${room},${Number(r.event_seq)},${task},${actor},${kind},${content},${JSON.stringify(data)}::jsonb,${operation},${JSON.stringify(visible)}::jsonb,${spoiler}) RETURNING *`)).rows[0]!;
    }
    async enqueue(db: DbClient, task: string, kind: string, operation: string, event: string | null) { await db.execute(sql `INSERT INTO reading_work_v1(id,task_id,kind,event_id,operation_key) VALUES(${ulid()},${task},${kind},${event},${operation}) ON CONFLICT(task_id,operation_key) DO NOTHING`); }
    async events(user: string, roomId: string, after = 0) { const room = await this.room(user, roomId), progress = await this.progress(user, String(room.book_id)); return (await this.db.execute(sql `SELECT id,seq,task_id,actor_key,kind,content,data,created_at FROM reading_event_v1 WHERE room_id=${roomId} AND seq>${after} AND visible_to ? 'human' AND spoiler_ordinal<=${Number(progress.max_ordinal)} ORDER BY seq LIMIT 100`)).rows; }
    async send(user: string, roomId: string, raw: Row) {
        this.writable();
        await this.room(user, roomId);
        const content = text(raw.content), operation = key(raw.operation_key);
        return this.db.transaction(async (db) => {
            const r = (await db.execute(sql `SELECT * FROM reading_room_v1 WHERE id=${roomId} FOR UPDATE`)).rows[0];
            if (r?.status !== 'active')
                fail('共读已暂停或正在结束', 'invalid_state');
            if (r.owner_id !== user) fail('房间不存在', 'not_found');
            const prior = (await db.execute(sql`SELECT * FROM reading_event_v1 WHERE room_id=${roomId} AND actor_key=${'human:' + user} AND operation_key=${operation}`)).rows[0];
            if (prior) {
                if (prior.content !== content || (prior.task_id ?? null) !== (typeof raw.task_id === 'string' ? raw.task_id : null) || object(prior.data).notify !== (raw.notify !== false)) fail('操作标识已用于不同内容', 'version_conflict');
                return prior;
            }
            const targets = (await db.execute(sql`SELECT id FROM reading_task_v1 WHERE room_id=${roomId} AND status IN ('queued','active') AND (${typeof raw.task_id !== 'string'} OR id=${typeof raw.task_id === 'string' ? raw.task_id : ''})`)).rows;
            if (raw.notify !== false && !targets.length) fail('本轮没有可接收消息的共读伙伴');
            const event = await this.event(db, roomId, 'human:' + user, 'user_message', content, { notify: raw.notify !== false, ...(typeof raw.task_id !== 'string' ? { recipients: targets.map(t => t.id) } : {}) }, operation, typeof raw.task_id === 'string' && targets[0] ? String(targets[0].id) : null);
            if (raw.notify !== false) for (const t of targets) await this.enqueue(db, String(t.id), 'message', 'event:' + String(event.id), String(event.id));
            await db.execute(sql `UPDATE reading_room_v1 SET idle_deadline=now()+((config->>'idle_minutes')::int*interval '1 minute') WHERE id=${roomId}`);
            return event;
        });
    }
    async control(user: string, roomId: string, action: string) {
        this.writable();
        await this.room(user, roomId);
        return this.db.transaction(async (db) => {
            const r = (await db.execute(sql `SELECT * FROM reading_room_v1 WHERE id=${roomId} FOR UPDATE`)).rows[0];
            if (!r)
                fail('房间不存在', 'not_found');
            if (action === 'seen') {
                await db.execute(sql `UPDATE reading_room_v1 SET seen_seq=event_seq WHERE id=${roomId}`);
                return { ok: true };
            }
            if (!['pause', 'resume', 'finish'].includes(action))
                fail('操作无效');
            if (['finished', 'closing'].includes(String(r.status)) && action !== 'finish')
                fail('本轮已在结束', 'invalid_state');
            if (action === 'finish') {
                const tasks = (await db.execute(sql `UPDATE reading_task_v1 SET status='closing',cutoff_seq=coalesce(cutoff_seq,${Number(r.event_seq)}),finish_key=coalesce(finish_key,${'finish:' + roomId}),updated_at=now() WHERE room_id=${roomId} AND status NOT IN ('delivered','cancelled','summary_ready') RETURNING id`)).rows;
                for (const t of tasks)
                    await this.enqueue(db, String(t.id), 'finish', 'finish:' + roomId, null);
                const unfinished = (await db.execute(sql `SELECT id FROM reading_task_v1 WHERE room_id=${roomId} AND status NOT IN ('delivered','cancelled') LIMIT 1`)).rows.length;
                await db.execute(sql `UPDATE reading_room_v1 SET status=${unfinished ? 'closing' : 'finished'},finished_at=CASE WHEN ${unfinished === 0} THEN now() ELSE finished_at END WHERE id=${roomId}`);
            }
            else
                await db.execute(sql `UPDATE reading_room_v1 SET status=${action === 'pause' ? 'paused' : 'active'},idle_deadline=now()+((config->>'idle_minutes')::int*interval '1 minute') WHERE id=${roomId}`);
            return { ok: true };
        });
    }
    async finishParticipant(user:string,taskId:string){
        const task=await this.task(user,taskId);this.writable();
        return this.db.transaction(async db=>{
            const room=(await db.execute(sql`SELECT * FROM reading_room_v1 WHERE id=${task.room_id} AND owner_id=${user} FOR UPDATE`)).rows[0];
            if(!room)fail('共读房间不存在','not_found');
            const updated=await db.execute(sql`UPDATE reading_task_v1 SET status='closing',cutoff_seq=coalesce(cutoff_seq,${Number(room.event_seq)}),finish_key=coalesce(finish_key,${'participant:'+taskId}),updated_at=now() WHERE id=${taskId} AND status NOT IN ('delivered','cancelled','summary_ready') RETURNING id`);
            if(updated.rows.length)await this.enqueue(db,taskId,'finish','finish-participant:'+taskId,null);
            const others=(await db.execute(sql`SELECT id FROM reading_task_v1 WHERE room_id=${task.room_id} AND status IN ('queued','active') LIMIT 1`)).rows.length;
            if(!others&&room.status==='active')await db.execute(sql`UPDATE reading_room_v1 SET status='closing' WHERE id=${task.room_id}`);
            return{ok:true,task_id:taskId};
        });
    }
    async retry(user: string, taskId: string, raw: Row) {
        this.writable();
        const task = await this.task(user, taskId), operation = key(raw.operation_key);
        if (raw.confirm_cost !== true)
            fail('重新尝试会产生新的模型用量，请确认');
        return this.db.transaction(async (db) => {
            const locked = (await db.execute(sql `SELECT status FROM reading_task_v1 WHERE id=${taskId} FOR UPDATE`)).rows[0];
            if (!['error', 'closing'].includes(String(locked?.status)))
                fail('当前任务无需重试', 'invalid_state');
            if (task.child_conversation_id && (await db.execute(sql `SELECT id FROM generation WHERE conversation_id=${task.child_conversation_id} AND status IN ('pending','running','streaming') LIMIT 1`)).rows.length)
                fail('原生成尚未收束，请稍后核对', 'invalid_state');
            const old = (await db.execute(sql `SELECT * FROM reading_work_v1 WHERE task_id=${taskId} AND id=${String(raw.work_id)} AND status='failed' FOR UPDATE`)).rows[0];
            if (!old)
                fail('请选择已失败的本任务记录', 'not_found');
            if (task.model_calls >= task.max_calls)
                fail('本轮模型调用预算已用完，记录保留', 'invalid_state');
            await this.enqueue(db, taskId, String(old.kind), 'retry:' + operation, old.event_id ? String(old.event_id) : null);
            await db.execute(sql `UPDATE reading_task_v1 SET status=${old.kind === 'finish' ? 'closing' : 'active'},error_code=NULL WHERE id=${taskId}`);
            return { ok: true };
        });
    }
    async annotations(user: string, bookId: string, actor = 'human', after = '') { await this.assertBook(user, bookId); const progress = await this.progress(user, bookId); const own = actor === 'human' ? 'human:' + user : actor; return (await this.db.execute(sql `SELECT * FROM reading_annotation_v1 WHERE book_id=${bookId} AND id>${after} AND (actor_key=${own} OR visibility ? ${actor}) AND (${actor !== 'human'} OR actor_key=${own} OR ordinal<=${Number(progress.max_ordinal)}) ORDER BY id LIMIT 50`)).rows; }
    async annotate(user: string, bookId: string, raw: Row, actor = 'human', taskId?: string) {
        this.writable();
        const book = await this.book(user, bookId), p = this.paragraph(book, String(raw.paragraph_id)), chars = Array.from(p.text), start = integer(raw.start ?? 0, 0, chars.length), end = integer(raw.end ?? chars.length, start, chars.length);
        if (raw.fingerprint !== p.fingerprint)
            fail('书籍版本已变化，批注未绑定到其他段落', 'version_conflict');
        const kind = ['highlight', 'comment', 'bookmark'].includes(String(raw.kind)) ? String(raw.kind) : fail('批注类型无效');
        const content = kind === 'comment' ? text(raw.content) : typeof raw.content === 'string' ? raw.content.slice(0, 4000) : '';
        const own = actor === 'human' ? 'human:' + user : actor;
        const roomId = typeof raw.room_id === 'string' ? raw.room_id : null;
        let participants: string[] = [];
        if (roomId) {
            const room = await this.room(user, roomId);
            if (room.book_id !== bookId || room.status !== 'active')
                fail('房间与书籍不符或不可写');
            participants = (await this.db.execute(sql `SELECT agent_id FROM reading_task_v1 WHERE room_id=${roomId}`)).rows.map(t => String(t.agent_id));
            if (actor !== 'human' && !participants.includes(actor))
                fail('批注作者不属于当前读书房间');
        }
        else if(actor!=='human') {
            participants=(await this.db.execute(sql`SELECT id FROM ai_actor WHERE kind='ai' AND NOT EXISTS(SELECT 1 FROM sync_tombstone st WHERE st.entity_type='agent' AND st.entity_id=ai_actor.id)`)).rows.map(a=>String(a.id));
            if(!participants.includes(actor))fail('批注作者不存在','not_found');
        }
        // New AI notes default to the relevant partners, including the user.
        // Explicit private scopes and human notes keep their existing privacy semantics.
        const visibility = Array.isArray(raw.visibility) ? [...new Set(raw.visibility)]
            : raw.visibility === 'private' ? [actor]
            : raw.visibility === 'public' && (roomId || actor!=='human') ? ['human', ...participants]
            : raw.visibility === undefined ? actor !== 'human' ? ['human', ...participants] : [actor]
            : fail('批注可见范围无效');
        if (!visibility.length || visibility.some(a => typeof a !== 'string'))
            fail('批注可见范围无效');
        const operation = key(raw.operation_key);
        if (roomId) {
            if (visibility.some(v => v !== 'human' && !participants.includes(String(v))))
                fail('可见范围超出参与伙伴');
        }
        else if (visibility.some(v => v !== actor && (actor==='human' || v!=='human'&&!participants.includes(String(v)))))
            fail('批注可见范围超出当前账号');
        if (raw.reply_to) {
            const progress=await this.progress(user,bookId,actor);
            const visible=(await this.db.execute(sql`SELECT id FROM reading_annotation_v1 WHERE id=${String(raw.reply_to)} AND book_id=${bookId} AND owner_id=${user} AND (actor_key=${own} OR visibility ? ${actor}) AND (${actor!=='human'} OR actor_key=${own} OR ordinal<=${Number(progress.max_ordinal)})`)).rows;
            if (!visible.length)
                fail('不可回复无权限批注', 'not_found');
        }
        return this.db.transaction(async (db) => {
            if (roomId) {
                const locked = (await db.execute(sql `SELECT status FROM reading_room_v1 WHERE id=${roomId} FOR UPDATE`)).rows[0];
                if (locked?.status !== 'active')
                    fail('共读已暂停或正在结束', 'invalid_state');
            }
            const prev = (await db.execute(sql `SELECT * FROM reading_annotation_v1 WHERE owner_id=${user} AND actor_key=${own} AND operation_key=${operation}`)).rows[0];
            if (prev) {
                if (prev.book_id !== bookId || prev.paragraph_id !== p.id || prev.fingerprint !== p.fingerprint || prev.start_offset !== start || prev.end_offset !== end || prev.kind !== kind || prev.content !== content || JSON.stringify([...(prev.visibility as string[])].sort()) !== JSON.stringify([...visibility].sort()))
                    fail('操作标识已用于不同批注', 'version_conflict');
                return prev;
            }
            const id = ulid();
            const result = (await db.execute(sql `INSERT INTO reading_annotation_v1(id,book_id,room_id,owner_id,actor_key,author_name,paragraph_id,fingerprint,ordinal,start_offset,end_offset,kind,content,visibility,reply_to,operation_key) VALUES(${id},${bookId},${roomId},${user},${own},${actor === 'human' ? '我' : String((await db.execute(sql `SELECT name FROM ai_actor WHERE id=${actor}`)).rows[0]?.name ?? '伙伴')},${p.id},${p.fingerprint},${p.ordinal},${start},${end},${kind},${content},${JSON.stringify(visibility)}::jsonb,${typeof raw.reply_to === 'string' ? raw.reply_to : null},${operation}) RETURNING *`)).rows[0]!;
            if (roomId) {
                const event = await this.event(db, roomId, own, 'annotation', content, { annotation_id: id, paragraph_id: p.id }, 'annotation:' + id, taskId ?? null, visibility as string[], p.ordinal);
                if (actor === 'human') {
                    const targets = (await db.execute(sql `SELECT id,agent_id FROM reading_task_v1 WHERE room_id=${roomId} AND status IN ('queued','active')`)).rows;
                    for (const target of targets)
                        if (visibility.includes(String(target.agent_id))) {
                            const recent = (await db.execute(sql `SELECT id FROM reading_work_v1 WHERE task_id=${String(target.id)} AND kind='annotation' AND created_at>now()-interval '60 seconds' LIMIT 1`)).rows.length;
                            if (!recent) {
                                await this.enqueue(db, String(target.id), 'annotation', 'annotation:' + id, String(event.id));
                                await db.execute(sql `UPDATE reading_work_v1 SET available_at=now()+interval '10 seconds' WHERE task_id=${String(target.id)} AND operation_key=${'annotation:' + id}`);
                            }
                        }
                }
            }
            return result;
        });
    }
}
