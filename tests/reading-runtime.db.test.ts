import {ManagedMemoryService} from '../src/managed-memory/service.js';
import {READING_TOOLS} from '../src/reading/tools.js';
import {toolVersion,toolboxPlan} from '../src/toolbox/core.js';
import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { buildApp, getReadingRunner } from '../src/server/app.js';
import { loadConfig } from '../src/config/load.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { ExternalRuntimeChatRuntime } from '../src/runtime/external-adapter-runtime.js';
import { CcSessionCoordinator } from '../src/cc-worker/session-coordinator.js';
import { TransactionManager } from '../src/db/db.js';
import { BridgeGenerationRegistry } from '../src/mcp-bridge/generation-registry.js';
import { PrivateToolRuntimeService } from '../src/mcp-bridge/service.js';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { UserAccountRepository, DeviceSessionRepository, GenerationRepository, CcSessionBindingRepository, ExternalRuntimeConfigRepository } from '../src/repository/index.js';
import { ReadingService, READING_TOOL_NAMES } from '../src/reading/service.js';
import { history } from '../src/rotation/service.js';
import type { RuntimeSnapshot } from '../src/chat/types.js';
import { currentEpoch } from '../src/rotation/epoch.js';
let t: TestDb, app: ReturnType<typeof buildApp>, dir: string, cookie: string, user: string, agent: string, conversation: string, book: string;
interface Wire {
    messages: Array<{
        role: string;
        content: unknown;
        is_trigger?: boolean;
    }>;
    tools?: Array<{
        name?: string;
    }>;
    params: {
        cc_session: {
            mode: string;
            requestedSessionId?: string;
        };
    };
    conversation_id: string;
    generation_id: string;
}
let wires: Wire[], bridge: BridgeGenerationRegistry, coordinator: CcSessionCoordinator, failNext = false;
let quietNext = false, legacyNoteDefault = false,sharedReading=false, readingUseMemory=false,voiceReply=false;
let readingRecovery: 'describe'|'execute'|'corrected'|'limit'|'direct-corrected'|'direct-unresolved'|undefined;
let hold: Promise<void> | undefined, releaseHold = () => { };
beforeAll(async () => { t = await createTestDb(resolveTestDatabaseUrl()!); dir = await mkdtemp('/tmp/yanlan-reading-runtime-'); });
afterAll(async () => { await t.pool.end(); await rm(dir, { recursive: true, force: true }); });
beforeEach(async () => {
    await t.truncateAll();
    wires = [];
    failNext = false;
    quietNext = false;
    legacyNoteDefault = false;
    readingRecovery=undefined;sharedReading=false;readingUseMemory=false;voiceReply=false;
    hold = undefined;
    releaseHold = () => { };
    user = (await new UserAccountRepository(t.db).create({ username: 'fictional-reader-runtime', passwordHash: 'fixture' })).id;
    cookie = 'yanlan_session=' + (await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user, {})).token;
    bridge = new BridgeGenerationRegistry();
    coordinator = new CcSessionCoordinator(new TransactionManager(t.db));
    const privateTools = new PrivateToolRuntimeService({ registry: bridge });
    const registry = new RuntimeRegistry().register('openai-compatible', snap => new OpenRouterRuntime({ params: (snap as RuntimeSnapshot).params, baseUrl: 'https://fixture.example/v1', apiKey: 'fictional', runtimeIdentity: 'openai-compatible', fetchImpl: async (_url, init) => {
            const wire = JSON.parse(String(init?.body));
            wires.push(wire);
            if (hold) {
                const waiting = hold;
                hold = undefined;
                await waiting;
            }
            if (failNext) {
                failNext = false;
                return new Response('fixture error', { status: 400 });
            }
            const last = wire.messages.findLastIndex((m: Wire['messages'][number]) => m.role === 'user'), prompt = String(wire.messages[last]?.content), results = wire.messages.slice(last + 1).filter((m: Wire['messages'][number]) => m.role === 'tool');
            const response = (delta: unknown, finish: string) => new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finish }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
            if (quietNext) {
                quietNext = false;
                return response({}, 'stop');
            }
            if (prompt.includes('子任务检查点：'))
                return response({ content: 'CHECKPOINT_ONLY：保留虚构阅读位置和未完成讨论。' }, 'stop');
            if (prompt.includes('本轮已经冻结'))
                return response({ content: 'SUMMARY_ONLY：一起读了虚构第一段，之后从第二段继续。' }, 'stop');
            if((prompt.includes('自己读书测试')||prompt.includes('邀请共读测试'))&&results.length===0){
                const name=prompt.includes('自己读书测试')?'reading_read':'reading_start';
                if(prompt.includes('旧声明'))await t.pool.query(`UPDATE generation SET runtime_snapshot=jsonb_set(runtime_snapshot,'{tools}',(SELECT jsonb_agg(CASE WHEN d->>'name'='reading_start' THEN jsonb_set(d,'{description}',to_jsonb('开始读一本书，创建独立阅读任务。'::text)) ELSE d END) FROM jsonb_array_elements(runtime_snapshot->'tools') d)) WHERE id=(SELECT id FROM generation WHERE conversation_id=$1 AND status IN ('pending','running','streaming') ORDER BY created_at DESC LIMIT 1)`,[conversation]);
                return response({tool_calls:[{index:0,id:'fictional-direct-reading',type:'function',function:{name,arguments:JSON.stringify({book_id:book,...(prompt.includes('少量')?{limit:3}:{})})}}]},'tool_calls');
            }
            if (prompt.includes('本次工作') && readingRecovery) {
                if(readingRecovery==='direct-corrected'||readingRecovery==='direct-unresolved'){
                    const steps=readingRecovery==='direct-corrected'?[{after:-1},{after:0,limit:100}]:[{after:-1}];
                    const args=steps[results.length];return args?response({tool_calls:[{index:0,id:'fictional-direct-correction-'+results.length,type:'function',function:{name:'reading_read',arguments:JSON.stringify(args)}}]},'tool_calls'):response({content:'虚构直接阅读结束'},'stop');
                }
                if(readingRecovery==='limit')return response({tool_calls:[{index:0,id:'fictional-limit-'+results.length,type:'function',function:{name:'reading_read',arguments:JSON.stringify({after:0,limit:10})}}]},'tool_calls');
                // In-flight old generations may still have frozen reading tools in their toolbox.
                if(results.length===0){const old=(await t.pool.query("SELECT generation_id FROM reading_work_v1 WHERE status='running' ORDER BY created_at DESC LIMIT 1")).rows[0].generation_id;const snapshot=(await new GenerationRepository(t.db).findById(old))!.runtimeSnapshot as RuntimeSnapshot;await t.pool.query("UPDATE generation SET runtime_snapshot=jsonb_set(runtime_snapshot,'{tools}',$1::jsonb) WHERE id=$2",[JSON.stringify(toolboxPlan(snapshot.tools??[],{reading_read:true})),old]);}
                const version=toolVersion(READING_TOOLS.find(d=>d.name==='reading_read')!);
                const recovered=readingRecovery==='describe';
                const steps=readingRecovery==='corrected'?[{name:'toolbox_tool',args:{action:'execute',tool_id:'reading_read',version,arguments:{after:-1}}},{name:'toolbox_tool',args:{action:'execute',tool_id:'reading_read',version,arguments:{after:0,limit:100}}},{name:'reading_send_message',args:{content:'虚构纠正参数后的共读回复'}}]:recovered?[
                    {name:'toolbox_tool',args:{action:'describe',tool_id:'reading_read',version:'wrong-format'}},
                    {name:'toolbox_tool',args:{action:'describe',tool_id:'reading_read',version}},
                    {name:'toolbox_tool',args:{action:'execute',tool_id:'reading_read',version,arguments:{after:0,limit:6000}}},
                    {name:'reading_send_message',args:{content:'虚构纠正参数后的共读回复'}}
                ]:[{name:'toolbox_tool',args:{action:'describe',tool_id:'reading_read',version}},{name:'toolbox_tool',args:{action:'execute',tool_id:'reading_read',version,arguments:{after:-1}}}];
                const step=steps[results.length];
                return step?response({tool_calls:[{index:0,id:'fictional-recovery-'+results.length,type:'function',function:{name:step.name,arguments:JSON.stringify(step.args)}}]},'tool_calls'):response({content:'虚构本轮结束'},'stop');
            }
            if (prompt.includes('本次工作') && readingUseMemory) {
                const step=results.length===0?{name:'memory_search',args:{query:'虚构阅读'}}:results.length===1?{name:'reading_send_message',args:{content:'虚构记忆查询后的共读消息'}}:undefined;
                return step?response({tool_calls:[{index:0,id:'fictional-reading-memory-'+results.length,type:'function',function:{name:step.name,arguments:JSON.stringify(step.args)}}]},'tool_calls'):response({content:'虚构记忆工具闭环完成'},'stop');
            }
            if (prompt.includes('本次工作')) {
                let name = '', args: Record<string, unknown> = {};
                if (results.length === 0) {
                    name = 'reading_read';
                    args = { after: 0, limit: 6000 };
                }
                if (results.length === 1) {
                    if (legacyNoteDefault) {
                        // Simulate an in-flight Generation frozen before the visibility-default upgrade.
                        await t.pool.query(`UPDATE generation SET runtime_snapshot=jsonb_set(runtime_snapshot,'{tools}',(SELECT jsonb_agg(CASE WHEN d->>'name'='reading_annotate' THEN jsonb_set(d,'{parameters,properties,visibility}','{"type":"array","maxItems":7,"items":{"type":"string"}}'::jsonb) ELSE d END) FROM jsonb_array_elements(runtime_snapshot->'tools') d)) WHERE id=(SELECT generation_id FROM reading_work_v1 WHERE status='running' ORDER BY created_at DESC LIMIT 1)`);
                    }
                    const p = JSON.parse(results[0].content).paragraphs[0];
                    name = 'reading_annotate';
                    args = { paragraph_id: p.id, fingerprint: p.fingerprint, kind: 'comment', content: '虚构共读批注' };
                }
                if (results.length === 2) {
                    name = 'reading_send_message';
                    args = { content: '这一段让我想到窗边的灯。' };
                }
                if (name)
                    return response({ tool_calls: [{ index: 0, id: 'fictional-call-' + results.length, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
                return response({ content: '本轮阅读回应已通过工具保存。' }, 'stop');
            }
            return response({ content: voiceReply?'前[voice]虚构语音[/voice]后':'正常主聊天回复。',...(voiceReply?{reasoning_content:'[voice]虚构思考不能合成[/voice]'}:{}) }, 'stop');
        } })).register('external', () => new ExternalRuntimeChatRuntime({ baseUrl: 'http://fixture.invalid', serviceToken: 'fictional', onControl: async (e) => {
            if (e.type === 'session.captured')
                await coordinator.capture(e.generationId, e.sessionId);
            else if (e.type === 'terminal')
                await coordinator.finish(e.generationId, e.status);
        }, fetchImpl: async (url, init) => {
            if (String(url).endsWith('/tool-results'))
                return Response.json({ ok: true });
            const wire = JSON.parse(String(init?.body));
            wires.push(wire);
            const plan = wire.params.cc_session, session = plan.mode === 'resume' ? plan.requestedSessionId : 'fictional-native-' + wires.length;
            const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
            const reading = wire.messages.some((m: Wire['messages'][number]) => m.is_trigger && String(m.content).includes('本次工作'));
            if (reading && wire.tools?.some((d: {
                name?: string;
            }) => d.name === 'reading_read')) {
                const r = await privateTools.call({ generationId: wire.generation_id, agentId: agent, externalToolCallId: 'fictional-reading-bridge', toolName: 'reading_read', arguments: { after: 0 } });
                expect(r.status).toBe('completed');
            }
            if(wire.messages.some((m:Wire['messages'][number])=>m.is_trigger&&String(m.content).includes('自己读书测试'))){
                const r=await privateTools.call({generationId:wire.generation_id,agentId:agent,externalToolCallId:'fictional-solo-reading-bridge',toolName:'reading_read',arguments:{book_id:book}});
                expect(r.status).toBe('completed');
            }
            const text = reading ? 'SUMMARY_ONLY：虚构共读子会话回应。' : voiceReply?'前[voice]虚构语音[/voice]后':'正常 Claude 主聊天。';
            return new Response(frame('started', { cc_session_id: session }) + frame('message.started', { external_message_id: 'answer', seq_in_generation: 1 }) + frame('text.delta', { external_message_id: 'answer', delta: text }) + frame('message.completed', { external_message_id: 'answer', role: 'assistant', content: text, seq: 1 }) + frame('done', { external_message_ids: ['answer'], usage: {} }), { headers: { 'content-type': 'text/event-stream' } });
        } }));
    app = buildApp({ db: t.db, logger: false, bridgeRegistry: bridge, secretStore: new InMemorySecretStore(randomBytes(32).toString('base64')), runtimeRegistry: registry, config: loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', YANLAN_READING_ENABLED: 'true', YANLAN_ATTACHMENT_DIR: dir, AVATAR_DATA_DIR: dir + '/avatars' }) });
    agent = (await call('POST', '/agents', { name: '虚构共读伙伴', slug: 'fictional-reading-runtime' })).agent.id;
    const provider = (await call('POST', '/provider-connections', { provider: 'openai-compatible', name: 'fixture', base_url: 'https://fixture.example/v1', api_key: 'fictional' })).provider_connection;
    await call('POST', `/provider-connections/${provider.id}/models/manual`, { model: 'fictional-model', supports_tools: true });
    await call('PUT', `/agents/${agent}/runtime`, { runtime_type: 'openai-compatible', provider_connection_id: provider.id, model: 'fictional-model', params: {}, capabilities: { tools: true, context_window_mode: 'manual', context_window_tokens: 65536 } });
    await call('POST', `/agents/${agent}/configuration/complete`, {});
    conversation = (await call('POST', '/conversations', { agent_id: agent })).conversation.id;
    const s = new ReadingService(t.db, true);
    book = String((await s.import(user, Buffer.from('BOOK_PRIVATE：虚构书籍原文。\n\n虚构的后续段落。'), 'fixture.txt')).id);
    await s.bind(user, agent, { revision: 0, conversation_id: conversation });
    await s.grant(user, book, agent, true);
});
afterEach(async () => { releaseHold(); await app.close(); });
async function call(method: 'GET' | 'POST' | 'PUT', path: string, payload?: unknown) { const r = await app.inject({ method, url: '/api/v1' + path, headers: { cookie }, payload: payload as never }); expect(r.statusCode, r.body).toBeLessThan(400); return r.json(); }
async function generate(text: string) { const msg = (await call('POST', `/conversations/${conversation}/messages`, { content: text })).message; const gid = (await call('POST', `/conversations/${conversation}/generations`, { message_ids: [msg.id] })).generation.generation_id; await expect.poll(async () => (await new GenerationRepository(t.db).findById(gid))?.status, { timeout: 15000 }).toBe('completed'); return gid; }
async function start() { const room=String((await call('POST', '/reading/rooms', { book_id: book, agent_ids: [agent], operation_key: 'runtime-start-1' })).id);if(!sharedReading)await t.pool.query("UPDATE reading_task_v1 SET binding_snapshot=binding_snapshot||'{\"execution_mode\":\"isolated-v1\"}'::jsonb WHERE room_id=$1",[room]);return room; }
it('API actual tool loop stays in child, finishes exactly once and parent receives summary without book/tool replay', async () => {
    await generate('主聊天之前的虚构问候');
    const epochBefore = await currentEpoch(t.db, conversation);
    const room = await start(), runner = getReadingRunner(app)!;
    await runner.tick();
    const task = (await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1', [room])).rows[0];
    expect(task.status,JSON.stringify((await t.pool.query('SELECT tool_name,status,error_detail FROM tool_call WHERE generation_id IN (SELECT generation_id FROM reading_work_v1 WHERE task_id=$1) ORDER BY call_seq',[task.id])).rows)).toBe('active');
    expect(task.child_conversation_id).not.toBe(conversation);
    expect((await t.pool.query('SELECT visibility FROM reading_annotation_v1 WHERE room_id=$1',[room])).rows[0].visibility).toEqual(expect.arrayContaining(['human',agent]));
    expect((await t.pool.query('SELECT tool_name,t.status FROM tool_call t JOIN generation g ON g.id=t.generation_id WHERE g.conversation_id=$1', [task.child_conversation_id])).rows).toHaveLength(3);
    expect((await t.pool.query('SELECT count(*)::int n FROM message WHERE conversation_id=$1', [conversation])).rows[0].n).toBe(2);
    await call('POST', `/reading/rooms/${room}/control`, { action: 'finish' });
    await runner.tick();
    await runner.tick();
    expect((await t.pool.query('SELECT status FROM reading_task_v1 WHERE room_id=$1', [room])).rows[0].status).toBe('delivered');
    await call('PUT', `/reading/books/${book}/progress`, { ordinal: 1 });
    await runner.tick();
    expect((await t.pool.query('SELECT status FROM reading_room_v1 WHERE id=$1', [room])).rows[0].status).toBe('finished');
    const summaries = (await t.pool.query("SELECT * FROM message WHERE conversation_id=$1 AND source_event->>'kind'='reading_summary'", [conversation])).rows;
    expect(summaries).toHaveLength(1);
    await generate('继续正常主聊天');
    const request = wires.at(-1)!;
    expect(JSON.stringify(request.messages)).toContain('SUMMARY_ONLY');
    expect(JSON.stringify(request.messages)).not.toContain('BOOK_PRIVATE');
    expect(JSON.stringify(request.messages)).not.toContain('reading_annotate');
    expect(await currentEpoch(t.db, conversation)).toEqual(epochBefore);
    expect((await history(t.db).build(task.child_conversation_id)).some(r => r.messages.some(m => m.historyAfter?.length))).toBe(true);
});
it('Claude Fork uses independent captured identity, child resumes, parent resumes its original identity and gets summary once', async () => {
    const config = await new ExternalRuntimeConfigRepository(t.db).create({ name: 'fictional-cc-worker', baseUrl: 'http://fixture.invalid', authTokenRef: 'fictional' });
    await call('PUT', `/agents/${agent}/runtime`, { runtime_type: 'external', external_runtime_config_id: config.id, model: 'claude-opus-5-5', params: { adapter: 'claude-code' }, capabilities: { tools: true, context_window_mode: 'manual', context_window_tokens: 200000 } });
    await generate('原 Claude 主聊天');
    const before = await new CcSessionBindingRepository(t.db).findByConversation(conversation);
    const room = await start(), runner = getReadingRunner(app)!;
    await runner.tick();
    const task = (await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1', [room])).rows[0], child = await new CcSessionBindingRepository(t.db).findByConversation(task.child_conversation_id);
    expect(task.status, JSON.stringify({ status: task.status, error: task.error_code, events: (await t.pool.query("SELECT e.event_type,e.payload->'error' AS error FROM generation_event e JOIN generation g ON g.id=e.generation_id WHERE g.conversation_id=$1 AND e.event_type='generation.error'", [task.child_conversation_id])).rows, generations: (await t.pool.query('SELECT status,error_code FROM generation WHERE conversation_id=$1', [task.child_conversation_id])).rows, tools: (await t.pool.query('SELECT t.tool_name,t.status,t.error_detail FROM tool_call t JOIN generation g ON g.id=t.generation_id WHERE g.conversation_id=$1', [task.child_conversation_id])).rows })).toBe('active');
    expect(child?.ccSessionId).not.toBe(before?.ccSessionId);
    expect((await new CcSessionBindingRepository(t.db).findByConversation(conversation))?.ccSessionId).toBe(before?.ccSessionId);
    const fork = wires.find(w => w.params?.cc_session?.mode === 'fork')!;
    expect(fork.params.cc_session.requestedSessionId).toBe(before?.ccSessionId);
    expect(fork.conversation_id).toBe(task.child_conversation_id);
    await call('POST', `/reading/rooms/${room}/send`, { content: '在子会话继续', task_id: task.id, operation_key: 'runtime-send-2' });
    await runner.tick();
    expect(wires.at(-1)!.params.cc_session.mode).toBe('resume');
    await call('POST', `/reading/rooms/${room}/control`, { action: 'finish' });
    await runner.tick();
    await call('PUT', `/reading/books/${book}/progress`, { ordinal: 1 });
    await runner.tick();
    await generate('回到原主聊天');
    expect(wires.at(-1)!.params.cc_session.requestedSessionId).toBe(before?.ccSessionId);
    expect(wires.at(-1)!.messages.some((m: Wire['messages'][number]) => m.role === 'assistant' && m.is_trigger && m.content.includes('SUMMARY_ONLY'))).toBe(true);
    await generate('再正常聊一句');
    expect(wires.at(-1)!.messages.some((m: Wire['messages'][number]) => m.role === 'assistant' && m.is_trigger && m.content.includes('SUMMARY_ONLY'))).toBe(false);
});
it('failure retains child evidence, does not deliver or rotate parent, and restart does not repeat uncertain model calls', async () => {
    const room = await start(), runner = getReadingRunner(app)!;
    failNext = true;
    await runner.tick();
    const task = (await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1', [room])).rows[0];
    expect(task.status).toBe('error');
    const count = wires.length;
    await runner.tick();
    expect(wires).toHaveLength(count);
    expect(task.delivered_message_id).toBeNull();
    expect(await currentEpoch(t.db, conversation)).toBeUndefined();
    await t.db.execute(sql `UPDATE reading_work_v1 SET status='running',lease_until=now()-interval '1 second' WHERE task_id=${task.id}`);
    await runner.recover();
    expect((await t.pool.query('SELECT status FROM reading_work_v1 WHERE task_id=$1', [task.id])).rows[0].status).toBe('failed');
    expect(wires).toHaveLength(count);
});
it('foreground chat takes precedence before reading dispatch, and closing panels never alter backend work', async () => {
    hold = new Promise(resolve => { releaseHold = resolve; });
    const msg = (await call('POST', `/conversations/${conversation}/messages`, { content: '阻塞的虚构前台请求' })).message;
    const gid = (await call('POST', `/conversations/${conversation}/generations`, { message_ids: [msg.id] })).generation.generation_id;
    await expect.poll(() => wires.length).toBe(1);
    const room = await start();
    await getReadingRunner(app)!.tick();
    expect((await t.pool.query('SELECT model_calls FROM reading_task_v1 WHERE room_id=$1', [room])).rows[0].model_calls).toBe(0);
    expect((await t.pool.query('SELECT w.status FROM reading_work_v1 w JOIN reading_task_v1 t ON t.id=w.task_id WHERE t.room_id=$1', [room])).rows[0].status).toBe('queued');
    releaseHold();
    await expect.poll(async () => (await new GenerationRepository(t.db).findById(gid))?.status).toBe('completed');
    await getReadingRunner(app)!.tick();
    expect((await t.pool.query('SELECT status FROM reading_task_v1 WHERE room_id=$1', [room])).rows[0].status).toBe('active');
    expect((await t.pool.query('SELECT count(*)::int n FROM rotation_task_v1')).rows[0].n).toBe(0);
});
it('restart reconciles a completed child without another model request or duplicate event', async () => {
    const room = await start(), runner = getReadingRunner(app)!;
    await runner.tick();
    const count = wires.length;
    const task = (await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1', [room])).rows[0];
    const before = (await t.pool.query('SELECT count(*)::int n FROM reading_event_v1 WHERE room_id=$1', [room])).rows[0].n;
    await t.pool.query("UPDATE reading_work_v1 SET status='running',lease_until=now()-interval '1 second' WHERE task_id=$1", [task.id]);
    await runner.recover();
    expect(wires).toHaveLength(count);
    expect((await t.pool.query('SELECT count(*)::int n FROM reading_event_v1 WHERE room_id=$1', [room])).rows[0].n).toBe(before);
    expect((await t.pool.query('SELECT status FROM reading_work_v1 WHERE task_id=$1', [task.id])).rows[0].status).toBe('completed');
    await t.pool.query("UPDATE tool_call SET status='failed' WHERE generation_id IN (SELECT generation_id FROM reading_work_v1 WHERE task_id=$1)", [task.id]);
    await t.pool.query("UPDATE reading_work_v1 SET status='running',lease_until=now()-interval '1 second' WHERE task_id=$1", [task.id]);
    await runner.recover();
    await runner.tick();
    expect(wires).toHaveLength(count);
    expect((await t.pool.query('SELECT status FROM reading_work_v1 WHERE task_id=$1', [task.id])).rows[0].status).toBe('failed');
});
it('a second partner receives only its own summary, and shared AI annotations never enqueue another AI', async () => {
    const second = (await call('POST', '/agents', { name: '另一位虚构伙伴', slug: 'fictional-reading-second' })).agent.id;
    const config = (await call('GET', `/agents/${agent}`)).runtime_config;
    await call('PUT', `/agents/${second}/runtime`, { runtime_type: config.runtime_type, provider_connection_id: config.provider_connection_id, model: config.model, params: config.params, capabilities: config.capabilities });
    await call('POST', `/agents/${second}/configuration/complete`, {});
    const target = (await call('POST', '/conversations', { agent_id: second })).conversation.id, s = new ReadingService(t.db, true);
    await s.bind(user, second, { conversation_id: target, revision: 0 });
    await s.grant(user, book, second, true);
    const room = String((await call('POST', '/reading/rooms', { book_id: book, agent_ids: [agent, second], operation_key: 'two-partner-reading' })).id), runner = getReadingRunner(app)!;
    await t.pool.query("UPDATE reading_task_v1 SET binding_snapshot=binding_snapshot||'{\"execution_mode\":\"isolated-v1\"}'::jsonb WHERE room_id=$1",[room]);
    await runner.tick();
    await runner.tick();
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE kind='annotation'")).rows[0].n).toBe(0);
    await call('PUT', `/reading/books/${book}/progress`, { ordinal: 1 });
    await call('POST', `/reading/rooms/${room}/control`, { action: 'finish' });
    await runner.tick();
    await runner.tick();
    await runner.tick();
    const tasks = (await t.pool.query('SELECT t.agent_id,m.agent_id AS author,m.conversation_id FROM reading_task_v1 t JOIN message m ON m.id=t.delivered_message_id WHERE t.room_id=$1 ORDER BY t.agent_id', [room])).rows;
    expect(tasks).toHaveLength(2);
    for (const row of tasks) {
        expect(row.author).toBe(row.agent_id);
        expect(row.conversation_id).toBe(row.agent_id === agent ? conversation : target);
    }
});
it('a child checkpoint rebuilds only its own native Session and never loops on stale pre-checkpoint usage', async () => {
    const config = await new ExternalRuntimeConfigRepository(t.db).create({ name: 'fictional-checkpoint-worker', baseUrl: 'http://fixture.invalid', authTokenRef: 'fictional' });
    await call('PUT', `/agents/${agent}/runtime`, { runtime_type: 'external', external_runtime_config_id: config.id, model: 'claude-opus-5-5', params: { adapter: 'claude-code' }, capabilities: { tools: true, context_window_mode: 'manual', context_window_tokens: 200000 } });
    await generate('虚构的检查点父会话');
    const parent = await new CcSessionBindingRepository(t.db).findByConversation(conversation), room = await start(), runner = getReadingRunner(app)!;
    await runner.tick();
    const task = (await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1', [room])).rows[0], before = await new CcSessionBindingRepository(t.db).findByConversation(task.child_conversation_id);
    await t.pool.query(`UPDATE generation SET runtime_snapshot=jsonb_set(runtime_snapshot,'{native_context_usage}','{"source":"claude-message-usage","input_tokens":140000,"output_tokens":100}') WHERE conversation_id=$1`, [task.child_conversation_id]);
    await call('POST', `/reading/rooms/${room}/send`, { task_id: task.id, content: '继续虚构阅读', operation_key: 'checkpoint-next-work' });
    await runner.tick();
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE task_id=$1 AND kind='checkpoint'", [task.id])).rows[0].n).toBe(1);
    await runner.tick();
    await t.pool.query("UPDATE reading_work_v1 SET available_at=now() WHERE task_id=$1 AND status='queued'", [task.id]);
    await runner.tick();
    expect(wires.at(-1)!.params.cc_session.mode).toBe('new');
    const after = await new CcSessionBindingRepository(t.db).findByConversation(task.child_conversation_id);
    expect(after?.ccSessionId).not.toBe(before?.ccSessionId);
    expect((await new CcSessionBindingRepository(t.db).findByConversation(conversation))?.ccSessionId).toBe(parent?.ccSessionId);
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_work_v1 WHERE task_id=$1 AND kind='checkpoint'", [task.id])).rows[0].n).toBe(1);
    expect((await t.pool.query('SELECT count(*)::int n FROM generation WHERE conversation_id=$1', [task.child_conversation_id])).rows[0].n).toBe(3);
});
it('reliable silent stop is valid only for a background reading task, normal chat still rejects empty replies', async () => {
    quietNext = true;
    const room = await start(), runner = getReadingRunner(app)!;
    await runner.tick();
    expect((await t.pool.query('SELECT status FROM reading_task_v1 WHERE room_id=$1', [room])).rows[0].status).toBe('active');
    expect((await t.pool.query("SELECT count(*)::int n FROM reading_event_v1 WHERE room_id=$1 AND kind='assistant_message'", [room])).rows[0].n).toBe(0);
    quietNext = true;
    const m = (await call('POST', `/conversations/${conversation}/messages`, { content: '正常聊天空回复仍应报错' })).message;
    const gid = (await call('POST', `/conversations/${conversation}/generations`, { message_ids: [m.id] })).generation.generation_id;
    await expect.poll(async () => (await new GenerationRepository(t.db).findById(gid))?.status).toBe('failed');
    expect((await new GenerationRepository(t.db).findById(gid))?.errorCode).toBe('empty_response');
});

it('catalog, normal API declarations and child generation honor saved co-reading grants', async () => {
 const catalog=await call('GET',`/agents/${agent}/tool-catalog`);
 expect(catalog.tools.filter((t:{name:string})=>t.name.startsWith('reading_')).map((t:{name:string})=>t.name).sort()).toEqual([...READING_TOOL_NAMES].sort());
 await call('PUT',`/agents/${agent}/settings`,{memory:'off',tools:Object.fromEntries(READING_TOOL_NAMES.map(n=>[n,false]))});
 const off=await generate('关闭共读不影响正常聊天');
 expect((await new GenerationRepository(t.db).findById(off))?.runtimeSnapshot.tools?.some(t=>t.name.startsWith('reading_'))).toBe(false);
 const denied=await app.inject({method:'POST',url:'/api/v1/reading/rooms',headers:{cookie},payload:{book_id:book,agent_ids:[agent],operation_key:'disabled-room-test'}});expect(denied.statusCode).toBe(409);
 await call('PUT',`/agents/${agent}/settings`,{memory:'off',tools:{reading_list_books:true,reading_start:true,reading_get_state:false,reading_read:false}});
 const on=await generate('仅开启部分共读工具');
 expect((await new GenerationRepository(t.db).findById(on))?.runtimeSnapshot.tools?.filter(t=>t.name.startsWith('reading_')).map(t=>t.name).sort()).toEqual(['reading_annotate','reading_get_annotations','reading_list_books','reading_start']);
 const room=await start(),runner=getReadingRunner(app)!,work=await runner.claim();expect(work).toBeDefined();
 const task=(await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1',[room])).rows[0];
 const id=await runner.prepare(task,work!);expect(id).toBeDefined();
 const child=(await new GenerationRepository(t.db).findById(id!))!.runtimeSnapshot;
 expect(child.tools?.some(t=>t.name==='reading_read'||t.name==='reading_get_state')).toBe(false);
 expect(child.tools?.some(t=>t.name==='reading_annotate')).toBe(true);
});

it('an older frozen tool declaration keeps omitted AI notes private after an upgrade', async () => {
    legacyNoteDefault=true;
    const room=await start();await getReadingRunner(app)!.tick();
    const notes=(await t.pool.query('SELECT visibility FROM reading_annotation_v1 WHERE room_id=$1',[room])).rows;
    expect(notes).toHaveLength(1);expect(notes[0].visibility).toEqual([agent]);
    expect(await new ReadingService(t.db,true).annotations(user,book)).toHaveLength(0);
});

it('normal API reads books directly without creating a reading task or changing the parent Epoch',async()=>{
    const before=await currentEpoch(t.db,conversation),id=await generate('自己读书测试');
    expect((await new GenerationRepository(t.db).findById(id))?.status).toBe('completed');
    expect((await t.pool.query('SELECT tool_name,status FROM tool_call WHERE generation_id=$1',[id])).rows).toEqual([{tool_name:'reading_read',status:'completed'}]);
    expect((await t.pool.query('SELECT count(*)::int n FROM reading_task_v1')).rows[0].n).toBe(0);
    expect(await currentEpoch(t.db,conversation)).toEqual(before);
    expect(JSON.stringify(wires.at(-1)?.messages)).toContain('BOOK_PRIVATE');
});
it('an ordinary API invitation is durable and does not become an extra user trigger',async()=>{
    await generate('邀请共读测试');
    const messages=(await call('GET',`/conversations/${conversation}/messages`)).messages;
    const card=messages.find((m:{source_event?:{kind:string}})=>m.source_event?.kind==='reading_invitation');
    expect(card).toMatchObject({role:'assistant',source_event:{book_id:book}});
    expect((await call('GET',`/reading/rooms/${card.source_event.room_id}`)).room.book_id).toBe(book);
    expect((await t.pool.query("SELECT count(*)::int n FROM message WHERE role='user'")).rows[0].n).toBe(1);
    await generate('邀请之后继续聊天');
    expect((await t.pool.query('SELECT count(*)::int n FROM reading_room_v1')).rows[0].n).toBe(1);
});
it('ClaudeP reads through the same authorized bridge directly without forking a co-reading Session',async()=>{
    const config=await new ExternalRuntimeConfigRepository(t.db).create({name:'fictional-solo-worker',baseUrl:'http://fixture.invalid',authTokenRef:'fictional'});
    await call('PUT',`/agents/${agent}/runtime`,{runtime_type:'external',external_runtime_config_id:config.id,model:'claude-opus-5-5',params:{adapter:'claude-code'},capabilities:{tools:true,context_window_mode:'manual',context_window_tokens:200000}});
    const id=await generate('自己读书测试');
    expect((await new GenerationRepository(t.db).findById(id))?.status).toBe('completed');
    expect((await t.pool.query("SELECT status FROM tool_call WHERE generation_id=$1 AND tool_name='reading_read'",[id])).rows[0]?.status).toBe('completed');
    expect((await t.pool.query('SELECT count(*)::int n FROM reading_task_v1')).rows[0].n).toBe(0);
    expect(wires.some(w=>w.params?.cc_session?.mode==='fork')).toBe(false);
});

it('requesting a tiny reading page is not mistaken for an exhausted context budget',async()=>{
    const id=await generate('自己读书测试·少量');
    const calls=(await t.pool.query("SELECT status,result FROM tool_call WHERE generation_id=$1 AND tool_name='reading_read'",[id])).rows;
    expect(calls).toHaveLength(1);expect(calls[0].status).toBe('completed');
    expect(calls[0].result.paragraphs[0].text).toBe('BOO');
    expect(calls[0].result.next_offset).toBe(3);
});

it('an older frozen reading-start declaration does not unexpectedly send a new invitation card',async()=>{
    await generate('邀请共读测试·旧声明');
    expect((await t.pool.query('SELECT count(*)::int n FROM reading_room_v1')).rows[0].n).toBe(1);
    expect((await t.pool.query("SELECT count(*)::int n FROM message WHERE source_event->>'kind'='reading_invitation'")).rows[0].n).toBe(0);
});

it('a corrected toolbox describe error does not invalidate actual co-reading delivery',async()=>{
    readingRecovery='describe';
    await new ManagedMemoryService(t.db).saveSettings(agent,{memory:'managed',tools:{}},{reading_read:true,reading_send_message:true,reading_finish:true});
    const room=await start();await getReadingRunner(app)!.tick();
    const task=(await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1',[room])).rows[0];
    expect(task.status,JSON.stringify((await t.pool.query('SELECT tool_name,status,error_detail FROM tool_call WHERE generation_id IN (SELECT generation_id FROM reading_work_v1 WHERE task_id=$1) ORDER BY call_seq',[task.id])).rows)).toBe('active');
    const work=(await t.pool.query('SELECT * FROM reading_work_v1 WHERE task_id=$1',[task.id])).rows[0];expect(work.status).toBe('completed');
    const calls=(await t.pool.query('SELECT tool_name,status FROM tool_call WHERE generation_id=$1 ORDER BY call_seq',[work.generation_id])).rows;
    expect(calls.some(c=>c.tool_name==='toolbox_tool'&&c.status==='failed')).toBe(true);
    expect(calls.some(c=>c.tool_name==='reading_send_message'&&c.status==='completed')).toBe(true);
    const events=await call('GET',`/reading/rooms/${room}/events`);expect(events.events.some((e:{content:string})=>e.content==='虚构纠正参数后的共读回复')).toBe(true);
    const snap=(await new GenerationRepository(t.db).findById(work.generation_id))!.runtimeSnapshot as RuntimeSnapshot;
    for(const name of ['reading_send_message','reading_finish']){expect(snap.tools?.some(d=>d.name===name)).toBe(true);expect(snap.tools?.some(d=>d.toolbox_catalog?.some(t=>t.name===name))).toBe(false);}
    await call('POST',`/reading/rooms/${room}/send`,{content:'纠正后仍可继续讨论',operation_key:'continue-after-fixed'});
});
it('an unresolved execute failure remains failed and sending explains unavailability as state, not validation',async()=>{
    readingRecovery='execute';
    await new ManagedMemoryService(t.db).saveSettings(agent,{memory:'managed',tools:{}},{reading_read:true});
    const room=await start();await getReadingRunner(app)!.tick();
    const task=(await t.pool.query('SELECT status FROM reading_task_v1 WHERE room_id=$1',[room])).rows[0];expect(task.status).toBe('error');
    const r=await app.inject({method:'POST',url:`/api/v1/reading/rooms/${room}/send`,headers:{cookie},payload:{content:'不可误报已发送',operation_key:'failed-receiver-state'}});
    expect(r.statusCode).toBe(409);expect(r.json().error.code).toBe('invalid_state');
});

it('shared API co-reading replays its real tools in the parent but counts one final summary only',async()=>{
 sharedReading=true;
 const epoch='01FICTIONALSHAREDEPOCH000001';
 await t.pool.query("INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,1,0,'[]','[]','fictional-task')",[epoch,conversation]);
 await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[epoch,conversation]);
 await generate('原聊天开始');
 const room=await start(),runner=getReadingRunner(app)!;
 await runner.tick();
 const task=(await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1',[room])).rows[0];
 expect(task.status,JSON.stringify((await t.pool.query('SELECT tool_name,status,error_detail FROM tool_call WHERE generation_id IN (SELECT generation_id FROM reading_work_v1 WHERE task_id=$1) ORDER BY call_seq',[task.id])).rows)).toBe('active');expect(task.child_conversation_id).toBeNull();
 const gs=(await t.pool.query("SELECT id,runtime_snapshot FROM generation WHERE runtime_snapshot#>>'{reading,taskId}'=$1",[task.id])).rows;
 expect(gs).toHaveLength(1);expect(gs[0].runtime_snapshot.reading.sharedConversation).toBe(true);
 expect((await t.pool.query('SELECT count(*)::int n FROM conversation')).rows[0].n).toBe(1);
 expect((await call('GET',`/conversations/${conversation}/messages`)).messages).toHaveLength(2);
 const hidden=await app.inject({method:'GET',url:`/api/v1/generations/${gs[0].id}`,headers:{cookie}});expect(hidden.statusCode).toBe(404);
 await generate('阅读之间的正常聊天');
 expect(JSON.stringify(wires.at(-1)!.messages)).toContain('BOOK_PRIVATE');
 expect(JSON.stringify(wires.at(-1)!.messages)).toContain('reading_annotate');
 await call('POST',`/reading/rooms/${room}/control`,{action:'finish'});
 await runner.tick();await runner.tick();
 const visible=(await call('GET',`/conversations/${conversation}/messages`)).messages;
 expect(visible).toHaveLength(5);expect(visible.filter((m:{source_event?:{kind:string}})=>m.source_event?.kind==='reading_summary')).toHaveLength(1);
 const rounds=await history(t.db).build(conversation);
 expect(rounds.filter(r=>r.sharedReading)).toHaveLength(1);
 expect(rounds.filter(r=>r.readingSummary)).toHaveLength(1);
 expect(rounds.filter(r=>r.sharedReading).flatMap(r=>r.visibleMessageIds??[])).toEqual([]);
 const summary=visible.find((m:{source_event?:{kind:string}})=>m.source_event?.kind==='reading_summary');
 const boundary=(await t.pool.query('SELECT max(conversation_seq)::int n FROM message WHERE conversation_id=$1',[conversation])).rows[0].n;
 const next='01FICTIONALSHAREDEPOCH000002';
 await t.pool.query("INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,2,$3,$4::jsonb,$5::jsonb,'fictional-task-2')",[next,conversation,boundary,JSON.stringify([gs[0].id,'reading-summary:'+summary.id]),JSON.stringify([summary.id])]);
 await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[next,conversation]);
 await generate('保留共读消息之后的新周期');
 expect(JSON.stringify(wires.at(-1)!.messages)).toContain('BOOK_PRIVATE');
});
it('shared Claude co-reading resumes the parent Session without Fork or a separate conversation',async()=>{
 sharedReading=true;
 const ttsConnection=(await call('POST','/provider-connections',{provider:'elevenlabs',name:'fictional-shared-voice',api_key:'fictional-key'})).provider_connection;await call('PUT',`/agents/${agent}/voice`,{connection_id:ttsConnection.id,voice_id:'fictional-voice',version:0});
 const config=await new ExternalRuntimeConfigRepository(t.db).create({name:'fictional-shared-worker',baseUrl:'http://fixture.invalid',authTokenRef:'fictional'});
 await call('PUT',`/agents/${agent}/runtime`,{runtime_type:'external',external_runtime_config_id:config.id,model:'claude-opus-5-5',params:{adapter:'claude-code'},capabilities:{tools:true,context_window_mode:'manual',context_window_tokens:200000}});
 await generate('原 Claude 共享聊天');
 const before=await new CcSessionBindingRepository(t.db).findByConversation(conversation);
 const room=await start(),runner=getReadingRunner(app)!;await runner.tick();
 expect(wires.at(-1)!.params.cc_session).toMatchObject({mode:'resume',requestedSessionId:before!.ccSessionId});
 const task=(await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1',[room])).rows[0];expect(task.status,JSON.stringify((await t.pool.query('SELECT tool_name,status,error_detail FROM tool_call WHERE generation_id IN (SELECT generation_id FROM reading_work_v1 WHERE task_id=$1) ORDER BY call_seq',[task.id])).rows)).toBe('active');expect(task.child_conversation_id).toBeNull();
 await call('POST',`/reading/rooms/${room}/control`,{action:'finish'});await runner.tick();await runner.tick();
 await generate('共读之后仍在原 Claude 聊天');
 expect(wires.at(-1)!.params.cc_session).toMatchObject({mode:'resume',requestedSessionId:before!.ccSessionId});
 expect(wires.some(w=>w.params.cc_session.mode==='fork')).toBe(false);
 expect((await t.pool.query('SELECT count(*)::int n FROM conversation')).rows[0].n).toBe(1);
 expect((await new CcSessionBindingRepository(t.db).findByConversation(conversation))?.ccSessionId).toBe(before?.ccSessionId);
});
it('a foreground message safely waits for an in-flight shared reading call without cancelling its Session',async()=>{
 sharedReading=true;await generate('共享阅读之前');
 const room=await start(),runner=getReadingRunner(app)!;
 hold=new Promise<void>(resolve=>{releaseHold=resolve;});
 const working=runner.tick();
 await expect.poll(async()=>(await t.pool.query("SELECT count(*)::int n FROM generation WHERE runtime_snapshot#>>'{reading,sharedConversation}'='true' AND status IN ('pending','running','streaming')")).rows[0].n).toBe(1);
 const normal=generate('共读进行中发送普通消息');
 setTimeout(()=>releaseHold(),150);
 await working;await normal;
 expect((await t.pool.query('SELECT status FROM reading_task_v1 WHERE room_id=$1',[room])).rows[0].status).toBe('active');
 expect((await t.pool.query("SELECT count(*)::int n FROM generation WHERE status IN ('failed','aborted')")).rows[0].n).toBe(0);
});

it('corrected pre-execution errors do not close shared reading or require describe',async()=>{
 sharedReading=true;readingRecovery='corrected';
 await new ManagedMemoryService(t.db).saveSettings(agent,{memory:'managed',tools:{}},{reading_read:true});
 const room=await start(),runner=getReadingRunner(app)!;await runner.tick();
 const task=(await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1',[room])).rows[0];expect(task.status,JSON.stringify((await t.pool.query('SELECT tool_name,status,error_detail FROM tool_call WHERE generation_id IN (SELECT generation_id FROM reading_work_v1 WHERE task_id=$1) ORDER BY call_seq',[task.id])).rows)).toBe('active');
 const calls=(await t.pool.query('SELECT tool_name,status,arguments,parent_call_id FROM tool_call WHERE generation_id=(SELECT generation_id FROM reading_work_v1 WHERE task_id=$1 LIMIT 1) ORDER BY call_seq',[task.id])).rows;
 expect(calls.some(c=>c.tool_name==='toolbox_tool'&&c.status==='failed')).toBe(true);expect(calls.some(c=>c.tool_name==='reading_read'&&c.status==='completed')).toBe(true);expect(calls.some(c=>c.arguments.action==='describe')).toBe(false);
 readingRecovery=undefined;await call('POST',`/reading/rooms/${room}/send`,{content:'纠正之后继续',operation_key:'corrected-continue'});await runner.tick();
 expect((await t.pool.query('SELECT status FROM reading_task_v1 WHERE id=$1',[task.id])).rows[0].status).toBe('active');
});
it('tool round limit preserves results and permits a subsequent user message without automatic paid continuation',async()=>{
 sharedReading=true;readingRecovery='limit';const room=await start(),runner=getReadingRunner(app)!;await runner.tick();
 const task=(await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1',[room])).rows[0];expect(task.status,JSON.stringify((await t.pool.query('SELECT tool_name,status,error_detail FROM tool_call WHERE generation_id IN (SELECT generation_id FROM reading_work_v1 WHERE task_id=$1) ORDER BY call_seq',[task.id])).rows)).toBe('active');expect(task.error_code).toBe('tool_round_limit');expect(task.model_calls).toBe(1);
 const work=(await t.pool.query('SELECT * FROM reading_work_v1 WHERE task_id=$1',[task.id])).rows[0];expect(work.status).toBe('failed');expect(work.error_code).toBe('tool_round_limit');
 expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE generation_id=$1 AND tool_name='reading_read' AND status='completed'",[work.generation_id])).rows[0].n).toBe(11);
 const before=wires.length;await runner.tick();expect(wires).toHaveLength(before);
 readingRecovery=undefined;await call('POST',`/reading/rooms/${room}/send`,{content:'接着刚才的读书结果继续',operation_key:'limit-continue'});await runner.tick();
 const after=(await t.pool.query('SELECT * FROM reading_task_v1 WHERE id=$1',[task.id])).rows[0];expect(after.status).toBe('active');expect(after.model_calls).toBe(2);
});

it('co-reading carries authorized reading schemas directly even when their ordinary-chat toolbox mode is enabled',async()=>{
 sharedReading=true;await new ManagedMemoryService(t.db).saveSettings(agent,{memory:'managed',tools:{}},Object.fromEntries(READING_TOOL_NAMES.map(n=>[n,true])));
 const room=await start(),runner=getReadingRunner(app)!;await runner.tick();
 const work=(await t.pool.query('SELECT w.generation_id,t.status FROM reading_work_v1 w JOIN reading_task_v1 t ON t.id=w.task_id WHERE t.room_id=$1',[room])).rows[0];expect(work.status).toBe('active');
 const snap=(await new GenerationRepository(t.db).findById(work.generation_id))!.runtimeSnapshot as RuntimeSnapshot;
 for(const name of READING_TOOL_NAMES.filter(n=>n!=='reading_start')){expect(snap.tools?.some(d=>d.name===name)).toBe(true);expect(snap.tools?.some(d=>d.toolbox_catalog?.some(t=>t.name===name))).toBe(false);}
});

it.each(['direct-corrected','direct-unresolved'] as const)('direct reading pre-execution validation is safely classified: %s',async mode=>{
 sharedReading=true;readingRecovery=mode;const room=await start();await getReadingRunner(app)!.tick();
 const task=(await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1',[room])).rows[0];expect(task.status).toBe(mode==='direct-corrected'?'active':'error');
 const calls=(await t.pool.query('SELECT status,error_detail FROM tool_call WHERE generation_id=(SELECT generation_id FROM reading_work_v1 WHERE task_id=$1 LIMIT 1) ORDER BY call_seq',[task.id])).rows;
 expect(calls[0]).toMatchObject({status:'failed',error_detail:{message:'阅读工具参数格式不正确'}});expect(calls).toHaveLength(mode==='direct-corrected'?2:1);
});

it('shared reading retains authorized resident memory tools without requiring a toolbox search model',async()=>{
 sharedReading=true;readingUseMemory=true;
 await new ManagedMemoryService(t.db).saveSettings(agent,{memory:'managed',tools:{memory_delete:false},toolbox:{}});
 const room=await start(),runner=getReadingRunner(app)!;await runner.tick();
 const work=(await t.pool.query('SELECT generation_id FROM reading_work_v1 WHERE task_id IN (SELECT id FROM reading_task_v1 WHERE room_id=$1) AND generation_id IS NOT NULL',[room])).rows[0];
 const snap=(await new GenerationRepository(t.db).findById(work.generation_id))!.runtimeSnapshot as RuntimeSnapshot;
 expect(snap.tools?.some(t=>t.name==='memory_search')).toBe(true);
 expect(snap.tools?.some(t=>t.name==='memory_delete')).toBe(false);
 expect((await t.pool.query("SELECT status FROM tool_call WHERE generation_id=$1 AND tool_name='memory_search'",[work.generation_id])).rows).toEqual([{status:'completed'}]);
 expect((await t.pool.query("SELECT content FROM reading_event_v1 WHERE room_id=$1 AND kind='assistant_message'",[room])).rows.length).toBeGreaterThan(0);
 const s=new ReadingService(t.db,true),p=(await s.book(user,book)).chapters.flatMap(c=>c.paragraphs)[0]!;
 await s.annotate(user,book,{room_id:room,paragraph_id:p.id,fingerprint:p.fingerprint,start:0,end:4,kind:'highlight',operation_key:'runtime-highlight-wake'});
 await t.pool.query("UPDATE reading_work_v1 SET available_at=now() WHERE status='queued' AND kind='annotation'");
 await runner.tick();expect(wires.at(-1)!.messages.some(m=>typeof m.content==='string'&&m.content.includes('"quote":"BOOK"'))).toBe(true);
});

it.each(['api','claudep'] as const)('TTS visible assistant protocol persists ordered segments and clean history through %s',async mode=>{
 voiceReply=true;
 if(mode==='claudep'){const external=await new ExternalRuntimeConfigRepository(t.db).create({name:'fictional-voice-worker',baseUrl:'http://fixture.invalid',authTokenRef:'fictional'});await call('PUT',`/agents/${agent}/runtime`,{runtime_type:'external',external_runtime_config_id:external.id,model:'claude-opus-5-5',params:{adapter:'claude-code'},capabilities:{tools:true,context_window_mode:'manual',context_window_tokens:200000}});}
 const c=(await call('POST','/provider-connections',{provider:'elevenlabs',name:'fictional-voice',api_key:'fictional-tts-key'})).provider_connection;
 await call('PUT',`/agents/${agent}/voice`,{version:0,connection_id:c.id,voice_id:'fictional-voice'});
 const gid=await generate('虚构语音请求');
 const outputs=(await t.pool.query("SELECT m.id,m.content,m.reasoning FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=$1 AND l.direction='output'",[gid])).rows;
 expect(outputs).toHaveLength(1);expect(outputs[0].content).toBe('前虚构语音后');
 const list=await call('GET',`/conversations/${conversation}/messages`),assistant=list.messages.find((m:{id:string})=>m.id===outputs[0].id);
 expect(assistant.voice_segments.map((s:{kind:string})=>s.kind)).toEqual(['text','voice','text']);
 expect((await t.pool.query('SELECT source_text,status FROM voice_job_v1')).rows).toEqual([{source_text:'虚构语音',status:'pending'}]);
 const completed=await call('GET',`/generations/${gid}`);expect(completed.generation.runtime_snapshot.voice).toBeUndefined();
 const next=await generate('再一轮虚构请求');
 const links=(await t.pool.query("SELECT content_snapshot FROM generation_message_link WHERE generation_id=$1 AND direction='output'",[next])).rows;expect(links.every(l=>!l.content_snapshot.includes('[voice]'))).toBe(true);
 const raw=await app.inject({method:'GET',url:'/api/v1/voice-media/'+'a'.repeat(64)});expect(raw.statusCode).toBe(401);
});
