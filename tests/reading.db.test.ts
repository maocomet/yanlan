import { beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { READING_TOOLS, MAIN_READING_TOOLS, ReadingTools } from '../src/reading/tools.js';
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
it('private annotations, shared visibility, explicit send and repeated finish remain isolated and idempotent', async () => {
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
    // Shared notes are visible regardless of reading progress; private scopes remain protected.
    expect(await s.annotations(user,book)).toHaveLength(3);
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
    const human=await s.annotate(user,book,{...raw,visibility:'private',operation_key:'human-explicit-private'});
    expect(human.visibility).toEqual(['human']);expect((await s.annotations(user,book,a)).map(n=>n.id)).not.toContain(human.id);
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE kind='annotation'")).rows[0].n).toBe(0);
});
it('reading descriptions distinguish actions and the visibility schema accepts named and legacy scopes', () => {
    expect(READING_TOOLS).toHaveLength(8);
    expect(MAIN_READING_TOOLS.some(t=>t.name==='reading_read')).toBe(true);
    expect(READING_TOOLS.find(t=>t.name==='reading_start')?.description).toContain('邀请用户');
    const annotate=READING_TOOLS.find(t=>t.name==='reading_annotate')!;
    const args={paragraph_id:'fictional-paragraph',fingerprint:'fictional-hash',kind:'comment'};
    for(const visibility of [undefined,'private','public',['human','fictional-agent']]) expect(argumentErrors(annotate.parameters,{...args,...(visibility===undefined?{}:{visibility})})).toHaveLength(0);
    for(const visibility of ['unknown',[],{},true]) expect(argumentErrors(annotate.parameters,{...args,visibility}).length).toBeGreaterThan(0);
});

it('reading alone needs no room, binding or background model work and advances a Unicode cursor',async()=>{
    const tools=new ReadingTools(s),ctx={user,agent:a,conversation:ca,operation:'solo-direct-read'};
    const soloBook=String((await s.import(user,Buffer.from('甲🌙乙丙丁戊己庚辛壬'),'fictional-unicode.txt')).id);
    const first=await tools.invoke('reading_read',{book_id:soloBook,limit:3},ctx) as {paragraphs:Array<{id:string;fingerprint:string;text:string;start_offset:number;end_offset:number}>;next_offset:number};
    expect(first.paragraphs[0].text).toBe('甲🌙乙');expect(first.next_offset).toBe(3);
    const second=await tools.invoke('reading_read',{book_id:soloBook,limit:3},ctx) as typeof first;
    expect(second.paragraphs[0].text).toBe('丙丁戊');expect(second.paragraphs[0].start_offset).toBe(3);
    await tools.invoke('reading_read',{book_id:soloBook,after:0,offset:0,limit:1},ctx);
    expect((await s.progress(user,soloBook,a)).settings).toMatchObject({read_ends:{[first.paragraphs[0].id]:6}});
    await tools.invoke('reading_read',{book_id:soloBook,after:0,offset:6},ctx);
    expect(await tools.invoke('reading_read',{book_id:soloBook},ctx)).toMatchObject({paragraphs:[],next_ordinal:null,eof:true});
    const p=first.paragraphs[0];
    const shared=await tools.invoke('reading_annotate',{book_id:soloBook,paragraph_id:p.id,fingerprint:p.fingerprint,start:0,end:3,kind:'comment',content:'虚构自主阅读笔记'},ctx) as {id:string;visibility:string[]};
    expect(shared.visibility).toEqual(expect.arrayContaining(['human',a,b]));
    const privateNote=await tools.invoke('reading_annotate',{book_id:soloBook,paragraph_id:p.id,fingerprint:p.fingerprint,start:0,end:3,kind:'comment',content:'虚构私人笔记',visibility:'private'},{...ctx,operation:'solo-private'}) as {id:string};
    expect((await s.annotations(user,soloBook,b)).map(n=>n.id)).toContain(shared.id);
    expect((await s.annotations(user,soloBook,b)).map(n=>n.id)).not.toContain(privateNote.id);
    expect((await t.pool.query('SELECT count(*)::int n FROM reading_room_v1')).rows[0].n).toBe(0);
    expect((await t.pool.query('SELECT count(*)::int n FROM reading_work_v1')).rows[0].n).toBe(0);
    await expect(tools.invoke('reading_read',{book_id:'foreign-book'},ctx)).rejects.toMatchObject({code:'not_found'});
    await expect(tools.invoke('reading_read',{},ctx)).rejects.toMatchObject({code:'validation_error'});
});
it('only an explicit co-reading start creates one durable invitation in the bound chat',async()=>{
    await s.bind(user,a,{conversation_id:ca,revision:0});const tools=new ReadingTools(s),ctx={user,agent:a,conversation:ca,operation:'model-reading-invite'};
    const room=await tools.invoke('reading_start',{book_id:book},ctx) as {id:string;invitation_message_id:string};
    expect(room.invitation_message_id).toBeTruthy();
    expect(await tools.invoke('reading_start',{book_id:book},ctx)).toMatchObject({id:room.id,invitation_message_id:room.invitation_message_id,duplicate:true});
    expect(await tools.invoke('reading_start',{book_id:book},{...ctx,operation:'second-distinct-invitation'})).toMatchObject({id:room.id,invitation_message_id:room.invitation_message_id});
    expect((await t.pool.query('SELECT count(*)::int n FROM reading_task_v1')).rows[0].n).toBe(1);
    const rows=(await t.pool.query("SELECT conversation_id,source_event FROM message WHERE source_event->>'kind'='reading_invitation'")).rows;
    expect(rows).toHaveLength(1);expect(rows[0].conversation_id).toBe(ca);expect(rows[0].source_event).toMatchObject({book_id:book,room_id:room.id});
    await expect(tools.invoke('reading_start',{book_id:book},{...ctx,conversation:cb,operation:'wrong-bound-invite'})).rejects.toMatchObject({code:'invalid_state'});
});
it('an AI finishing its reading never ends the other participant and repeated finish is idempotent',async()=>{
    await s.bind(user,a,{conversation_id:ca,revision:0});await s.bind(user,b,{conversation_id:cb,revision:0});
    const room=String((await s.createRoom(user,{book_id:book,agent_ids:[a,b],operation_key:'partial-finish-room'})).id);
    const tasks=(await t.pool.query('SELECT id,agent_id FROM reading_task_v1 WHERE room_id=$1',[room])).rows;
    const task=tasks.find(t=>t.agent_id===a).id;
    await s.finishParticipant(user,task);await s.finishParticipant(user,task);
    expect((await s.room(user,room)).status).toBe('active');
    expect((await s.task(user,tasks.find(t=>t.agent_id===b).id)).status).toBe('queued');
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE task_id=$1 AND kind='finish'",[task])).rows[0].n).toBe(1);
});

it('replying to an older visible note does not depend on the first fifty notes',async()=>{
    const p=(await s.page(user,book)).paragraphs[0];
    const base={paragraph_id:p.id,fingerprint:p.fingerprint,kind:'comment',content:'虚构批注'};
    const first=await s.annotate(user,book,{...base,operation_key:'old-note-first'});
    for(let i=0;i<51;i++)await s.annotate(user,book,{...base,operation_key:'other-note-'+i});
    const newest=await s.annotate(user,book,{...base,operation_key:'newest-note-last'});
    expect((await s.annotations(user,book)).some(n=>n.id===newest.id)).toBe(false);
    expect(await s.annotate(user,book,{...base,reply_to:newest.id,operation_key:'reply-outside-page'})).toMatchObject({reply_to:newest.id});
    await expect(s.annotate(user,book,{...base,reply_to:first.id,operation_key:'foreign-note-reply'},a)).rejects.toMatchObject({code:'not_found'});
});

it('shared replies and notes are visible ahead of the user progress, private content stays hidden',async()=>{
    await s.bind(user,a,{conversation_id:ca,revision:0});const room=String((await s.createRoom(user,{book_id:book,agent_ids:[a],operation_key:'no-spoiler-filter'})).id);
    await s.db.transaction(async db=>{await s.event(db,room,a,'assistant_message','虚构超前回复',{},'ahead-public',null,['human'],9999);await s.event(db,room,a,'assistant_message','虚构私密回复',{},'ahead-private',null,[a],9999);});
    const events=await s.events(user,room);expect(events.some(e=>e.content==='虚构超前回复')).toBe(true);expect(events.some(e=>e.content==='虚构私密回复')).toBe(false);
});

it('shared human notes include selected text and queue later highlights without losing them to the old minute throttle',async()=>{
 await s.bind(user,a,{revision:0,conversation_id:ca});
 const room=String((await s.createRoom(user,{book_id:book,agent_ids:[a],operation_key:'notes-wake-room'})).id);
 const p=(await s.book(user,book)).chapters.flatMap(c=>c.paragraphs)[1]!;
 const first=await s.annotate(user,book,{room_id:room,paragraph_id:p.id,fingerprint:p.fingerprint,start:0,end:2,kind:'highlight',operation_key:'shared-highlight'});
 expect(first.visibility).toEqual(['human',a]);
 await t.pool.query("UPDATE reading_work_v1 SET status='completed',finished_at=now() WHERE kind='annotation'");
 const second=await s.annotate(user,book,{room_id:room,paragraph_id:p.id,fingerprint:p.fingerprint,start:2,end:4,kind:'comment',content:'虚构想法',operation_key:'shared-comment'});
 expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE kind='annotation' AND status='queued'")).rows[0].n).toBe(1);
 const event=(await t.pool.query("SELECT data FROM reading_event_v1 WHERE data->>'annotation_id'=$1",[second.id])).rows[0].data;
 expect(event).toMatchObject({quote:Array.from(p.text).slice(2,4).join(''),kind:'comment',start:2,end:4});
 const result=await new ReadingTools(s).invoke('reading_get_annotations',{book_id:book},{user,agent:a,conversation:ca,operation:'lookup-note'});
 expect(result?.notes).toEqual(expect.arrayContaining([expect.objectContaining({id:first.id,quote:Array.from(p.text).slice(0,2).join('')})]));
 await s.annotate(user,book,{room_id:room,paragraph_id:p.id,fingerprint:p.fingerprint,kind:'comment',content:'私密',visibility:'private',operation_key:'private-in-room'});
 expect((await s.annotations(user,book,a)).map(n=>n.content)).not.toContain('私密');
});
it('reading fills Unicode character pages across more than thirty short paragraphs and respects result metadata budget',async()=>{
 const id=String((await s.import(user,Buffer.from(Array.from({length:120},()=> '猫🌙'.repeat(30)).join('\n\n')),'short-paragraphs.txt')).id);
 const tools=new ReadingTools(s),ctx={user,agent:a,conversation:ca,operation:'read-short-paragraphs'};
 const result=await tools.invoke('reading_read',{book_id:id,limit:6000},ctx);
 expect(result?.paragraphs?.length).toBeGreaterThan(30);
 expect(result?.paragraphs?.reduce((n,p)=>n+Array.from(p.text).length,0)).toBe(6000);
 const limited=await tools.invoke('reading_read',{book_id:id,after:0,limit:6000},{...ctx,resultTokenBudget:1000});
 expect(limited?.budget_limited).toBe(true);expect(limited?.next_ordinal).not.toBeNull();
});
