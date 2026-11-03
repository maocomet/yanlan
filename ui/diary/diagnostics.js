/* Local, opt-in export only. Never accept arbitrary text, URLs, headers or payloads. */
(() => {
  "use strict";
  const DAY = 86400000, LIMIT = 400, BYTES = 256 * 1024;
  const kinds = new Set(["rotation.failed","request.started", "request.completed", "request.failed", "network.online", "network.offline", "sse.connecting", "sse.connected", "sse.interrupted", "sse.recovering", "sse.recovered", "generation.completed", "generation.failed", "generation.aborted", "message.failed", "mcp.failed", "tool.failed", "file.failed", "file.delegated", "javascript.error", "promise.rejected"]);
  const errors = new Set(["rotation.failed","request.failed", "sse.interrupted", "generation.failed", "message.failed", "mcp.failed", "tool.failed", "file.failed", "javascript.error", "promise.rejected"]);
  const categories = new Set(["rotation","network", "timeout", "http", "generation", "message", "sse", "mcp", "tool", "file", "javascript", "cancelled", "observation"]);
  const codes = new Set(["maintenance_output_exhausted","maintenance_finish_missing","maintenance_skill_unread","model_output_exhausted","empty_response","tool_round_limit","authentication_error", "forbidden", "validation_error", "not_found", "conflict", "rate_limit", "provider_overloaded", "provider_error", "timeout", "stream_interrupted", "mcp_error", "tool_error", "search_error", "external_runtime_error", "database_error", "internal_error", "edit_window_expired", "invalid_state", "avatar_in_use", "provider_unconfigured", "payload_too_large", "generation_in_progress", "attachment_not_found", "attachment_in_use", "thumbnail_not_available", "range_not_satisfiable", "context_budget_exceeded", "unsupported_attachment", "attachment_processing", "attachment_invalid", "attachment_too_large", "attachment_integrity_error", "invalid_credentials", "account_setup_required", "account_already_exists", "session_invalid", "session_revoked", "device_not_found", "recovery_code_invalid", "version_conflict", "approval_not_found", "approval_conflict", "approval_expired", "approval_unavailable", "approval_target_unavailable", "approval_denied", "network_timeout", "network_interrupted", "invalid_api_response", "backend_unavailable", "javascript_error", "javascript_type_error", "javascript_reference_error", "javascript_syntax_error", "javascript_range_error", "promise_rejected", "resource_load_failed", "unknown_error", "read_only_mode"]);
  const reasonLabels={
    reading_text_encoding:["TXT 编码无法识别或文件已损坏","请转换为 UTF-8 后重新导入；原文件未被修改。"],
    reading_text_binary:["文件不是可读取的纯文本","请选择真正的 TXT 或 EPUB 文件，不要仅修改扩展名。"],
    rotation_memory_disabled:['这位伙伴尚未开启记忆系统','前往伙伴→记忆开启，再保存上下文轮换设置。'],
    rotation_conversation_invalid:['尚未绑定这位伙伴的有效对话','选择属于当前伙伴的对话并保存。'],
    rotation_skill_unavailable:['整理 Skill 不可用或未授权','安装并启用 Skill，授权给当前伙伴后重新选择。'],
    rotation_tools_disabled:['整理模型未配置或工具功能未开启','检查伙伴模型及其他设置中的工具开关。'],
    rotation_busy:['后台正在整理，暂时不能更换绑定','等待当前任务结束，或在记录中取消任务。'],
    rotation_binding_changed:['绑定设置已被更新','重新进入页面，核对绑定后再保存。'],
    rotation_auto_only:['上下文轮换已改为自动触发','保存绑定与 Skill 后开启自动轮换。'],
    rotation_attachment_unsupported:['整理模型不支持本周期中的附件','检查模型的实际附件能力；原聊天和周期仍保留。'],
    rotation_attachment_missing:['历史附件缺少可恢复的完整文本','保留原文件，检查附件处理状态；未执行轮换。'],
    rotation_context_exceeded:['完整整理输入超过安全上下文预算','检查模型的可信窗口设置；原历史和周期仍保留。']
  };
  const codeGuidance={
    invalid_state:['当前操作条件尚未满足，具体原因未提供','展开技术详情或导出这条错误，保留请求编号。'],
    database_error:['数据库操作失败','查看 SQLSTATE 和请求编号，供排查数据库状态或权限。'],
    external_runtime_error:['外部模型运行失败','查看技术详情；账号权限、连接或运行状态需要进一步核对。'],
    provider_error:['模型服务返回错误，具体原因未提供','保留请求编号和 Generation 编号；不会因此自动重试扣费。'],
    context_budget_exceeded:['本次输入超出安全上下文预算','检查模型窗口设置；这不代表已删除服务器历史。'],
    unsupported_attachment:['当前运行配置不支持此附件类型','检查模型实际能力和附件转换状态。'],
    model_output_exhausted:['模型输出额度不足，回复未完成','查看结束原因与输出用量，调整模型输出设置后再决定是否重试。'],
    empty_response:['模型没有返回可见回复','查看结束原因和思考用量；没有自动重新生成。'],
    tool_round_limit:['工具循环达到轮次上限','已经完成的工具结果会保留，请确认后再继续。'],
    network_timeout:['连接或读取超时，具体网络阶段未知','可检查网络后再查看服务端结果，避免重复发送。'],
    network_interrupted:['连接已中断，具体网络阶段未知','重新连接后先确认服务器是否已完成回复。'],
    javascript_type_error:['界面脚本发生类型错误','保留记录并查看前端文件位置。'],
    javascript_error:['界面脚本发生异常','保留记录并查看前端文件位置。']
  };
  function diagnostic(raw){
    if(!raw||raw.version!==1)return;
    const d={version:1};if(Object.hasOwn(reasonLabels,raw.reason))d.reason=raw.reason;
    if(/^[a-f0-9]{40}$/.test(raw.release||''))d.release=raw.release;
    if(['AppError','Error','TypeError','RangeError','SyntaxError','ReferenceError','AbortError','TimeoutError'].includes(raw.errorType))d.errorType=raw.errorType;
    if(Array.isArray(raw.frames))d.frames=raw.frames.filter(f=>typeof f==='string'&&/^(src|dist)\/[a-zA-Z0-9_/-]+\.(ts|js):[1-9][0-9]{0,6}:[1-9][0-9]{0,6}$/.test(f)&&!f.split('/').includes('..')).slice(0,6);
    if(Array.isArray(raw.originCodes))d.originCodes=raw.originCodes.filter(c=>codes.has(c)||['ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','EPIPE','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','model_not_found','context_length_exceeded','rate_limit_exceeded'].includes(c)||typeof c==='string'&&/^[0-9][0-9A-Z]{4}$/.test(c)).slice(0,3);
    return d;
  }
  const safeId = v => typeof v === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(v) ? v : typeof v === "string" && /^(?:[a-z]+[-_])?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v) || typeof v === "string" && /^req-[a-z0-9]{1,12}$/.test(v) ? v : undefined;
  function route(value) {
    // Whitelist *shapes*, never persist caller-controlled path segments or query strings.
    const p = String(value || "").split(/[?#]/)[0];
    if (p === "/healthz" || p === "/connection-probe") return p;
    const api = p.startsWith("/api/v1/") ? p.slice(7) : p;
    const parts = api.split("/").filter(Boolean);
    const roots = new Set(["rotation","wakeups","wakeup-runs", "memory-review", "skills", "auth", "me", "agents", "conversations", "generations", "attachments", "avatar-assets", "mcp-servers", "provider-connections", "external-runtimes", "tool-approvals", "sync", "devices"]);
    const words = new Set(["rotation","wakeups","wakeup-runs", "runs", "memory-review", "skills", "grants", "resources", "diagnostics", "errors", "approve", "reject", "cancel", "status", "session", "login", "logout", "refresh", "preferences", "usage", "runtime", "settings", "tool-catalog", "messages", "generations", "events", "stream", "abort", "retry", "content", "download", "tools", "test", "models", "bootstrap", "changes", "decision", "revisions", "activate", "memory", "memories", "people", "profile", "search", "append"]);
    if (!roots.has(parts[0])) return "other";
    return "/api/v1/" + parts.slice(0, 6).map((s, i) => i === 0 || words.has(s) ? s : ":id").join("/");
  }
  function frames(error) {
    return [...String(error?.stack || "").matchAll(/\b(live|app|native|resources|skills|memory|last-turn|diagnostics|rotation|splash|recall-panels|paper-stream|usage)\.js:(\d{1,7}):(\d{1,7})/g)].slice(0, 5).map(m => `${m[1]}.js:${m[2]}:${m[3]}`);
  }
  function create({ now = Date.now, storage = null, uuid = () => globalThis.crypto?.randomUUID?.() || "local-" + Math.random().toString(36).slice(2) } = {}) {
    let events = [], listeners = [], timer, persistence = storage ? "loading" : "memory", saving = Promise.resolve(), epoch = 0;
    let backendClearedAt = 0, backendErrorStorage = "unknown";
    let lastSuccess = null, lastResult = null, reconnect = "尚未观测", observationTime = null;
    const clean = raw => {
      if (!raw || !kinds.has(raw.kind) || !errors.has(raw.kind) || raw.cancelled) return null;
      const t = Number(raw.time);
      if (!Number.isFinite(t) || t < now() - 7 * DAY || t > now() + 60000) return null;
      const e = { id: typeof raw.id === "string" && /^(?:[a-f0-9-]{36}|local-[a-z0-9]{1,20})$/.test(raw.id) ? raw.id : uuid(), time: t, kind: raw.kind, category: categories.has(raw.category) ? raw.category : "observation", severity: "error", count: Math.min(9999, Math.max(1, Number(raw.count) || 1)) };
      for (const k of ["requestId", "generationId", "taskId", "trace"]) if (safeId(raw[k])) e[k] = raw[k];
      if (raw.path) e.path = route(raw.path);
      if (["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(raw.method)) e.method = raw.method;
      for (const k of ["duration", "seq", "retry"]) if (Number.isSafeInteger(raw[k]) && raw[k] >= 0) e[k] = Math.min(raw[k], 1e9);
      if (Number.isInteger(raw.status) && raw.status >= 100 && raw.status <= 599) e.status = raw.status;
      e.code = codes.has(raw.code) ? raw.code : raw.kind === "sse.interrupted" ? "stream_interrupted" : raw.kind === "javascript.error" ? "javascript_error" : raw.kind === "promise.rejected" ? "promise_rejected" : "unknown_error";
      const detail=diagnostic(raw.diagnostic);if(detail){e.diagnostic=detail;if(detail.reason){e.summary=reasonLabels[detail.reason][0];e.action=reasonLabels[detail.reason][1];}}
      if(!e.summary&&codeGuidance[e.code]){e.summary=codeGuidance[e.code][0];e.action=codeGuidance[e.code][1];}
      if(e.databaseCode==='42501'){e.summary='数据库角色权限不足';e.action='需要核对服务端表权限；请保留请求编号。';}
      e.source = raw.source === "backend" ? "backend" : "frontend";
      if (raw.code === "database_error" && typeof raw.databaseCode === "string" && /^[0-9A-Z]{5}$/.test(raw.databaseCode)) e.databaseCode = raw.databaseCode;
      if(raw.completion&&typeof raw.completion==='object'){
        const d=raw.completion,out={};
        out.finish_reason=d.finish_reason==null?null:['stop','length','tool_calls','content_filter','error','max_tokens','sensitive','model_context_window_exceeded','network_error','unknown'].includes(d.finish_reason)?d.finish_reason:'unknown';
        for(const key of ['output_limit','local_output_reserve','response_rounds','tool_batches_executed','tool_calls_executed','body_characters','reasoning_characters','output_tokens','reasoning_tokens'])out[key]=Number.isSafeInteger(d[key])&&d[key]>=0?d[key]:null;
        out.transport_completion=['done','finish_reason'].includes(d.transport_completion)?d.transport_completion:'unknown';e.completion=out;
      }
      if (raw.phase === "unknown") e.phase = "unknown";
      if (Array.isArray(raw.frames)) e.frames = raw.frames.filter(s => /^(live|app|native|resources|skills|memory|last-turn|diagnostics|rotation|splash|recall-panels|paper-stream|usage)\.js:\d{1,7}:\d{1,7}$/.test(s)).slice(0, 5);
      return e;
    };
    function trim() {
      events = events.filter(e => e.time >= now() - 7 * DAY).slice(-LIMIT);
      while (events.length && JSON.stringify(events).length * 2 > BYTES) events.shift();
    }
    function notify() { for (const fn of listeners) try { fn(); } catch { /* Diagnostics must never affect chat. */ } }
    function persist() {
      clearTimeout(timer);
      timer = setTimeout(() => { void flush(); }, 250);
    }
    async function flush() {
      clearTimeout(timer);trim();
      if (!storage) return;
      const adapter = storage, data = JSON.stringify({ version: 1, events, meta: { lastSuccess, lastResult, observationTime, backendClearedAt } });
      saving = saving.catch(() => {}).then(() => adapter.save(data)).then(() => { persistence = "saved"; }, () => { persistence = "memory"; });
      await saving;notify();
    }
    async function useStorage(adapter) {
      storage = adapter;const ticket = ++epoch;
      try {
        const raw = await adapter.load();
        if (ticket !== epoch) return;
        if (raw && raw.length > 512 * 1024) throw Error("bounds");
        const parsed = raw ? JSON.parse(raw) : { events: [] };
        if (parsed.version !== undefined && parsed.version !== 1) throw Error("version");
        if (!Array.isArray(parsed.events) || parsed.events.length > 2000) throw Error("bounds");
        const merged = [...parsed.events.map(clean).filter(Boolean), ...events];
        const meta = parsed.meta || {};
        if (Number.isFinite(meta.backendClearedAt) && meta.backendClearedAt<=now()) backendClearedAt=Math.max(backendClearedAt,meta.backendClearedAt);
        if (!observationTime && Number.isFinite(meta.observationTime) && meta.observationTime <= now() && meta.observationTime >= now()-7*DAY) { observationTime = meta.observationTime;lastSuccess = Number.isFinite(meta.lastSuccess) && meta.lastSuccess <= now() && meta.lastSuccess >= now()-7*DAY ? meta.lastSuccess : null;lastResult = /^(已收到完整响应|请求已取消|HTTP [1-5][0-9]{2}|连接或读取超时（阶段未知）|连接或读取失败（阶段未知）)$/.test(meta.lastResult) ? meta.lastResult : null; }
        events = [...new Map(merged.map(e => [e.id, e])).values()].sort((a, b) => a.time - b.time);trim();persistence = "saved";
      } catch { persistence = "memory"; }
      notify();persist();
    }
    function event(kind, fields = {}) {
      try {
        if (kind === "sse.recovering") reconnect = "正在找回原回复";
        if (kind === "sse.recovered") reconnect = "已恢复事件读取";
        if (kind === "sse.interrupted") reconnect = "回复连接中断";
        const e = clean({ ...fields, kind, time: now(), id: uuid() });if (!e) { notify();return; }
        // Coalesce only uncorrelated global errors; request/session timelines retain identities.
        const prior = events.at(-1);
        if (!e.trace && !e.generationId && prior && prior.kind === e.kind && prior.path === e.path && prior.code === e.code && prior.databaseCode === e.databaseCode && prior.status === e.status && prior.source === e.source && JSON.stringify(prior.frames) === JSON.stringify(e.frames) && JSON.stringify(prior.diagnostic) === JSON.stringify(e.diagnostic) && now() - prior.time < 10000) { prior.count = Math.min(9999, prior.count + 1);prior.time = now(); }
        else events.push(e);
        if (kind === "sse.recovering") reconnect = "正在找回原回复";
        if (kind === "sse.recovered") reconnect = "已恢复事件读取";
        if (kind === "sse.interrupted") reconnect = "回复连接中断";
        trim();notify();persist();return e;
      } catch { return undefined; }
    }
    function begin(path, method = "GET", options = {}) {
      const token = { path: route(path), method, trace: safeId(options.trace) || uuid(), time: now(), retry: options.retry || 0, generationId: safeId(options.generationId) || safeId(String(path).match(/\/generations\/([^/?]+)/)?.[1]), recorded: !["GET", "HEAD"].includes(method) };

      return token;
    }
    function end(token, fields = {}) {
      if (!token) return;
      const status = fields.status;
      const generationId = safeId(fields.generationId);if (generationId) { token.generationId = generationId;for (const e of events) if(e.trace === token.trace)e.generationId = generationId; }
      const bad = !!fields.failed || status >= 400;
      const cancelled = fields.cancelled;
      const category = cancelled ? "cancelled" : fields.timeout ? "timeout" : !status ? "network" : bad ? "http" : "observation";
      if (bad && !cancelled) event("request.failed", { ...token, ...fields, source: fields.source || (status >= 400 ? "backend" : "frontend"), code: fields.code || (fields.timeout ? "network_timeout" : !status ? "network_interrupted" : "unknown_error"), duration: Math.max(0, Math.round(now() - token.time)), category, severity: bad && !cancelled ? "error" : "info", phase: "unknown" });
      observationTime = now();lastResult = cancelled ? "请求已取消" : bad ? status ? "HTTP " + status : fields.timeout ? "连接或读取超时（阶段未知）" : "连接或读取失败（阶段未知）" : "已收到完整响应";
      if (!bad && !cancelled) lastSuccess = now();notify();persist();
    }
    function snapshot() { trim();return { events: events.map(e => ({ ...e })), backendErrorStorage, persistence, lastSuccess, lastResult, observationTime, reconnect, retentionDays: 7, limit: LIMIT }; }
    function report(range = "hour") {
      trim();let selected;
      if (range === "fault") {
        const last = [...events].reverse().find(e => e.severity === "error");
        selected = last ? events.filter(e => last.generationId ? e.generationId === last.generationId : last.trace ? e.trace === last.trace : e.id === last.id) : [];
      } else selected = events.filter(e => e.time >= now() - (range === "day" ? DAY : 3600000));
      return { format: "yanlan.diagnostics.v1", generatedAt: new Date(now()).toISOString(), range: ["fault", "hour", "day"].includes(range) ? range : "hour", notice: "仅记录实际错误，含本机观测与已鉴权服务端错误；连接故障阶段未知；不含聊天、文件、凭证或模型内容。", events: selected.map(clean).filter(Boolean) };
    }
    function importBackend(raw, storage) {
      if(["persistent","memory-only"].includes(storage))backendErrorStorage=storage;
      // Remote records pass the same privacy whitelist and never grow the local journal unbounded.
      if (!Array.isArray(raw)) return;
      const items=raw.slice(-400).map(clean).filter(e=>e && e.source === "backend" && e.time>backendClearedAt);
      for(const item of items){const prior=events.find(e=>e.id===item.id||item.requestId&&e.requestId===item.requestId&&e.kind===item.kind);if(prior)Object.assign(prior,{...item,id:prior.id,...(prior.trace?{trace:prior.trace}:{})});else events.push(item);}
      events.sort((a,b)=>a.time-b.time);trim();notify();persist();
    }
    function clear() { ++epoch;backendClearedAt=now();events = [];lastSuccess = null;lastResult = null;observationTime = null;reconnect = "尚未观测";notify();persist(); }
    if (storage) void useStorage(storage);
    return { event, begin, end, snapshot, report, clear, importBackend, useStorage, flush, subscribe(fn) { listeners.push(fn);return () => { listeners = listeners.filter(f => f !== fn); }; } };
  }
  globalThis.YanlanDiagnosticsCore = { create, route, frames, diagnostic, reasonLabels };
  if (typeof window === "undefined" || !window.document) return;
  const native = window.Capacitor?.isNativePlatform?.() || !!window.androidBridge;
  const core = create();
  if (!native) void core.useStorage({ load: () => localStorage.getItem("yanlan.diagnostics.v1"), save: value => localStorage.setItem("yanlan.diagnostics.v1", value) });
  const labels = { "rotation.failed":"上下文轮换失败", "request.started": "请求发出", "request.completed": "请求完成", "request.failed": "请求未完成", "network.online": "系统报告网络在线", "network.offline": "系统报告网络离线", "sse.connecting": "连接回复事件流", "sse.connected": "收到回复事件", "sse.interrupted": "事件流中断", "sse.recovering": "按原事件序号恢复", "sse.recovered": "已恢复事件读取", "generation.completed": "回复已结束", "generation.failed": "回复生成失败", "generation.aborted": "回复已停止", "message.failed": "消息提交未确认", "mcp.failed": "MCP 工具调用异常", "tool.failed": "其他或归属未核对的工具异常", "file.failed": "文件传输异常", "file.delegated": "附件交给浏览器打开（结果未知）", "javascript.error": "界面脚本异常", "promise.rejected": "未处理的异步异常" };
  const categoryNames = { rotation:"上下文轮换", network: "网络", timeout: "超时", http: "HTTP", generation: "生成", message: "发送", sse: "回复连接", mcp: "MCP 工具", tool: "其他工具", file: "文件", javascript: "界面", cancelled: "取消", observation: "观测" };
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const time = t => t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "尚无记录";
  let filter = "all", scope = "hour", renderTimer;
  const ranges = [["fault", "最近一次故障"], ["hour", "最近一小时"], ["day", "最近一天"]];
  function picker(kind, label, value, options) {
    const current = options.find(([key]) => key === value)?.[1];
    return `<section class="diag-picker"><button type="button" class="diag-picker-trigger" data-diag-picker="${kind}" aria-expanded="false" aria-controls="diag-${kind}-options"><span>${label}</span><span class="diag-picker-current">${esc(current)} <i aria-hidden="true">⌄</i></span></button><div class="diag-picker-body" id="diag-${kind}-options" aria-hidden="true" inert><div class="diag-picker-clip"><div class="diag-picker-options" role="group" aria-label="${label}选项">${options.map(([key, name]) => `<button type="button" data-diag-option="${kind}" data-value="${key}" aria-pressed="${key === value}"><span>${esc(name)}</span><span aria-hidden="true">${key === value ? "✓" : ""}</span></button>`).join("")}</div></div></div></section>`;
  }
  function closePickers(except) {
    document.querySelectorAll("[data-diag-picker]").forEach(button => {
      const open = button === except;
      button.setAttribute("aria-expanded", String(open));
      const panel = document.getElementById(button.getAttribute("aria-controls"));
      panel?.classList.toggle("is-open", open);
      if (panel) { panel.inert = !open;panel.setAttribute("aria-hidden", String(!open)); }
    });
  }
  function technical(e){
    const d=e.diagnostic;
    const lines=[`错误代码：${e.code}`,d?.reason?`具体原因代码：${d.reason}`:'具体原因：尚未采集',e.databaseCode?`SQLSTATE：${e.databaseCode}`:'',d?.errorType?`异常类型：${d.errorType}`:'',d?.release?`构建版本：${d.release}`:'构建版本：未知',...(d?.originCodes||[]).map(c=>'原始错误码：'+c),...(d?.frames||[]).map(f=>'出错位置：'+f),...(e.frames||[]).map(f=>'前端位置：'+f),e.requestId?'request_id: '+e.requestId:'',e.generationId?'generation_id: '+e.generationId:'',e.taskId?'task_id: '+e.taskId:''];
    return `<details class="diag-technical" data-diag-detail="${esc(e.id)}"><summary>技术详情</summary><pre>${esc(lines.filter(Boolean).join('\n'))}</pre></details>`;
  }
  function content() {
    const s = core.snapshot(), visible = s.events.filter(e => filter === "all" || e.category === filter).slice(-100).reverse();
    const groups = new Map();for (const e of visible) { const id = e.taskId || e.generationId || e.trace || e.id;if (!groups.has(id)) groups.set(id, []);groups.get(id).push(e); }
    const latest = [...s.events].reverse().find(e => e.severity === "error");
    return `<p class="diag-intro">给小屋留一页线索。只记真实报错，不记成功请求与对话内容。</p><section aria-label="运行状态" class="diag-status"><dl><div><dt>设备网络</dt><dd>${navigator.onLine ? "系统报告在线，服务需另行观测" : "系统报告离线"}</dd></div><div><dt>当前入口</dt><dd>${esc(window.YanlanNative ? window.YanlanNative.serviceOrigin || "原生后端入口尚未核对" : location.origin)}</dd></div><div><dt>最近连接结果</dt><dd>${esc(s.lastResult || "本次打开后尚未观测")}</dd></div><div><dt>最近成功连接</dt><dd>${time(s.lastSuccess)}</dd></div><div><dt>回复恢复</dt><dd>${esc(s.reconnect)}</dd></div><div><dt>服务端错误记录</dt><dd>${s.backendErrorStorage==="persistent"?"最近读取：记录已持久化":s.backendErrorStorage==="memory-only"?"暂存内存，持久化暂不可用":"尚未观测"}</dd></div><div><dt>本地记录</dt><dd>${s.persistence === "saved" ? "近期记录已保留" : "暂存内存，持久化尚未成功"} · 最多七天 / ${s.limit} 条</dd></div></dl></section><section aria-label="最近异常"><h2>最近的小插曲</h2><p>${latest ? `${esc(labels[latest.kind])} · ${time(latest.time)}` : "还没有记录到异常。没有记录不代表所有服务正常。"}</p></section><div class="diag-controls">${picker("filter", "分类", filter, [["all", "全部"], ...Object.entries(categoryNames)])}${picker("range", "导出时间范围", scope, ranges)}<div class="diag-control-actions"><button class="quiet" data-diag-export>导出报告 ↓</button><button class="quiet" data-diag-clear>清理本机记录</button></div></div><p role="status" data-diag-notice></p><h2>事件时间线 <small>${s.events.length} 条近期记录</small></h2><p class="fineprint">连接失败的 DNS / TCP / TLS 阶段：未知。不会自动重发消息或上传报告。</p><div class="diag-timeline">${[...groups].map(([id, list]) => `<details data-diag-group="${esc(id)}"><summary><span class="diag-dot ${list.some(e => e.severity === "error") ? "is-error" : ""}"></span>${esc(labels[list[0].kind])}<small>${time(list[0].time)} · ${list.length} 项</small></summary><ol>${list.sort((a,b) => a.time-b.time).map(e => `<li><strong>${esc(labels[e.kind])}</strong><time>${time(e.time)}</time><p>${esc([e.method,e.path,e.status ? "HTTP "+e.status : "",e.duration !== undefined ? e.duration+"ms" : "",e.seq !== undefined ? "序号 "+e.seq : "",e.retry !== undefined ? "重试 "+e.retry : "",e.count>1 ? "重复 "+e.count+" 次" : ""].filter(Boolean).join(" · "))}</p>${e.summary?`<p class="diag-reason">${esc(e.summary)}</p><p class="diag-advice">${esc(e.action)}</p>`:''}${`<small>${e.source === "backend" ? "后端" : "前端"} · 错误代码：${esc(e.code)}${e.databaseCode ? " · SQLSTATE "+esc(e.databaseCode) : ""}</small>`}${e.completion?`<small>结束原因：${esc(e.completion.finish_reason??'未知')} · 请求输出上限：${e.completion.output_limit??'未指定'} · 输出：${e.completion.output_tokens??'未知'} · 思考：${e.completion.reasoning_tokens??'未知'} · 模型轮次：${e.completion.response_rounds??'未知'}</small>`:''}${e.requestId ? `<small>request_id: ${esc(e.requestId)}</small>` : ""}${e.generationId ? `<small>generation_id: ${esc(e.generationId)}</small>` : ""}${technical(e)}</li>`).join("")}</ol></details>`).join("") || '<div class="diag-empty"><svg viewBox="0 0 64 64" aria-hidden="true"><path d="M16 8q17-2 32 1l1 46-34-1z M23 21h16 M23 30h12 M24 42l5 4 12-12"/></svg><p>纸页还是空的。发生过的线索会留在这里。</p></div>'}</div>`;
  }
  function repaint() {
    const el = document.querySelector(".diagnostics-root");if (!el) return;
    const open = [...el.querySelectorAll("details[data-diag-group][open]")].map(e => e.dataset.diagGroup);
    const detailOpen=[...el.querySelectorAll("[data-diag-detail][open]")].map(e=>e.dataset.diagDetail);
    // Keep the active accordion DOM, focus and scroll stable while observations arrive.
    const controls = el.querySelector(".diag-controls"), active = document.activeElement;
    const focusedControl = controls?.contains(active);
    const positions = [...(controls?.querySelectorAll(".diag-picker-options") || [])].map(list => [list, list.scrollTop]);
    el.innerHTML = content();
    if (controls) el.querySelector(".diag-controls")?.replaceWith(controls);
    el.querySelectorAll("details[data-diag-group]").forEach(d => { d.open = open.includes(d.dataset.diagGroup); });
    el.querySelectorAll("[data-diag-detail]").forEach(d=>{d.open=detailOpen.includes(d.dataset.diagDetail);});
    if (focusedControl) active.focus({ preventScroll: true });
    for (const [list, top] of positions) list.scrollTop = top;
  }
  core.subscribe(() => { clearTimeout(renderTimer);renderTimer = setTimeout(repaint, 100); });
  const api = { ...core, report(range) { const report=core.report(range);let entry="本地或未核对入口";try{const u=new URL(window.YanlanNative ? window.YanlanNative.serviceOrigin : location.origin);if(u.protocol==="https:" && /^(?:[a-z0-9-]+\.)?maomao\.im$/.test(u.hostname))entry=u.origin;}catch{}return {...report,client:{entry,deviceNetwork:navigator.onLine ? "系统报告在线，不能代表服务正常" : "系统报告离线"}}; }, page: () => `<main class="page quiet-page diagnostics-root">${content()}</main>`, stack: frames };
  window.YanlanDiagnostics = api;
  window.addEventListener("online", () => core.event("network.online", { category: "network" }));
  window.addEventListener("offline", () => core.event("network.offline", { category: "network" }));
  window.addEventListener("error", e => {
    if (e.error) core.event("javascript.error", { category: "javascript", severity: "error", code: ({TypeError:"javascript_type_error",ReferenceError:"javascript_reference_error",SyntaxError:"javascript_syntax_error",RangeError:"javascript_range_error"})[e.error.name] || "javascript_error", frames: frames(e.error) });
    else if (e.target?.tagName === "SCRIPT") core.event("javascript.error", { category:"javascript",severity:"error" });
    else if (e.target?.tagName === "IMG" && e.target.getAttribute("src")?.startsWith("/api/v1/")) core.event("file.failed", { category: "file", severity: "error", path: e.target.getAttribute("src") });
  }, true);
  window.addEventListener("unhandledrejection", e => core.event("promise.rejected", { category: "javascript", severity: "error", code:"promise_rejected", frames: frames(e.reason) }));
  window.addEventListener("pagehide", () => { void core.flush(); });
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    const picker = e.target.closest(".diag-picker");
    if (picker) { closePickers();picker.querySelector("[data-diag-picker]").focus();e.preventDefault(); }
  });
  document.addEventListener("click", async e => {
    const trigger = e.target.closest("[data-diag-picker]");
    if (trigger) { closePickers(trigger.getAttribute("aria-expanded") === "true" ? null : trigger);return; }
    const option = e.target.closest("[data-diag-option]");
    if (option) {
      const kind = option.dataset.diagOption, value = option.dataset.value;
      if (kind === "filter" && (value === "all" || Object.hasOwn(categoryNames, value))) filter = value;
      else if (kind === "range" && ranges.some(([key]) => key === value)) scope = value;
      else return;
      const container = option.closest(".diag-picker"), button = container.querySelector("[data-diag-picker]");
      container.querySelectorAll("[data-diag-option]").forEach(item => {
        const selected = item.dataset.value === value;item.setAttribute("aria-pressed", String(selected));item.lastElementChild.textContent = selected ? "✓" : "";
      });
      button.querySelector(".diag-picker-current").innerHTML = esc(option.firstElementChild.textContent) + ' <i aria-hidden="true">⌄</i>';
      closePickers();button.focus({ preventScroll: true });repaint();return;
    }
    if (!e.target.closest(".diag-picker")) closePickers();
    const fileLink = e.target.closest("a.live-attachment");if (fileLink) core.event("file.delegated", {category:"file",path:fileLink.getAttribute("href"),phase:"unknown"});
    if (e.target.closest("[data-diag-open]")) { const app=document.getElementById("app");if(app)app.innerHTML = '<header class="topbar"><a href="/">返回小屋</a><h1>诊断与反馈</h1></header>'+api.page(); }
    if (e.target.closest("[data-diag-clear]")) { if (window.confirm("只清理这台设备的诊断记录？不会删除聊天、记忆或云端数据。")) { core.clear();await core.flush(); } }
    if (!e.target.closest("[data-diag-export]")) return;
    try {
      const report = JSON.stringify(api.report(scope), null, 2);
      if (window.YanlanNative?.exportDiagnostics) await window.YanlanNative.exportDiagnostics(report);
      else { const url = URL.createObjectURL(new Blob([report], { type: "application/json" }));const a = document.createElement("a");a.href = url;a.download = "yanlan-diagnostics-"+new Date().toISOString().replace(/[:.]/g,"-")+".json";a.click();setTimeout(() => URL.revokeObjectURL(url), 60000); }
    } catch { const notice = document.querySelector("[data-diag-notice]");if (notice) notice.textContent = "导出未完成，记录仍保留在本机。"; }
  });
})();
