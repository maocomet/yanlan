(() => {
  const result = document.getElementById("result");
  const button = document.getElementById("copy");
  const lines = ["检查地址：" + location.origin, "时间：" + new Date().toISOString(),
    "浏览器：" + navigator.userAgent,
    "Service Worker 控制页面：" + (navigator.serviceWorker?.controller ? "是" : "否")];
  let active = 0;
  const show = () => { result.textContent = lines.join("\n") + (active ? "\n检查中…" : ""); };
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
    } catch (error) {
      lines.push(`${label}：${controller.signal.aborted ? "超过 10 秒，已超时" : "连接失败"}（${error.name || "network"}）`);
    } finally {clearTimeout(timer);active--;show();}
  }
  async function run() {
    await Promise.all([
      (async()=>{await probe("入口连接 1", "/healthz");await probe("入口连接 2", "/healthz");})(),
      (async()=>{await probe("后端连接 1", "/api/v1/auth/status");await probe("后端连接 2", "/api/v1/auth/status");})(),
      probe("前端脚本下载", "/live.js?rev=" + encodeURIComponent(document.body.dataset.revision)),
    ]);
    lines.push("检查完成。请把结果发给小喵；这里只测连接，不代表登录后的全部功能。");
    show();button.disabled=false;
  }
  button.addEventListener("click",async()=>{
    try {await navigator.clipboard.writeText(result.textContent);button.textContent="已复制";}
    catch {button.textContent="请长按上方文字复制";}
  });
  void run();
})();
