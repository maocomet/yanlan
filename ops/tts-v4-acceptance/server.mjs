// Dedicated fictional acceptance instance. Never import from the production server.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
import {createDb} from '../../dist/db/db.js';
import {buildApp} from '../../dist/server/app.js';
import {loadConfig} from '../../dist/config/load.js';
import {InMemorySecretStore,ProviderConnectionSecretService} from '../../dist/secret/index.js';
import {ProviderConnectionRepository} from '../../dist/repository/index.js';
import {VoiceService} from '../../dist/tts/service.js';
import {RuntimeRegistry} from '../../dist/runtime/registry.js';
import {OpenRouterRuntime} from '../../dist/runtime/openrouter/runtime.js';
import {makeConnectedServer} from '../../ui/diary/serve.mjs';
const root=process.env.TTS_ACCEPTANCE_ROOT;
if(!root||!path.isAbsolute(root))throw Error('Private acceptance root required');
const cfg=JSON.parse(await readFile(root+'/instance.json','utf8'));
if(!/^yanlan_tts_v4_[a-z0-9_]+_test$/.test(cfg.database)||cfg.pgHost!=='/home/codexdev/workspaces/yanlan-ops-artifacts/memory-acceptance-20261021/socket'||cfg.pgPort!==5569||cfg.backendPort!==4575||cfg.frontendPort!==4576)throw Error('Isolated acceptance boundary mismatch');
const credentials=JSON.parse(await readFile(root+'/private/credentials.json','utf8'));
const pool=new pg.Pool({host:cfg.pgHost,port:cfg.pgPort,user:'codexdev',database:cfg.database,max:4}),db=createDb(pool);
if((await pool.query('SELECT current_database() db')).rows[0].db!==cfg.database)throw Error('Wrong test database');
await migrate(db,{migrationsFolder:path.resolve('drizzle')});
const secret=new InMemorySecretStore(credentials.master);
const mockFetch=async(_url,init)=>{
 if(!String(_url).endsWith('/chat/completions'))throw Error('No external model access in acceptance');
 const pieces=['【模拟聊天模型】下面是供语音验收的中文片段。','[voice]猫猫，你好呀。今天也可以慢慢来。[/voice]','\n这段聊天没有调用收费语言模型；仅已配置的语音可能使用 ElevenLabs 额度。'];let n=0;
 return new Response(new ReadableStream({async pull(c){await new Promise(r=>setTimeout(r,650));if(init.signal?.aborted){c.close();return;}const data=n<pieces.length?{choices:[{delta:{content:pieces[n++]}}]}:{choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:50}};c.enqueue(new TextEncoder().encode('data: '+JSON.stringify(data)+'\n\n'));if(n>=pieces.length&&data.usage){c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));c.close();}}}),{headers:{'content-type':'text/event-stream'}});
};
const registry=new RuntimeRegistry().register('openai-compatible',()=>new OpenRouterRuntime({apiKey:'fictional-model-only',baseUrl:'https://fixture.example/v1',runtimeIdentity:'openai-compatible',fetchImpl:mockFetch}));
const config=loadConfig({NODE_ENV:'test',HOST:'127.0.0.1',PORT:String(cfg.backendPort),LOG_LEVEL:'silent',COOKIE_SECURE:'true',DATABASE_URL:'postgresql:///unused_test',AUTH_TOKEN:credentials.bootstrap,BOOTSTRAP_SECRET:credentials.bootstrap,SECRET_MASTER_KEY:credentials.master,YANLAN_ATTACHMENT_DIR:root+'/files',AVATAR_DATA_DIR:root+'/avatars',RATE_LIMIT_ENABLED:'true',AUTH_RATE_LIMIT_PER_MINUTE:'8',RATE_LIMIT_GLOBAL_PER_MIN:'300',RATE_LIMIT_GENERATIONS_PER_MIN:'3'});
const app=buildApp({config,db,logger:false,secretStore:secret,runtimeRegistry:registry,mcpServerFetch:async()=>{throw Error('External MCP disabled in acceptance');}});await app.ready();
let r=await app.inject({method:'POST',url:'/api/v1/auth/login',payload:{username:credentials.username,password:credentials.password}});
if(r.statusCode!==200){r=await app.inject({method:'POST',url:'/api/v1/auth/setup',headers:{authorization:'Bearer '+credentials.bootstrap},payload:{username:credentials.username,password:credentials.password}});if(r.statusCode!==201)throw Error('Isolated account setup failed');r=await app.inject({method:'POST',url:'/api/v1/auth/login',payload:{username:credentials.username,password:credentials.password}});}
if(r.statusCode!==200)throw Error('Isolated authentication failed');
const cookie=String(r.headers['set-cookie']).split(';')[0];
async function call(method,url,payload){const response=await app.inject({method,url:'/api/v1'+url,headers:{cookie},payload});if(response.statusCode>=400)throw Error('Fixture route failure: '+response.statusCode);return response.json();}
const agents=(await call('GET','/agents')).agents;
if(!agents.length){
 const p=(await call('POST','/provider-connections',{provider:'openai-compatible',name:'本地模拟聊天（不消耗模型额度）',base_url:'https://fixture.example/v1',api_key:'fictional-model-only'})).provider_connection;
 await call('POST',`/provider-connections/${p.id}/models/manual`,{model:'fictional-voice-stream',supports_tools:false,context_window_tokens:32768});
 const a=(await call('POST','/agents',{slug:'fictional-eleven-v4',name:'虚构语音验收伙伴'})).agent;
 await call('PUT',`/agents/${a.id}/runtime`,{runtime_type:'openai-compatible',provider_connection_id:p.id,model:'fictional-voice-stream',params:{},capabilities:{tools:false}});
 await call('PUT',`/agents/${a.id}/settings`,{memory:'off',tools:{}});await call('POST',`/agents/${a.id}/configuration/complete`,{});
 await call('POST','/conversations',{agent_id:a.id,title:'Eleven v4 中文验收（聊天模型为模拟）'});
}
await call('POST','/auth/logout',{});
// Normal app's test mode does not run paid queues. Start only this explicitly bounded TTS worker.
const connections=new ProviderConnectionSecretService(new ProviderConnectionRepository(db),secret);
const voice=new VoiceService(db,connections,root+'/files/voice',()=>{},{limits:{dailyChars:1800,maxSegments:1,concurrency:1}});voice.start();
await app.listen({host:'127.0.0.1',port:cfg.backendPort});
const front=makeConnectedServer({backendPort:cfg.backendPort});front.listen(cfg.frontendPort,'127.0.0.1');
await mkdir(root+'/private',{recursive:true,mode:0o700});
await writeFile(root+'/private/login.txt','仅用于隔离语音测试，勿填正式登录密码。\n账号：'+credentials.username+'\n密码：'+credentials.password+'\n语音Key沿用既有加密连接，保存在本实例独立测试库中。\n',{mode:0o600});
console.log('TTS v4 acceptance ready; fictional account; mock LLM; no installed voice credentials.');
for(const sig of ['SIGTERM','SIGINT'])process.once(sig,async()=>{await voice.close();front.closeAllConnections();await new Promise(r=>front.close(r));await app.close();await pool.end();process.exit(0);});
