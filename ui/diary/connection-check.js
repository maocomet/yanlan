(() => {
  const result = document.getElementById("result");
  const button = document.getElementById("copy");
  const lines = ["诊断版本：2（含协议与分阶段耗时）", "资源版本：" + document.body.dataset.revision,
    "检查地址：" + location.origin, "时间：" + new Date().toISOString(),
    "浏览器：" + navigator.userAgent,
    "Service Worker 控制页面：" + (navigator.serviceWorker?.controller ? "是" : "否")];
  let active = 0;
  const show = () => { result.textContent = lines.join("\n") + (active ? "\n检查中…" : ""); };
  function networkTiming(path) {
    const url = new URL(path, location.href).href;
    const entry = performance.getEntriesByName(url).filter(e=>e.entryType==="resource").at(-1);
    if (!entry) return "未取得传输阶段数据";
    const ms = (end,start) => Math.round(Math.max(0,end-start));
    return `协议 ${entry.nextHopProtocol || "未知"}；DNS ${ms(entry.domainLookupEnd,entry.domainLookupStart)}ms；建连 ${ms(entry.connectEnd,entry.connectStart)}ms；等待首字节 ${entry.requestStart && entry.responseStart ? ms(entry.responseStart,entry.requestStart) : "未知"}ms；下载 ${entry.responseStart ? ms(entry.responseEnd,entry.responseStart) : "未知"}ms`;
  }
  async function probe(label, path) {
    const start = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    active++; show();
    try {
      const response = await fetch(path, {signal:controller.signal, credentials:"omit", cache:"no-store", redirect:"error"});
      // Consume only these explicitly public resources, never authenticated API data.
      await response.arrayBuffer();
      const elapsed = Math.round(performance.now() - start);
      lines.push(`${label}：HTTP ${response.status}，${elapsed}ms${response.headers.get("cf-ray") ? "，Ray " + response.headers.get("cf-ray") : ""}`);
      lines.push("  " + networkTiming(path));
    } catch (error) {
      lines.push(`${label}：${controller.signal.aborted ? "超过 10 秒，已超时" : "连接失败"}（${error.name || "network"}）`);
      lines.push("  " + networkTiming(path));
    } finally {clearTimeout(timer);active--;show();}
  }
  async function run() {
    await Promise.all([
      (async()=>{await probe("入口连接 1", "/healthz");await probe("入口连接 2", "/healthz");})(),
      (async()=>{await probe("后端连接 1", "/api/v1/auth/status");await probe("后端连接 2", "/api/v1/auth/status");})(),
      probe("前端脚本下载", "/live.js?rev=" + encodeURIComponent(document.body.dataset.revision)),
    ]);
    lines.push("检查完成。建连/DNS 为 0 可能是连接复用；未知不代表错误。请把结果发给小喵；这里只测连接，不代表登录后的全部功能。");
    show();button.disabled=false;
  }
  button.addEventListener("click",async()=>{
    try {await navigator.clipboard.writeText(result.textContent);button.textContent="已复制";}
    catch {button.textContent="请长按上方文字复制";}
  });
  void run();
})();
