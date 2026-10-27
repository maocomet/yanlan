(() => {
  const output=document.getElementById("result"),button=document.getElementById("copy");
  const lines=["诊断版本：3（同时对比正式与备用入口）","时间："+new Date().toISOString(),"检查地址："+location.origin,"浏览器："+navigator.userAgent];
  const show=()=>{output.textContent=lines.join("\n");};
  function timing(url) {
    const e=performance.getEntriesByName(url).filter(e=>e.entryType==="resource").at(-1);
    if(!e)return "阶段数据未知";
    const ms=(end,start)=>Math.round(Math.max(0,end-start));
    return `协议 ${e.nextHopProtocol||"未知"}；DNS ${ms(e.domainLookupEnd,e.domainLookupStart)}ms；建连 ${ms(e.connectEnd,e.connectStart)}ms；等待首字节 ${e.requestStart&&e.responseStart?ms(e.responseStart,e.requestStart):"未知"}ms`;
  }
  async function probe(label,origin,round) {
    const id=Array.from(crypto.getRandomValues(new Uint8Array(12)),b=>b.toString(16).padStart(2,"0")).join("");
    const url=origin+"/connection-probe?id="+id;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000),started=performance.now();
    lines.push(`${label} ${round}：开始，ID ${id}`);show();
    try {
      const response=await fetch(url,{credentials:"omit",cache:"no-store",redirect:"error",signal:controller.signal});
      const data=await response.json();
      lines.push(`${label} ${round}：HTTP ${response.status}，${Math.round(performance.now()-started)}ms，服务端处理 ${Number.isFinite(data.server_ms)?data.server_ms:"未知"}ms，ID ${id}`);
      lines.push("  "+timing(url));
    }catch(error){
      lines.push(`${label} ${round}：${controller.signal.aborted?"超过10秒，已超时":"连接失败"}（${error.name||"network"}），ID ${id}`);
      lines.push("  "+timing(url));
    }finally{clearTimeout(timer);show();}
  }
  async function run() {
    await Promise.all([
      (async()=>{for(let i=1;i<=2;i++)await probe("正式入口","https://yanlan.maomao.im",i);})(),
      (async()=>{for(let i=1;i<=2;i++)await probe("备用入口","https://dish-fall-mixed-proc.trycloudflare.com",i);})(),
    ]);
    lines.push("检查完成。0可能是连接复用；未知不代表错误。请复制这份结果给小喵。只检查公开健康接口，不发送登录信息。");
    show();button.disabled=false;
  }
  button.addEventListener("click",async()=>{
    try{await navigator.clipboard.writeText(output.textContent);button.textContent="已复制";}
    catch{button.textContent="请长按上方文字复制";}
  });
  show();void run();
})();
