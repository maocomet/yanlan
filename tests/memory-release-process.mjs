// Actual dist entrypoint cutovers on the caller's brand-new fictional PG only.
import assert from 'node:assert/strict';import{spawn}from'node:child_process';import net from'node:net';import{mkdtemp,rm}from'node:fs/promises';import pg from'pg';
import{createDb}from'../dist/db/db.js';import{ActorRepository,ConversationRepository}from'../dist/repository/index.js';
const url=new URL(process.env.TEST_DATABASE_URL||'');assert.equal(url.hostname,'127.0.0.1');assert.equal(url.pathname,'/yanlan_memory_release_test');
const db=new pg.Pool({connectionString:url.href}),dir=await mkdtemp('/tmp/yanlan-entry-rehearsal-');
let child;const checks=[];const pass=x=>{checks.push(x);console.log('PASS '+x);};
const reserve=net.createServer();await new Promise(r=>reserve.listen(0,'127.0.0.1',r));const port=reserve.address().port;await new Promise(r=>reserve.close(r));const origin='http://127.0.0.1:'+port;
const appUrl=new URL(url);appUrl.username='fixture_app';const reader=new URL(url);reader.username='fixture_reader';const writer=new URL(url);writer.username='fixture_worker';
const env={PATH:process.env.PATH,HOME:dir,NODE_ENV:'production',HOST:'127.0.0.1',PORT:String(port),LOG_LEVEL:'silent',DATABASE_URL:appUrl.href,AUTH_TOKEN:'fictional-release-token',SECRET_MASTER_KEY:Buffer.alloc(32,9).toString('base64'),YANLAN_ATTACHMENT_DIR:dir+'/files',AVATAR_DATA_DIR:dir+'/avatars',MEMORY_CHECK_READER_DATABASE_URL:reader.href,MEMORY_CHECK_WORKER_DATABASE_URL:writer.href,YANLAN_READING_ENABLED:'false',ANDROID_PUSH_ENABLED:'false',YANLAN_TTS_ENABLED:'true'};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function stop(){if(child){const p=child;child=undefined;if(p.exitCode===null){p.kill('SIGTERM');await new Promise(r=>p.once('exit',r));}}}
async function boot(readonly){child=spawn(process.execPath,[readonly?'dist/server/read-only-entry.js':'dist/server/index.js'],{env,stdio:'ignore'});for(let i=0;i<100;i++){if(child.exitCode!==null)throw Error('fixture entrypoint exited');try{const r=await fetch(origin+'/healthz');if(r.ok)return;}catch{}await sleep(100);}throw Error('fixture entrypoint not healthy');}
let cookie='';async function api(path,{method='GET',body,expected=200}={}){const response=await fetch(origin+'/api/v1'+path,{method,headers:{origin,cookie,'content-type':'application/json',...(cookie?{}:{authorization:'Bearer fictional-release-token'})},body:body===undefined?undefined:JSON.stringify(body)});assert.equal(response.status,expected,method+' '+path);const text=await response.text();return text?JSON.parse(text):{};}
try{
 const actor=await new ActorRepository(createDb(db)).create({slug:'fictional-entry',name:'虚构发布演练伙伴'});const conv=await new ConversationRepository(createDb(db)).create({agentId:actor.id,title:'虚构保留对话'});
 await boot(false);assert.equal((await fetch(origin+'/readyz')).status,200);
 await api('/auth/setup',{method:'POST',body:{username:'fictional-entry-owner',password:'fictional-password-123!'},expected:201});
 const login=await fetch(origin+'/api/v1/auth/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({username:'fictional-entry-owner',password:'fictional-password-123!'})});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];
 await api('/agents/'+actor.id+'/settings',{method:'PUT',body:{memory:'managed',tools:{}}});
 const anchors=(await api('/agents/'+actor.id+'/memories/anchors')).memories;assert.equal(anchors.length,4);const card=anchors[0];
 await api('/agents/'+actor.id+'/memories/update',{method:'POST',body:{id:card.id,expected_version:card.version,content:'虚构升级后的正文'}});
 const before=(await api('/agents/'+actor.id+'/memories/'+card.id)).memory;
 await api('/agents/'+actor.id+'/memory-todos');await api('/agents/'+actor.id+'/memory-checks');
 pass('actual normal entrypoint with restricted application identity: ready, setup/login, four cards, CAS write, new todo/settings routes');
 await stop();await boot(true);
 assert.equal((await (await fetch(origin+'/healthz')).json()).mode,'read-only');
 assert.equal((await api('/agents/'+actor.id+'/memories/'+card.id)).memory.content,'虚构升级后的正文');
 await api('/agents/'+actor.id+'/memories/update',{method:'POST',body:{id:card.id,expected_version:before.version,content:'must-not-write'},expected:503});
 await api('/conversations/'+conv.id+'/generations',{method:'POST',body:{},expected:503});
 pass('actual process switch to compatible read-only entrypoint retains cookie/data and denies memory/model writes');
 await stop();await boot(false);
 await api('/agents/'+actor.id+'/memories/update',{method:'POST',body:{id:card.id,expected_version:before.version,content:'虚构再次升级后正文'}});
 const after=(await api('/agents/'+actor.id+'/memories/'+card.id)).memory;assert.equal(after.content,'虚构再次升级后正文');assert.equal(after.version,before.version+1);
 const consents=await db.query("SELECT count(*)::int n FROM memory_retrieval_config_v2 WHERE mode<>'off' OR consents<>'{}'::jsonb");assert.equal(consents.rows[0].n,0);assert.equal((await db.query('SELECT count(*)::int n FROM memory_check_config_v2 WHERE enabled')).rows[0].n,0);
 pass('actual normal -> read-only -> normal process cutover preserves post-upgrade writes, CAS and all new outbound defaults OFF');
}finally{await stop();await db.end();await rm(dir,{recursive:true,force:true});}
