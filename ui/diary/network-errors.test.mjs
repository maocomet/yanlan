import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

async function transport(fetch) {
  const deadlines=[];
  const window={addEventListener(){}};
  const ctx=vm.createContext({window,document:{body:{dataset:{}},addEventListener(){}},
    Headers,FormData,Response,URL,encodeURIComponent,console,setTimeout,clearTimeout,setInterval(){return 0;},
    AbortSignal:{timeout(ms){deadlines.push(ms);return AbortSignal.timeout(ms);}},
    MutationObserver:class{observe(){}},fetch,
  });
  vm.runInContext(await readFile('ui/diary/live.js','utf8'),ctx);
  return {api:window.YanlanDiaryLive.api,deadlines};
}

test('read timeouts, lost writes and interrupted bodies remain failures without automatic replay',async()=>{
  let mode='timeout',calls=0;
  const {api,deadlines}=await transport(async()=>{
    calls++;
    if(mode==='timeout')throw new DOMException('fictional timeout','TimeoutError');
    if(mode==='network')throw new TypeError('fictional network loss');
    if(mode==='body')return {status:200,ok:true,text:async()=>{throw new TypeError('fictional interrupted body');}};
    if(mode==='html')return new Response('<html>fictional gateway</html>',{status:200});
    if(mode==='http')return new Response('<html>fictional gateway</html>',{status:503});
    return new Response('{"saved":true}',{status:200});
  });
  await assert.rejects(api('/agents'),e=>e.code==='network_timeout' && !e.outcomeUnknown && /读取超时/.test(e.message));
  assert.equal(deadlines.at(-1),20000);
  mode='network';await assert.rejects(api('/agents/a/profile',{method:'PATCH',body:{system_prompt:'fictional'}}),e=>e.code==='network_interrupted' && e.outcomeUnknown && /不要重复提交/.test(e.message));
  assert.equal(deadlines.at(-1),30000);assert.equal(calls,2);
  mode='body';await assert.rejects(api('/agents/a/profile',{method:'PATCH',body:{}}),e=>e.code==='network_interrupted' && e.outcomeUnknown);
  assert.equal(calls,3,'interrupted write response is never automatically replayed');
  mode='html';await assert.rejects(api('/agents'),e=>e.code==='invalid_api_response');
  mode='http';await assert.rejects(api('/agents'),e=>e.status===503);
  mode='ok';assert.equal((await api('/agents')).saved,true);
});
