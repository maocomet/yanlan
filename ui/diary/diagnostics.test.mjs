import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import './diagnostics.js';
const { create, route, frames } = globalThis.YanlanDiagnosticsCore;
const gen = '11111111-1111-4111-8111-111111111111';
test('structured whitelist removes secrets, content, query, filenames and raw stacks from storage and exports', async () => {
 let saved;const d=create({storage:{load:()=>null,save:v=>{saved=v;}}});
 d.event('mcp.failed',{category:'mcp',severity:'error',generationId:gen,requestId:'req-7',path:'/api/v1/mcp-servers/PRIVATE/tools?token=SECRET',message:'PRIVATE_CHAT',body:'PRIVATE_BODY',authorization:'Bearer SECRET',code:'SECRET',frames:['live.js:12:3','SECRET'],stack:'SECRET'});
 await d.flush();const report=JSON.stringify(d.report('day'));
 for(const text of [saved,report]){assert.doesNotMatch(text,/SECRET|PRIVATE|Bearer|authorization|stack/);assert.match(text,/req-7/);assert.match(text,/live.js:12:3/);}
 assert.equal(route('/api/v1/attachments/PRIVATE/content?token=SECRET'),'/api/v1/attachments/:id/content');
 assert.equal(route('https://secret.example/path?token=SECRET'),'other');
 assert.deepEqual(frames({stack:'Error: PRIVATE\n at fn (https://secret/live.js:42:8?token=SECRET)'}),['live.js:42:8']);
});
test('HTTP failures and timeout preserve real outcome and unknown transport phase',async()=>{
 const d=create();for(const status of [401,403,429,500]){const t=d.begin('/mcp-servers/secret/tools','GET');d.end(t,{status,requestId:'req-1'});}
 const t=d.begin('/conversations/private/messages','POST');d.end(t,{failed:true,timeout:true});
 assert.equal(d.snapshot().events.filter(e=>e.severity==='error').length,5);
 assert.equal(d.snapshot().events.at(-1).category,'timeout');assert.equal(d.snapshot().events.at(-1).phase,'unknown');
 await d.flush();
});
test('generation, SSE recovery and MCP faults correlate by safe generation ID without event payloads',async()=>{
 const d=create();for(const kind of ['sse.connecting','sse.interrupted','sse.recovering','sse.recovered','mcp.failed','generation.failed'])d.event(kind,{generationId:gen,category:kind.startsWith('sse')?'sse':'generation',seq:4,severity:kind.endsWith('failed')?'error':'info',payload:{content:'PRIVATE'}});
 const r=d.report('fault');assert.equal(r.events.length,3);assert.equal(d.snapshot().reconnect,'已恢复事件读取');assert.doesNotMatch(JSON.stringify(r),/PRIVATE|payload/);await d.flush();
});
test('retry shares its actual request trace and generation acknowledgement links the earlier send',async()=>{
 const d=create();const first=d.begin('/conversations/private/generations','POST');d.end(first,{status:401});
 const retry=d.begin('/conversations/private/generations','POST',{retry:1,trace:first.trace});d.end(retry,{status:201,generationId:gen});
 assert.equal(new Set(d.snapshot().events.map(e=>e.trace)).size,1);assert.ok(d.snapshot().events.every(e=>e.generationId===gen));
 const read=d.begin('/generations/'+gen+'/events?after_seq=4');d.end(read,{failed:true});assert.equal(d.snapshot().events.at(-1).generationId,gen);await d.flush();
});
test('file errors record only endpoint shape; cancelled requests are not failures',async()=>{
 const d=create();d.event('file.failed',{category:'file',severity:'error',path:'/attachments/private-name/content',file:'PRIVATE'});
 const t=d.begin('/attachments','POST');d.end(t,{failed:true,cancelled:true});assert.equal(d.snapshot().events.length,1);assert.doesNotMatch(JSON.stringify(d.report('day')),/PRIVATE|private-name/);await d.flush();
});
test('seven day retention, event count, bytes and repeated global errors stay bounded',async()=>{
 let now=Date.now();const d=create({now:()=>now,uuid:randomUUID});
 for(let i=0;i<600;i++)d.event('request.failed',{trace:randomUUID(),category:'http',status:500,severity:'error'});
 assert.equal(d.snapshot().events.length,400);assert.ok(JSON.stringify(d.report('day')).length*2<256*1024);
 for(let i=0;i<100;i++)d.event('javascript.error',{category:'javascript',severity:'error'});
 assert.equal(d.snapshot().events.at(-1).count,100);now+=8*86400000;assert.equal(d.snapshot().events.length,0);await d.flush();
});
test('persistence survives restart, retains real last-success observation and clear serializes writes',async()=>{
 let saved=null;const store={load:()=>saved,save:async v=>{await new Promise(r=>setTimeout(r,5));saved=v;}};
 const a=create();await a.useStorage(store);a.event('javascript.error',{category:'javascript'});a.end(a.begin('/auth/status'),{status:200});await a.flush();
 const b=create();await b.useStorage(store);assert.equal(b.snapshot().events.length,1);assert.ok(b.snapshot().lastSuccess);b.clear();await b.flush();assert.deepEqual(JSON.parse(saved).events,[]);assert.equal(b.snapshot().lastSuccess,null);
});
test('failed storage never rejects or blocks observation, exports remain possible',async()=>{
 const d=create();await d.useStorage({load:()=>{throw Error('denied')},save:()=>{throw Error('quota')}});d.event('promise.rejected',{category:'javascript',severity:'error'});await d.flush();assert.equal(d.snapshot().persistence,'memory');assert.equal(d.report('fault').events.length,1);
});
test('corrupted imported logs cannot inject data or an obsolete schema; last-hour/day scopes work',async()=>{
 let now=Date.now();const d=create({now:()=>now});await d.useStorage({load:()=>JSON.stringify({version:1,events:[{kind:'javascript.error',id:'SECRET',time:now,secret:'PRIVATE',frames:['SECRET']}]}),save:()=>{}});
 assert.doesNotMatch(JSON.stringify(d.report('day')),/SECRET|PRIVATE/);now+=2*3600000;assert.equal(d.report('hour').events.length,0);assert.equal(d.report('day').events.length,1);await d.flush();
 const unknown=create();await unknown.useStorage({load:()=>'{"version":99,"events":[]}',save:()=>{}});assert.equal(unknown.snapshot().persistence,'memory');unknown.clear();await unknown.flush();
});

test('only errors persist, legacy success rows are removed, exact codes and ULIDs survive',async()=>{
 const d=create();for(const kind of ['request.started','request.completed','generation.completed','generation.aborted','file.delegated','network.online','network.offline'])d.event(kind,{severity:'info'});
 d.end(d.begin('/agents','POST'),{status:201});assert.equal(d.snapshot().events.length,0);assert.ok(d.snapshot().lastSuccess);
 d.end(d.begin('/agents/fixture','DELETE'),{status:500,code:'database_error',databaseCode:'23503',generationId:'01K8AGV2WD7AX3FP3HTRVJ67ME'});
 const e=d.snapshot().events[0];assert.equal(e.code,'database_error');assert.equal(e.databaseCode,'23503');assert.equal(e.source,'backend');assert.equal(e.generationId,'01K8AGV2WD7AX3FP3HTRVJ67ME');
 const x=create();await x.useStorage({load:()=>JSON.stringify({version:1,events:[{kind:'request.completed',time:Date.now(),severity:'info'},e]}),save:()=>{}});assert.equal(x.snapshot().events.length,1);
 x.importBackend([e]);assert.equal(x.snapshot().events.length,1);x.clear();x.importBackend([e]);assert.equal(x.snapshot().events.length,0);await d.flush();await x.flush();
});
test('specific safe reasons, original codes and build locations persist while arbitrary text is rejected',async()=>{
 const d=create(),release='a'.repeat(40);
 d.end(d.begin('/agents/PRIVATE/rotation','PUT'),{status:409,code:'invalid_state',requestId:'req-1',diagnostic:{version:1,reason:'rotation_memory_disabled',release,errorType:'AppError',frames:['src/rotation/service.ts:36:1','/home/PRIVATE/app.js:1:2'],originCodes:['invalid_state','SECRET'],message:'PRIVATE_CHAT'}});
 const e=d.report('day').events[0];assert.equal(e.path,'/api/v1/agents/:id/rotation');assert.match(e.summary,/尚未开启记忆/);assert.match(e.action,/伙伴→记忆/);assert.equal(e.diagnostic.release,release);assert.deepEqual(e.diagnostic.originCodes,['invalid_state']);assert.doesNotMatch(JSON.stringify(e),/PRIVATE|SECRET/);await d.flush();
});
test('backend import enriches the same failed request without duplicating it or losing correlation',async()=>{
 const d=create(),requestId='01K8AGV2WD7AX3FP3HTRVJ67ME';d.end(d.begin('/agents/PRIVATE/rotation','PUT'),{status:409,code:'invalid_state',requestId});
 const local=d.snapshot().events[0];d.importBackend([{...local,id:randomUUID(),diagnostic:{version:1,reason:'rotation_memory_disabled'}}]);assert.equal(d.snapshot().events.length,1);assert.equal(d.snapshot().events[0].id,local.id);assert.equal(d.snapshot().events[0].trace,local.trace);assert.match(d.report('fault').events[0].summary,/尚未开启记忆/);await d.flush();
});
test('known business guidance catalog stays in parity with backend static explanations',async()=>{
 const {readFile}=await import('node:fs/promises'),src=await readFile(new URL('../../src/errors/diagnostic.ts',import.meta.url),'utf8');
 for(const [reason,labels]of Object.entries(globalThis.YanlanDiagnosticsCore.reasonLabels)){assert.ok(src.includes(reason));for(const label of labels)assert.ok(src.includes(label));}
});
