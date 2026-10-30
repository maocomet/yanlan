import { beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { READING_TOOLS } from '../src/reading/tools.js';
import { argumentErrors } from '../src/toolbox/core.js';
import { ManagedMemoryService } from '../src/managed-memory/service.js';
import { READING_TOOL_NAMES, ReadingService } from '../src/reading/service.js';
import { ActorRepository, UserAccountRepository, ConversationRepository, RuntimeConfigRepository } from '../src/repository/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
let t: TestDb, s: ReadingService, user: string, a: string, b: string, ca: string, cb: string, book: string;
beforeAll(async () => { t = await createTestDb(resolveTestDatabaseUrl()!); });
afterAll(async () => { await t.pool.end(); });
beforeEach(async () => {
    await t.truncateAll();
    s = new ReadingService(t.db, true);
    user = (await new UserAccountRepository(t.db).create({ username: 'fictional-reader', passwordHash: 'fixture-not-a-secret' })).id;
    a = (await new ActorRepository(t.db).create({ slug: 'reader-a', name: '虚构小喵' })).id;
    b = (await new ActorRepository(t.db).create({ slug: 'reader-b', name: '虚构小克' })).id;
    ca = (await new ConversationRepository(t.db).create({ agentId: a, title: '主聊天 A' })).id;
    cb = (await new ConversationRepository(t.db).create({ agentId: b, title: '主聊天 B' })).id;
    for (const agent of [a, b])
        await new RuntimeConfigRepository(t.db).create({ agentId: agent, runtimeType: 'openrouter', model: 'fictional', params: {}, capabilities: { tools: true } });
    book = String((await s.import(user, Buffer.from('第一章\n\n虚构段落一\n\n虚构段落二\n\n第二章\n\n尚未读到的秘密'), 'fixture.txt')).id);
});
it('solo reading has no model work, progress survives typography changes, notes keep stable anchors', async () => {
    const first = await s.page(user, book);
    const p = first.paragraphs[1];
    await s.saveProgress(user, book, { ordinal: 1, settings: { font: 30, line_height: 2 } });
    const note = await s.annotate(user, book, { paragraph_id: p.id, fingerprint: p.fingerprint, start: 0, end: 2, kind: 'comment', content: '虚构私有笔记', operation_key: 'private-note-1' });
    const solo = await s.createRoom(user, { book_id: book, agent_ids: [], operation_key: 'solo-start-1' });
    expect((await t.pool.query('SELECT count(*)::int n FROM reading_work_v1')).rows[0].n).toBe(0);
    expect((await s.page(user, book)).progress.settings).toMatchObject({ font: 30 });
    expect((await s.annotations(user, book))[0].id).toBe(note.id);
    await expect(s.annotate(user, book, { paragraph_id: p.id, fingerprint: 'wrong', kind: 'highlight', operation_key: 'wrong-version' })).rejects.toMatchObject({ code: 'version_conflict' });
    await s.control(user, String(solo.id), 'finish');
    expect((await s.room(user, String(solo.id))).status).toBe('finished');
});
it('binding enforces partner ownership and CAS; active tasks freeze original target on rebind', async () => {
    await expect(s.bind(user, a, { revision: 0, conversation_id: cb })).rejects.toThrow();
    await s.bind(user, a, { revision: 0, conversation_id: ca });
    await expect(s.bind(user, a, { revision: 0, conversation_id: ca })).rejects.toMatchObject({ code: 'version_conflict' });
    await s.grant(user, book, a, true);
    const room = await s.createRoom(user, { book_id: book, agent_ids: [a], operation_key: 'co-read-start-1' });
    const other = (await new ConversationRepository(t.db).create({ agentId: a, title: '后来绑定' })).id;
    await expect(s.bind(user, a, { revision: 1, conversation_id: other })).rejects.toThrow();
    await s.bind(user, a, { revision: 1, conversation_id: other, confirm_active: true });
    expect((await t.pool.query('SELECT parent_conversation_id FROM reading_task_v1 WHERE room_id=$1', [room.id])).rows[0].parent_conversation_id).toBe(ca);
    expect((await s.settings(user)).agents.find(x => x.id === a)?.conversation_id).toBe(other);
});
it('private annotations, spoiler boundary, explicit send and repeated finish remain isolated and idempotent', async () => {
    for (const [agent, conv] of [[a, ca], [b, cb]]) {
        await s.bind(user, agent, { revision: 0, conversation_id: conv });
        await s.grant(user, book, agent, true);
    }
    const room = String((await s.createRoom(user, { book_id: book, agent_ids: [a, b], operation_key: 'multi-start-1' })).id), tasks = (await t.pool.query('SELECT id,agent_id FROM reading_task_v1 WHERE room_id=$1', [room])).rows;
    const p = (await s.book(user, book)).chapters.flatMap(c => c.paragraphs).at(-1)!;
    await s.annotate(user, book, { room_id: room, paragraph_id: p.id, fingerprint: p.fingerprint, kind: 'comment', content: '未来剧情，私有', operation_key: 'private-note-2', visibility: [a] }, a, tasks.find(x => x.agent_id === a).id);
    expect(await s.annotations(user, book, 'human')).toHaveLength(0);
    expect(await s.annotations(user, book, b)).toHaveLength(0);
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE kind='annotation'")).rows[0].n).toBe(0);
    const raw = { task_id: tasks[0].id, content: '明确发送才唤醒', operation_key: 'explicit-send-1' };
    await s.send(user, room, raw);
    await s.send(user, room, raw);
    await expect(s.send(user, room, { ...raw, content: '不同内容' })).rejects.toMatchObject({ code: 'version_conflict' });
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE operation_key LIKE 'event:%'")).rows[0].n).toBe(1);
    await s.control(user, room, 'finish');
    await s.control(user, room, 'finish');
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE kind='finish'")).rows[0].n).toBe(2);
    await expect(s.send(user, room, { ...raw, operation_key: 'after-finish' })).rejects.toThrow();
    expect((await t.pool.query('SELECT count(*)::int n FROM message')).rows[0].n).toBe(0);
});
it('disabled mode rejects writes and non-owner access never returns private books', async () => {
    await expect(new ReadingService(t.db, false).import(user, Buffer.from('x'), 'x.txt')).rejects.toThrow();
    const stranger = 'fictional-non-owner';
    await expect(s.book(stranger, book)).rejects.toThrow();
    expect(await s.library(user)).toHaveLength(1);
    expect(await s.import(user, Buffer.from('第一章\n\n虚构段落一\n\n虚构段落二\n\n第二章\n\n尚未读到的秘密'), 'renamed.txt')).toMatchObject({ id: book, duplicate: true });
    await t.db.execute(sql `INSERT INTO sync_tombstone(id,entity_type,entity_id,deleted_at) VALUES('fictional-tombstone','agent',${a},now())`);
    expect((await s.settings(user)).agents.some(v => v.id === a)).toBe(false);
});

it('reading switches use existing per-agent tool settings and block only disabled partner invitations', async () => {
 const memory=new ManagedMemoryService(t.db);await s.bind(user,a,{revision:0,conversation_id:ca});await s.grant(user,book,a,true);
 await memory.saveSettings(a,{memory:'off',tools:Object.fromEntries(READING_TOOL_NAMES.map(n=>[n,false]))});
 await expect(s.createRoom(user,{book_id:book,agent_ids:[a],operation_key:'disabled-reading-start'})).rejects.toMatchObject({code:'invalid_state'});
 expect((await t.pool.query('SELECT count(*)::int n FROM reading_task_v1')).rows[0].n).toBe(0);
 await expect(s.createRoom(user,{book_id:book,agent_ids:[],operation_key:'still-solo-reading'})).resolves.toHaveProperty('id');
 await expect(s.assertAgentEnabled(b)).resolves.toBeDefined();
 await memory.saveSettings(a,{memory:'off',tools:Object.fromEntries(READING_TOOL_NAMES.map(n=>[n,true]))});
 await expect(s.createRoom(user,{book_id:book,agent_ids:[a],operation_key:'enabled-reading-start'})).resolves.toHaveProperty('id');
});

it('books default to the owned library and broadcast is atomic/idempotent while old targeted sends remain compatible',async()=>{
 for(const [agent,cid] of [[a,ca],[b,cb]])await s.bind(user,agent,{revision:0,conversation_id:cid});
 const room=await s.createRoom(user,{book_id:book,agent_ids:[a],operation_key:'fictional-all-books'});
 const joined=await s.createRoom(user,{book_id:book,room_id:room.id,agent_ids:[b],operation_key:'fictional-invite-b'});
 expect(joined.id).toBe(room.id);
 expect((await s.createRoom(user,{book_id:book,room_id:room.id,agent_ids:[b],operation_key:'fictional-invite-b'})).duplicate).toBe(true);
 expect((await t.pool.query('SELECT count(*)::int n FROM reading_grant_v1')).rows[0].n).toBe(0);
 expect((await t.pool.query('SELECT count(*)::int n FROM reading_task_v1 WHERE room_id=$1',[room.id])).rows[0].n).toBe(2);
 const event=await s.send(user,String(room.id),{content:'虚构通知所有同行',operation_key:'broadcast-1'});
 await s.send(user,String(room.id),{content:'虚构通知所有同行',operation_key:'broadcast-1'});
 expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE event_id=$1",[event.id])).rows[0].n).toBe(2);
 await expect(s.send(user,String(room.id),{content:'不同内容',operation_key:'broadcast-1'})).rejects.toMatchObject({code:'version_conflict'});
 const stranger='fictional-non-owner';
 await expect(s.createRoom(stranger,{book_id:book,room_id:room.id,agent_ids:[],operation_key:'cross-owner'})).rejects.toThrow();
 await expect(s.send(stranger,String(room.id),{content:'不可发送',operation_key:'cross-send'})).rejects.toThrow();
 expect((await s.rooms(user))[0].participants).toEqual(expect.arrayContaining(['虚构小喵','虚构小克']));
 const first=(await s.page(user,book)).paragraphs[0];
 await s.saveProgress(user,book,{ordinal:first.ordinal,settings:{anchor_offset:2,font:24}});
 expect((await s.progress(user,book)).settings).toMatchObject({anchor_offset:2,font:24});
 await expect(s.saveProgress(user,book,{ordinal:0,settings:{anchor_offset:999999}})).rejects.toThrow();
});

it('AI reading notes default to all room participants and private choices remain author-only', async () => {
    for (const [agent, conv] of [[a, ca], [b, cb]]) await s.bind(user, agent, { revision: 0, conversation_id: conv });
    const room = String((await s.createRoom(user, { book_id: book, agent_ids: [a, b], operation_key: 'notes-visibility-room' })).id);
    const task = (await t.pool.query('SELECT id FROM reading_task_v1 WHERE room_id=$1 AND agent_id=$2', [room,a])).rows[0].id;
    const p = (await s.book(user, book)).chapters.flatMap(c => c.paragraphs).at(-1)!;
    const notes=[];
    for (const kind of ['highlight','comment','bookmark']) {
        const note=await s.annotate(user,book,{room_id:room,paragraph_id:p.id,fingerprint:p.fingerprint,kind,content:kind==='comment'?'虚构共享笔记':'',operation_key:'default-ai-'+kind},a,task);
        expect(note.visibility).toEqual(expect.arrayContaining([a,b,'human']));expect(note.visibility).toHaveLength(3);notes.push(note);
    }
    // Sharing never bypasses the existing spoiler boundary.
    expect(await s.annotations(user,book)).toHaveLength(0);
    await s.saveProgress(user,book,{ordinal:p.ordinal});
    expect((await s.annotations(user,book)).map(n=>n.id).sort()).toEqual(notes.map(n=>n.id).sort());
    expect(await s.annotations(user,book,b)).toHaveLength(3);
    const raw={room_id:room,paragraph_id:p.id,fingerprint:p.fingerprint,kind:'comment',content:'虚构私人笔记'};
    const privateNote=await s.annotate(user,book,{...raw,visibility:'private',operation_key:'explicit-ai-private'},a,task);
    const legacyPrivate=await s.annotate(user,book,{...raw,visibility:[a],operation_key:'legacy-ai-private'},a,task);
    const shared=await s.annotate(user,book,{...raw,visibility:'public',operation_key:'explicit-ai-shared'},a,task);
    expect(privateNote.visibility).toEqual([a]);expect(legacyPrivate.visibility).toEqual([a]);expect(shared.visibility).toEqual(expect.arrayContaining([a,b,'human']));
    expect((await s.annotations(user,book)).map(n=>n.id)).not.toContain(privateNote.id);
    expect((await s.annotations(user,book)).map(n=>n.id)).not.toContain(legacyPrivate.id);
    expect((await s.annotations(user,book,a)).map(n=>n.id)).toContain(privateNote.id);
    // Reading or retrying an existing private note never changes its visibility.
    expect((await s.annotate(user,book,{...raw,visibility:[a],operation_key:'legacy-ai-private'},a,task)).id).toBe(legacyPrivate.id);
    await expect(s.annotate(user,book,{...raw,visibility:'public',operation_key:'legacy-ai-private'},a,task)).rejects.toMatchObject({code:'version_conflict'});
    const human=await s.annotate(user,book,{...raw,operation_key:'human-private-default'});
    expect(human.visibility).toEqual(['human']);expect((await s.annotations(user,book,a)).map(n=>n.id)).not.toContain(human.id);
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE kind='annotation'")).rows[0].n).toBe(0);
});
it('reading descriptions distinguish actions and the visibility schema accepts named and legacy scopes', () => {
    expect(READING_TOOLS).toHaveLength(8);
    expect(READING_TOOLS.every(t=>!t.description.includes('共读'))).toBe(true);
    const annotate=READING_TOOLS.find(t=>t.name==='reading_annotate')!;
    const args={paragraph_id:'fictional-paragraph',fingerprint:'fictional-hash',kind:'comment'};
    for(const visibility of [undefined,'private','public',['human','fictional-agent']]) expect(argumentErrors(annotate.parameters,{...args,...(visibility===undefined?{}:{visibility})})).toHaveLength(0);
    for(const visibility of ['unknown',[],{},true]) expect(argumentErrors(annotate.parameters,{...args,visibility}).length).toBeGreaterThan(0);
});
