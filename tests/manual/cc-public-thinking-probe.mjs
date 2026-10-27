/** Optional pinned-CLI compatibility probe. Local HTTP mock only; no real credentials/models. */
import http from 'node:http';
import{spawn}from'node:child_process';
import{mkdtemp,rm}from'node:fs/promises';
import{tmpdir}from'node:os';
import{join,isAbsolute}from'node:path';
import assert from'node:assert/strict';
import{publicThinkingExtraBody}from'../../dist/cc-worker/session.js';
const binary=process.env.CC_THINKING_TEST_BINARY;
assert(binary&&isAbsolute(binary),'Set explicit CC_THINKING_TEST_BINARY to the pinned CLI; never use real account configuration');
const observations=[];
const server=http.createServer((req,res)=>{let body='';req.on('data',v=>body+=v);req.on('end',()=>{
 try{const v=JSON.parse(body||'{}');if(req.url.includes('/messages')&&!req.url.includes('count_tokens'))observations.push({thinking:v.thinking,max_tokens:v.max_tokens,model:v.model});}catch{}
 res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'isolated local mock; no upstream call'}}));
});});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
try{for(const model of ['claude-opus-5-5','claude-sonnet-4-5-20250929']){
 const results=[];
 for(const enabled of [false,true]){
  const dir=await mkdtemp(join(tmpdir(),'yanlan-public-thinking-fixture-'));const start=observations.length;let child;
  try{
   const env={PATH:'/usr/bin:/bin',HOME:dir,CLAUDE_CONFIG_DIR:dir,ANTHROPIC_API_KEY:'fixture-only-not-a-real-key',ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
   if(enabled)env.CLAUDE_CODE_EXTRA_BODY=publicThinkingExtraBody(model);
   child=spawn(binary,['--print','--output-format','stream-json','--verbose','--include-partial-messages','--tools','','--permission-mode','dontAsk','--setting-sources','','--disable-slash-commands','--strict-mcp-config','--model',model,'Fictional local fixture.'],{cwd:dir,env,stdio:'ignore'});
   const timer=setTimeout(()=>child.kill('SIGKILL'),15000);await new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});clearTimeout(timer);
   const sent=observations.slice(start);assert(sent.length>0,'No actual CLI request observed');results.push(sent[0]);
  }finally{child?.kill('SIGKILL');await rm(dir,{recursive:true,force:true});}
 }
 const [before,after]=results;assert.equal(after.thinking.display,'summarized');assert.equal(after.thinking.type,before.thinking.type);assert.equal(after.thinking.budget_tokens,before.thinking.budget_tokens);assert.equal(after.max_tokens,before.max_tokens);assert.equal(after.model,before.model);
 console.log(JSON.stringify({model,display:after.thinking.display,mode_preserved:true,thinking_budget_preserved:true,output_limit_preserved:true,upstream_calls:0,identity:'fake API key; subscription unverified'}));
}}finally{server.close();}
