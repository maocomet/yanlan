// Standalone acceptance harness: never imported by the production server.
import {readFile,writeFile,access} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
import {createDb} from '../../dist/db/db.js';
import {buildApp,getRecoverOrphans} from '../../dist/server/app.js';
import {loadConfig} from '../../dist/config/load.js';
import {InMemorySecretStore} from '../../dist/secret/SecretStore.js';
import {RuntimeRegistry} from '../../dist/runtime/registry.js';
import {OpenRouterRuntime} from '../../dist/runtime/openrouter/runtime.js';
import {ManagedMemoryService} from '../../dist/managed-memory/service.js';
const release=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const root='/home/codexdev/workspaces/yanlan-ops-artifacts/memory-acceptance-20261021';
const build='df45a183f01b3da0d091d4f8da3b4c62d475eea8';
if(release!==`/home/codexdev/workspaces/yanlan-memory-acceptance-releases/${build}`)throw Error('Acceptance release guard');
const credentials=JSON.parse(await readFile(root+'/private/credentials.json','utf8'));
const pool=new pg.Pool({host:root+'/socket',port:5569,user:'codexdev',database:'yanlan_memory_acceptance_20261021_test',max:5});
const identity=(await pool.query("SELECT current_database() AS name,current_setting('data_directory') AS directory")).rows[0];
if(identity.name!=='yanlan_memory_acceptance_20261021_test'||identity.directory!==root+'/database')throw Error('Refusing nonacceptance PostgreSQL');
const db=createDb(pool);
await migrate(db,{migrationsFolder:release+'/drizzle'});
await pool.query('CREATE TABLE IF NOT EXISTS memory_acceptance_marker (id integer PRIMARY KEY CHECK(id=1), build text NOT NULL)');
const marker=(await pool.query('SELECT * FROM memory_acceptance_marker')).rows;
const accountCount=Number((await pool.query('SELECT count(*) AS n FROM user_account')).rows[0].n);
if(!marker.length&&accountCount)throw Error('Unexpected preexisting account; never overwrite');
// Fail closed for any accidental native fetch, regardless of UI/provider configuration.
globalThis.fetch=async()=>{throw Error('Acceptance environment: outbound network disabled');};
let shuttingDown=false;
const frame=obj=>'data: '+JSON.stringify(obj)+'\n\n';
const mockFetch=async(_url,init)=>{
 const body=JSON.parse(String(init.body));
 if(body.model!=='fictional-memory-stream')throw Error('Only fictional model is permitted');
 const user=String(body.messages.findLast(m=>m.role==='user')?.content??'');
 const afterUser=body.messages.slice(body.messages.findLastIndex(m=>m.role==='user')+1);
 const wantsSearch=user.includes('测试搜索');
 if(wantsSearch&&!afterUser.some(m=>m.role==='tool'))return new Response(frame({choices:[{delta:{tool_calls:[{index:0,id:'fictional-search-'+Date.now(),type:'function',function:{name:'memory_search',arguments:JSON.stringify({query:'虚构',limit:20})}}]},finish_reason:'tool_calls'}]})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 const pieces=[...['这是本地模拟 Provider 提供的公开思考示例。','正在通过真实 Generation 流程读取该轮已冻结的上下文；没有请求任何收费模型。'].map(t=>({choices:[{delta:{reasoning_content:t}}]})),
  ...['【虚构验收 · 本地模拟生成】\n\n','这段回复通过真实后端逐段发送。','你可以在输出过程中切换「回忆」和「它在想…」，','也可以停止生成、刷新后重进查看。\n\n',wantsSearch?'本轮已通过真实工具执行链运行 memory_search；返回的是有界摘要。':'发送「测试搜索」可以让模拟 Provider 调用真实的 memory_search 工具。', '\n\n没有使用真实 Claude P、API Key 或收费模型。'].map(t=>({choices:[{delta:{content:t}}]})),
  {choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:120,completion_tokens:80,total_tokens:200}}];
 let index=0;
 return new Response(new ReadableStream({async pull(controller){await new Promise(r=>setTimeout(r,650));if(init.signal?.aborted||shuttingDown){controller.close();return;}controller.enqueue(new TextEncoder().encode(index<pieces.length?frame(pieces[index++]):'data: [DONE]\n\n'));if(index>pieces.length)controller.close();else if(index===pieces.length){index++;controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));controller.close();}}}),{headers:{'content-type':'text/event-stream'}});
};
const registry=new RuntimeRegistry().register('openai-compatible',()=>new OpenRouterRuntime({apiKey:'fictional-placeholder-no-network',baseUrl:'https://fixture.example/v1',runtimeIdentity:'openai-compatible',fetchImpl:mockFetch}));
const config=loadConfig({NODE_ENV:'production',HOST:'127.0.0.1',PORT:'4570',LOG_LEVEL:'silent',COOKIE_SECURE:'true',SESSION_TTL_SECONDS:'14400',DATABASE_URL:'postgresql:///yanlan_memory_acceptance_20261021_test?host='+encodeURIComponent(root+'/socket')+'&port=5569&user=codexdev',AUTH_TOKEN:credentials.bootstrap,BOOTSTRAP_SECRET:credentials.bootstrap,SECRET_MASTER_KEY:credentials.master,AVATAR_DATA_DIR:root+'/avatars',YANLAN_ATTACHMENT_DIR:root+'/files',RATE_LIMIT_ENABLED:'true',AUTH_RATE_LIMIT_PER_MINUTE:'8',RATE_LIMIT_GLOBAL_PER_MIN:'600',RATE_LIMIT_GENERATIONS_PER_MIN:'10'});
const app=buildApp({config,db,logger:false,secretStore:new InMemorySecretStore(credentials.master),runtimeRegistry:registry,mcpServerFetch:async()=>{throw Error('No external MCP in memory acceptance');}});
await app.ready();await getRecoverOrphans(app)?.();
const service=new ManagedMemoryService(db);
async function seed(){
 const setup=await app.inject({method:'POST',url:'/api/v1/auth/setup',headers:{authorization:'Bearer '+credentials.bootstrap},payload:{username:credentials.username,password:credentials.password}});
 if(setup.statusCode!==201)throw Error('Acceptance setup failed');
 const uid=setup.json().account.id;
 await writeFile(root+'/private/recovery.json',JSON.stringify({recovery_code:setup.json().recovery_code}),{mode:0o600});
 const login=await app.inject({method:'POST',url:'/api/v1/auth/login',payload:{username:credentials.username,password:credentials.password}});
 if(login.statusCode!==200)throw Error('Acceptance login failed');
 const cookie=String(login.headers['set-cookie']).split(';')[0];
 async function call(method,url,payload){const r=await app.inject({method,url:'/api/v1'+url,headers:{cookie},payload});if(r.statusCode>=400)throw Error('Acceptance fixture route failed '+method+' '+url+' '+r.statusCode+' '+String(r.json()?.error?.code??'unknown'));return r.json();}
 const provider=(await call('POST','/provider-connections',{provider:'openai-compatible',name:'虚构·本地模拟 Provider（不联网）',base_url:'https://fixture.example/v1',api_key:'fictional-placeholder-not-a-real-key'})).provider_connection;
 await call('POST',`/provider-connections/${provider.id}/models/manual`,{model:'fictional-memory-stream',supports_tools:true});
 async function partner(slug,name,mode){const a=(await call('POST','/agents',{slug,name})).agent;await call('PUT',`/agents/${a.id}/runtime`,{runtime_type:'openai-compatible',provider_connection_id:provider.id,model:'fictional-memory-stream',params:{},capabilities:{tools:true}});await call('PUT',`/agents/${a.id}/settings`,{memory:mode,tools:{}});await call('POST',`/agents/${a.id}/configuration/complete`,{});return a.id;}
 const a=await partner('fictional-memory-cat','虚构·回忆验收伙伴','managed');
 const other=await partner('fictional-isolation-cat','虚构·隔离伙伴（记忆关闭）','off');
 const empty=await partner('fictional-empty-cat','虚构·空白记忆伙伴','managed');
 const anchors=await service.anchors(a);
 for(const card of anchors)await service.mutate(a,'update',{id:card.id,expected_version:card.version,content:'【虚构资料】'+card.section+'：柠檬茶 V1；仅用于验收，不是真实用户资料。'},'user:'+uid);
 const profile=anchors.find(m=>m.section==='AI_PROFILE');
 for(let n=1;n<=24;n++){const current=await service.get(a,profile.id);await service.mutate(a,'update',{id:profile.id,expected_version:current.version,content:`【虚构AI档案】历史第${n}次修订；冻结标记：柠檬茶 V1。`},'user:'+uid);}
 const recall=await service.mutate(a,'create',{section:'DAILY',title:'虚构·海边散步',content:'【虚构RECALL旧版】蓝色贝壳 V1。',keywords:['海边','虚构'],read_policy:'RECALL'},'user:'+uid);
 const agreement=await service.mutate(a,'create',{section:'AGREEMENTS',title:'虚构·普通约定',content:'【虚构】约好读一本不存在的书。',read_policy:'MANUAL'},'user:'+uid);
 const opinion=await service.mutate(a,'create',{section:'AI_OPINIONS',title:'虚构·AI审美观点',content:'【虚构】偏好圆润线条。',read_policy:'ALWAYS'},'user:'+uid);
 await service.mutate(a,'change_opinion',{id:opinion.id,expected_version:opinion.version,new_content:'【虚构】更偏好轻盈手绘线条。',reason:'虚构审美对照实验',change_kind:'change'},'tool:fictional-seed');
 const userOpinion=await service.mutate(a,'create',{section:'USER_OPINIONS',title:'虚构·用户观点待确认',content:'【虚构原观点】我喜欢海边。',read_policy:'ALWAYS'},'user:'+uid);
 const proposal=await service.mutate(a,'change_opinion',{id:userOpinion.id,expected_version:userOpinion.version,new_content:'【虚构拟修改】我现在更喜欢山林。',reason:'仅为独立确认界面验收；并不代表真实用户表达。',change_kind:'change'},'tool:fictional-seed');
 const person=await service.social(a,'person_create',{owner:'ASSISTANT',name:'虚构·云朵',first_impression:'【虚构】喜欢画不存在的星星的人。'},'user:'+uid);
 await service.social(a,'event_create',{person_id:person.id,title:'虚构·星星画展',content:'【虚构事件】在纸上画了一颗星星。',keywords:['海边']},'user:'+uid);
 async function conversation(agent,title){return (await call('POST','/conversations',{agent_id:agent,title})).conversation.id;}
 async function generate(cid,text){const msg=(await call('POST',`/conversations/${cid}/messages`,{content:text})).message;const g=(await call('POST',`/conversations/${cid}/generations`,{message_ids:[msg.id]})).generation.generation_id;for(let n=0;n<150;n++){await new Promise(r=>setTimeout(r,150));const row=(await pool.query('SELECT status FROM generation WHERE id=$1',[g])).rows[0];if(row.status==='completed')return g;if(['failed','aborted'].includes(row.status))throw Error('Fixture generation did not complete');}throw Error('Fixture generation timeout');}
 const cid=await conversation(a,'虚构·冻结前后对照（先看第一轮）');
 const oldGeneration=await generate(cid,'【虚构验收】海边：请保存这一轮生成时的旧版回忆。');
 const before=await service.get(a,profile.id);await service.mutate(a,'update',{id:profile.id,expected_version:before.version,content:'【虚构当前AI档案】薄荷茶 V2；这是第一轮完成后更新的资料。'},'user:'+uid);
 await service.mutate(a,'update',{id:recall.id,expected_version:recall.version,content:'【虚构RECALL新版】金色贝壳 V2；这是第一轮之后的修改。'},'user:'+uid);
 const newGeneration=await generate(cid,'【虚构验收】海边：这轮应冻结新版回忆。');
 const offConversation=await conversation(other,'虚构·记忆未启用');await generate(offConversation,'【虚构验收】记忆关闭时的回忆空状态。');
 const emptyConversation=await conversation(empty,'虚构·没有记忆内容');await generate(emptyConversation,'【虚构验收】没有内容时的回忆空状态。');
 const cleared=anchors.find(m=>m.section==='ANNIVERSARIES');let current=await service.get(a,cleared.id);
 await service.mutate(a,'append',{id:cleared.id,expected_version:current.version,content:'【虚构已清空旧追加】这句话只能出现在历史里。'},'user:'+uid);current=await service.get(a,cleared.id);
 await service.mutate(a,'clear',{id:cleared.id,expected_version:current.version},'user:'+uid);current=await service.get(a,cleared.id);
 await service.mutate(a,'append',{id:cleared.id,expected_version:current.version,content:'【虚构清空后新追加】这句话是当前有效记录。'},'user:'+uid);
 await writeFile(root+'/manifest.json',JSON.stringify({build,fixtures:true,real_model_calls:false,agent_id:a,other_agent_id:other,conversation_id:cid,old_generation:oldGeneration,new_generation:newGeneration,off_conversation:offConversation,empty_conversation:emptyConversation,profile_id:profile.id,recall_id:recall.id,agreement_id:agreement.id,user_opinion_id:userOpinion.id,proposal_id:proposal.proposal_id,person_id:person.id},null,2),{mode:0o600});
 await call('POST','/auth/logout',{});
 await pool.query('INSERT INTO memory_acceptance_marker(id,build) VALUES(1,$1)',[build]);
 await writeFile(root+'/private/login.txt','仅用于独立虚构验收环境；不要用于正式入口。\n账号：'+credentials.username+'\n密码：'+credentials.password+'\n',{mode:0o600});
}
if(!marker.length)await seed();else{if(marker[0].build!==build)throw Error('Acceptance build marker mismatch');await access(root+'/manifest.json');}
await app.listen({host:'127.0.0.1',port:4570});
console.log('Memory acceptance backend ready; isolated fixtures only; outbound disabled.');
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,async()=>{shuttingDown=true;await app.close();await pool.end();process.exit(0);});
