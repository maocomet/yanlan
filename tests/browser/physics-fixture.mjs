import http from 'node:http';
import {once} from 'node:events';
import {Readable} from 'node:stream';
import {chromium} from '@playwright/test';
const {makeConnectedServer,makeReviewServer}=await import(process.env.PHYSICS_SERVER || '../../ui/diary/serve.mjs');
// Test-only dependency on the adjacent UI Dev checkout at cadd14e.
import {createMock} from '../../../yanlan-ui-dev/mock/api.js';
import {readingPreviewSeed,mainConversation as cid,mainAgent as aid,memoryId,message} from '../../../yanlan-ui-dev/mock/fixtures.js';
export async function fixture(){
 let mock;
 const backend=http.createServer(async(req,res)=>{
  if(req.url==="/api/v1/android-push/unread")return res.end(JSON.stringify({conversations:[]}));
  const reply=await mock.request(new Request('http://localhost'+req.url,{headers:req.headers,method:req.method,...(!['GET','HEAD'].includes(req.method)&&{body:req,duplex:'half'})}));
  res.writeHead(reply.status,Object.fromEntries(reply.headers));
  if(reply.body) Readable.fromWeb(reply.body).on('error',()=>res.destroy()).pipe(res); else res.end();
 }).listen(0,'127.0.0.1');await once(backend,'listening');
 const web=(makeReviewServer || makeConnectedServer)({backendPort:backend.address().port}).listen(0,'127.0.0.1');await once(web,'listening');
 const browser=await chromium.launch({args:['--enable-unsafe-swiftshader','--enable-precise-memory-info']});
 const url='http://127.0.0.1:'+web.address().port;
 return {url,browser,get mock(){return mock},async close(){await browser.close();web.close();backend.close()},reset(n=6){
  const state=readingPreviewSeed();
  state.messages[cid]=Array.from({length:n},(_,i)=>message(cid,i%2?'assistant':'user','第'+i+'条测试正文',i+1,{context_epoch:Math.floor(i/50)}));
  for(let i=0;i<800;i++){const id=crypto.randomUUID();state.memories[aid][id]={...state.memories[aid][memoryId],id,title:'资料'+i}}
  const data=JSON.stringify({schema:1,state});
  mock=createMock({origin:'http://localhost',storage:{getItem:k=>k.endsWith('mock.v1')?data:null,setItem(){}}});
 }};
}
