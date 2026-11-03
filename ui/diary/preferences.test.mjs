import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

test("background preferences preserve CAS through stripped headers and cannot lock navigation", async () => {
  let preferences={version:1,data:{diary_v1:{},external_setting:"keep"}};
  let release, reached, conflict=true, writes=0, failNetwork=false;
  const held=new Promise(r=>{release=r;});
  const started=new Promise(r=>{reached=r;});
  const versions=[];
  const storage=new Map();
  const response=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json"}});
  const window={addEventListener(){}};
  const document={body:{dataset:{}},visibilityState:"visible",addEventListener(){},querySelector(){return null;}};
  const context=vm.createContext({window,document,Headers,FormData,AbortSignal,Response,URL,encodeURIComponent,console,
    setInterval(){return 0;},setTimeout,clearTimeout,
    MutationObserver:class{observe(){}},
    sessionStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    fetch:async(path,opts)=>{
      if(path==="/api/v1/me/preferences") {
        if(opts.method==="PUT") {
          writes++;
          if(failNetwork) throw new TypeError("fictional lost write response");
          const body=JSON.parse(opts.body);
          assert.equal(body.merge,true);
          assert.ok(Number.isSafeInteger(body.version));
          versions.push(body.version);
          reached(); await held;
          if(conflict) {
            conflict=false;preferences.version++;
            return response({error:{code:"version_conflict"}},409);
          }
          assert.equal(body.version,preferences.version);
          preferences={version:preferences.version+1,data:{...preferences.data,diary_v1:{...preferences.data.diary_v1,...body.data.diary_v1}}};
        }
        return response({preferences});
      }
      assert.ok(!/generations/.test(path));
      return response({authenticated:true,agents:[],provider_connections:[],external_runtimes:[],mcp_servers:[],avatar_assets:[],avatar:null});
    },
  });
  vm.runInContext(await readFile("ui/diary/live.js","utf8"),context);
  const live=window.YanlanDiaryLive;
  await live.bootstrap();
  live.state.homeShortcut="settings";live.rememberUI();
  await started;
  let timer;
  try {
    await Promise.race([live.beforeNavigate("home",{}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("background write blocked navigation")),200);})]);
  } finally {clearTimeout(timer);release();}
  for(let i=0;i<30 && preferences.version!==3;i++) await new Promise(r=>setImmediate(r));
  assert.deepEqual(versions,[1,2]);
  assert.equal(writes,2);
  assert.equal(preferences.data.external_setting,"keep");
  assert.equal(preferences.data.diary_v1.homeShortcut,"settings");
  await live.beforeNavigate("home",{});
  failNetwork=true;
  live.state.homeShortcut="partners";live.rememberUI();
  for(let i=0;i<15;i++) await new Promise(r=>setImmediate(r));
  assert.equal(writes,3,"unknown write outcomes are not automatically replayed");
  await live.beforeNavigate("home",{});
  failNetwork=false;
  live.state.homeShortcut="chat";live.rememberUI();
  for(let i=0;i<30 && preferences.version!==4;i++) await new Promise(r=>setImmediate(r));
  assert.equal(preferences.data.diary_v1.homeShortcut,"chat","a rejected background write cannot poison subsequent saves");
});
