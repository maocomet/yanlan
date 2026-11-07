import { afterEach, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExternalRuntimeAdapter } from '../src/external/adapter.js';
import { unixSocketFetch } from '../src/external/unix-fetch.js';
import { CcWorkerServer, selectCcPromptMessages, serializeCcInput } from '../src/cc-worker/server.js';
import { FakeCcRuntimeAdapter } from '../src/cc-worker/fake-adapter.js';
import { ClaudeCliAdapter } from '../src/cc-worker/cli-adapter.js';
import { CC_MAX_IMAGE_BYTES, CC_MAX_REQUEST_BYTES, ccMessageImages, validateCcImages } from '../src/cc-worker/input.js';
import type { NormalizedGenerateRequest } from '../src/runtime/types.js';
import { MIN_PNG } from './helpers/image-fixtures.js';

const image = { type:'image' as const, source:{type:'base64' as const,media_type:'image/png' as const,data:MIN_PNG.toString('base64')} };
const part = {type:'image' as const,attachmentId:'fictional-image',mimeType:'image/png',filename:'fictional.png',sha256:createHash('sha256').update(MIN_PNG).digest('hex'),sizeBytes:MIN_PNG.length,dataUrl:`data:image/png;base64,${image.source.data}`};
const request:NormalizedGenerateRequest={generationId:'01AAAAAAAAAAAAAAAAAAAAAAAA',conversationId:'01BBBBBBBBBBBBBBBBBBBBBBBB',agentId:'01CCCCCCCCCCCCCCCCCCCCCCCC',model:'claude-opus-5-5',systemPrompt:'fictional persona',params:{adapter:'claude-code',cc_session:{mode:'new'}},messages:[{messageId:'old',role:'user',content:'old diagram',parts:[part]},{messageId:'current',role:'user',content:'review',isTrigger:true,parts:[part,{type:'derived_text',source:'text_file',attachmentId:'fictional-text',processing_mode:'derived_text',text:'fictional HTML source <h1>cat</h1>'}]}]};
const roots:string[]=[];const servers:CcWorkerServer[]=[];
afterEach(async()=>{await Promise.all(servers.splice(0).map(server=>server.close()));for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});

it('establishes authenticated SSE before slow CLI initialization without inventing a started event',async()=>{
 const root=mkdtempSync(join(tmpdir(),'yanlan-cc-connect-'));roots.push(root);
 const fake=new FakeCcRuntimeAdapter([{type:'delay',ms:500},{type:'event',value:{type:'system',subtype:'init',session_id:'fictional-session'}},{type:'event',value:{type:'result',subtype:'success',is_error:false,result:'done'}},{type:'exit',code:0}]);
 const server=new CcWorkerServer({adapter:fake,serviceToken:'fictional-service-token',version:'fixture',dependencyReady:async()=>true});servers.push(server);const socket=join(root,'worker.sock');await server.listen(socket);
 const adapter=new ExternalRuntimeAdapter({baseUrl:'http+unix://'+encodeURIComponent(socket),serviceToken:'fictional-service-token',requestTimeoutMs:150,fetchImpl:unixSocketFetch});
 const events:string[]=[];const running=adapter.stream(structuredClone(request),{sink:async name=>{events.push(name);}});void running.catch(()=>undefined);
 await new Promise(resolve=>setTimeout(resolve,250));
 expect(fake.requests).toHaveLength(1);expect(events).not.toContain('generation.started');
 await expect(running).resolves.toMatchObject({status:'completed'});
});

it('replays an 18-image 27 MiB fictional history over the actual Unix transport',async()=>{
 const root=mkdtempSync(join(tmpdir(),'yanlan-cc-large-history-'));roots.push(root);
 const bytes=randomBytes(1536*1024);MIN_PNG.copy(bytes);const data=bytes.toString('base64');
 const largePart={...part,dataUrl:'data:image/png;base64,'+data,sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
 const fake=new FakeCcRuntimeAdapter([{type:'event',value:{type:'system',subtype:'init',session_id:'fictional-session'}},{type:'event',value:{type:'result',subtype:'success',is_error:false,result:'done'}},{type:'exit',code:0}]);
 const server=new CcWorkerServer({adapter:fake,serviceToken:'fictional-service-token',version:'fixture',dependencyReady:async()=>true});servers.push(server);const socket=join(root,'worker.sock');await server.listen(socket);
 const adapter=new ExternalRuntimeAdapter({baseUrl:'http+unix://'+encodeURIComponent(socket),serviceToken:'fictional-service-token',fetchImpl:unixSocketFetch});
 const input={...request,messages:Array.from({length:18},(_,i)=>({messageId:'fictional-'+i,role:'user' as const,content:'fictional history',parts:[largePart],isTrigger:i===17}))};
 const start=performance.now();const result=await adapter.stream(input,{sink:async()=>{}});
 expect(result.status).toBe('completed');expect(fake.requests[0]!.inputBlocks!.filter(b=>b.type==='image')).toHaveLength(18);
 console.info(JSON.stringify({fixture:'fictional-27MiB-unix-replay',elapsed_ms:Math.round(performance.now()-start)}));
},20_000);

it('validates bytes, MIME and frozen hash without accepting URL/path sources',()=>{
 expect(ccMessageImages(request.messages[0]!)).toEqual([image]);
 for(const bad of [{...part,sha256:'0'.repeat(64)},{...part,sizeBytes:999},{...part,dataUrl:'https://private.invalid/a.png'},{...part,mimeType:'image/jpeg'}])expect(()=>ccMessageImages({...request.messages[0]!,parts:[bad]})).toThrow();
 for(const source of [{type:'url',url:'file:///etc/passwd'},{type:'base64',media_type:'image/svg+xml',data:image.source.data},{...image.source,data:Buffer.from('not a PNG').toString('base64')},{...image.source,data:'####'}])expect(()=>validateCcImages([{type:'image',source}])).toThrow();
});
it('bounds per-file, aggregate bytes and count before invoking any model',()=>{
 expect(()=>validateCcImages(Array.from({length:21},()=>image))).toThrow('transport limit');
 const large=Buffer.alloc(CC_MAX_IMAGE_BYTES);MIN_PNG.copy(large);
 const block={...image,source:{...image.source,data:large.toString('base64')}};
 const accepted=Array.from({length:6},()=>block);
 expect(validateCcImages(accepted)).toHaveLength(6); // Exactly 30 MiB, above the former 15 MiB cap.
 expect(Buffer.byteLength(JSON.stringify({messages:[{content:'x'.repeat(2*1024*1024),images:accepted}]}))).toBeLessThan(CC_MAX_REQUEST_BYTES);
 expect(()=>validateCcImages([...accepted,image])).toThrow('transport limit');
 expect(()=>validateCcImages([{...image,source:{...image.source,data:block.source.data+'AAAA'}}])).toThrow('transport limit');
});
it.each(['new','resume','fork'] as const)('%s keeps message provenance, text file contents and only necessary image bytes',async mode=>{
 let wire:Record<string,unknown>|undefined;
 const adapter=new ExternalRuntimeAdapter({baseUrl:'https://worker.example',serviceToken:'fictional-service-token',fetchImpl:vi.fn(async(_url,init)=>{
   wire=JSON.parse(String(init?.body)) as Record<string,unknown>;
   return new Response('event: started\ndata: {"generation_id":"'+request.generationId+'"}\n\nevent: done\ndata: {"generation_id":"'+request.generationId+'","status":"completed","external_message_ids":[]}\n\n',{headers:{'content-type':'text/event-stream'}});
 })});
 const input=structuredClone(request);input.params={adapter:'claude-code',cc_session:mode==='new'?{mode}:{mode,sessionId:'fictional-parent'}};
 const events:unknown[]=[];
 await adapter.stream(input,{sink:async(type,payload)=>{events.push({type,payload});}});
 const messages=wire!.messages as Record<string,unknown>[];
 expect(messages[1]!.content).toContain('fictional HTML source');
 expect(messages[0]!.images).toEqual(mode==='new'?[image]:undefined);
 const selected=selectCcPromptMessages(messages,mode==='new'?{mode}:{mode,sessionId:'fictional-parent'});
 const blocks=serializeCcInput(selected)!;
 expect(blocks.filter(block=>block.type==='image')).toHaveLength(mode==='new'?2:1);
 expect(blocks[0]).toMatchObject({type:'text'});
 expect(JSON.stringify(events)).not.toContain(image.source.data);
 expect(input.messages).toEqual(request.messages); // Transport must not mutate frozen inputs.
});
it('does not expose binary bytes to unrelated external adapters',async()=>{
 let body='';const adapter=new ExternalRuntimeAdapter({baseUrl:'https://worker.example',serviceToken:'fixture',fetchImpl:vi.fn(async(_url,init)=>{body=String(init?.body);return Response.json({external_message_id:'x',content:'ok',usage:{},status:'completed'});})});
 await adapter.generate({...request,params:{}});expect(body).not.toContain(image.source.data);expect(body).toContain('[image:fictional.png]');
});
it('Worker enforces authentication and rejects malformed images before starting CLI',async()=>{
 const root=mkdtempSync(join(tmpdir(),'yanlan-cc-media-'));roots.push(root);
 const adapter=new FakeCcRuntimeAdapter([{type:'event',value:{type:'system',subtype:'init',session_id:'fictional-session'}},{type:'event',value:{type:'result',subtype:'success',is_error:false,result:'fictional result'}},{type:'exit',code:0}]);
 const server=new CcWorkerServer({adapter,serviceToken:'fictional-service-token',version:'fixture',dependencyReady:async()=>true});servers.push(server);const socket=join(root,'worker.sock');await server.listen(socket);
 const body={generation_id:request.generationId,conversation_id:request.conversationId,agent_id:request.agentId,params:{cc_session:{mode:'new'}},messages:[{role:'user',message_id:'current',is_trigger:true,content:'review',images:[image]}]};
 async function post(payload:unknown,auth=true){return new Promise<{status:number;body:string}>((resolve,reject)=>{const req=http.request({socketPath:socket,path:'/v1/generate',method:'POST',headers:auth?{Authorization:'Bearer fictional-service-token'}:{}},res=>{let text='';res.on('data',chunk=>{text+=String(chunk);});res.on('end',()=>resolve({status:res.statusCode!,body:text}));});req.on('error',reject);req.end(JSON.stringify(payload));});}
 expect((await post(body,false)).status).toBe(401);expect(adapter.requests).toHaveLength(0);
 const bad=await post({...body,messages:[{...body.messages[0],images:[{type:'image',source:{type:'url',url:'http://localhost/private'}}]}]});expect(bad.status).toBe(400);expect(bad.body).not.toContain('localhost');expect(adapter.requests).toHaveLength(0);
 const good=await post(body);expect(good.status).toBe(200);expect(good.body).toContain('event: done');expect(good.body).not.toContain(image.source.data);expect(adapter.requests[0]!.inputBlocks!.filter(block=>block.type==='image')).toEqual([image]);
});
it('writes real structured image blocks to CLI stdin while preserving restrictive permissions',async()=>{
 const root=mkdtempSync(join(tmpdir(),'yanlan-cc-stdin-'));roots.push(root);
 const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:vi.fn(()=>true)});
 let argv:string[]=[];const spawnImpl=((_bin:string,args:string[])=>{argv=args;return child;}) as unknown as typeof import('node:child_process').spawn;
 const cli=new ClaudeCliAdapter({binaryPath:join(root,'claude'),cwd:root,mcpConfigPath:join(root,'mcp.json'),privateTempDir:join(root,'tmp'),env:{PATH:root},spawnImpl});
 let stdin='';child.stdin.on('data',chunk=>{stdin+=String(chunk);});
 const handle=cli.run({generationId:request.generationId,agentId:request.agentId,prompt:'review',inputBlocks:[{type:'text',text:'review'},image],session:{mode:'new'}});
 expect(JSON.parse(stdin).message.content).toEqual([{type:'text',text:'review'},image]);expect(argv).toEqual(expect.arrayContaining(['--tools','','--setting-sources','','--strict-mcp-config']));expect(argv).not.toContain('Read');
 child.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'fictional-session'})+'\n');child.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'done'})+'\n');child.emit('close',0,null);
 await expect(handle.completion).resolves.toMatchObject({state:'completed'});
});
