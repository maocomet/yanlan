import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import vm from 'node:vm';
const source=await fs.readFile(new URL('./live.js',import.meta.url),'utf8');
const start=source.indexOf('    if (a === "attach")'),end=source.indexOf('    if (a === "remove-file"',start);
// Only execute this actual handler; no unrelated browser suite or real upload.
const handler=source.slice(start,end);
assert.ok(start>0 && handler.includes('input.click()'));
test('Claude P paper UI opens the browser file picker and passes the chosen file to the existing upload flow',async()=>{
 let picker,uploaded;const input={type:'',click:()=>{picker=input;}};
 const run=vm.runInNewContext('(async()=>{'+handler+'})',{a:'attach',p:{_runtime:{runtime_type:'external'}},flows:new Map(),ui:{route:()=>({cid:'fixture'})},handled:f=>f(),window:{},document:{createElement:()=>input},uploadAttachment:async file=>{uploaded=file;},report:error=>{throw error;}});
 await run();assert.equal(picker,input);const file={name:'fictional.png'};input.files=[file];input.onchange();await Promise.resolve();assert.equal(uploaded,file);
});
test('Claude P Android uses the existing native file bridge without opening a second browser picker',async()=>{
 let uploaded;const file={name:'fictional.html'};
 const run=vm.runInNewContext('(async()=>{'+handler+'})',{a:'attach',p:{_runtime:{runtime_type:'external'}},flows:new Map(),ui:{route:()=>({cid:'fixture'})},handled:f=>f(),window:{YanlanNative:{file:async()=>file}},uploadAttachment:async value=>{uploaded=value;}});
 await run();assert.equal(uploaded,file);
});
