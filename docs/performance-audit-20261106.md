# 檐岚 (Yanlan) 生产环境性能专项诊断报告

- **排查时间**: 2026-11-06
- **排查性质**: 全程只读性能审计（未修改任何业务代码、服务配置、生产数据库，未重启任何生产进程）
- **受保护服务核查**: `x-ui.service`, `xray-mihomo-compat.service`, `claude-p-gateway.service`, `claude-p-worker.service` 均保持原有运行状态，未受任何干扰。

---

## 一、 生产环境实际运行版本与代码分支核对

经系统级进程 (`systemctl`, `journalctl`, `/proc`)、部署落地目录 (`/opt/yanlan-v03`, `/opt/claude-p`) 与 Git 提交记录核对，确认当前生产各组件的实际运行版本如下（**注意：生产运行版本与 `origin/dev` 分支最新 commit `a383eb9` 不一致，当前生产运行的是 2026-11-02 部署的构建**）：

| 组件 | 运行服务 / 进程 | 实际部署路径 | 对应 Git Commit | 对应代码分支 | 版本说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **生产前端 (Web)** | `yanlan-paper-ui-review.service`<br>(PORT: 4526) | `/opt/yanlan-v03/frontend-releases/61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd` | `61b5bcf` | `origin/codex/yanlan-eleven-v4-tts`<br>`origin/codex/yanlan-dev-integration-20261102` | `serve.mjs` 承载，反代 `/api/v1` 至 4503 |
| **生产后端 (Backend)** | `yanlan-v03-preview.service`<br>(PORT: 4503) | `/opt/yanlan-v03/releases/61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd` | `61b5bcf` | 同上 | 后端 v0.3.0，接入 DB `yanlan_v03_preview_test` |
| **Android APK** | Preview 3 发布包 | `/home/codexdev/workspaces/yanlan-preview-verification/v3/app-preview-release.apk` | `52fc6f7` | `origin/codex/yanlan-preview3-joint-update`<br>(已同步至 `phase2`) | 包名 `im.maomao.yanlan.preview`，`versionCode=3`，`versionName="0.4.0-preview.3"` |
| **Claude Code Worker** | `yanlan-v03-worker-preview.service` | `/opt/yanlan-v03/releases/7a9088b4137334951a1e52a411d32d0115d2009c` | `7a9088b` | `origin/codex/yanlan-claudep-attachments` | 绑定 CLI `/opt/yanlan-v03/runtime/claude-2.1.280` (`v2.1.280`) |
| **Claude P 独立服务** | `claude-p-gateway.service`<br>`claude-p-worker.service` | `/opt/claude-p/releases/1c4f6ce-gateway-hotfix-20261010` | `1c4f6ce` | `gateway-hotfix-20261010` | 网关监听 127.0.0.1:4600，独立 Unix socket 通信 |

> [!IMPORTANT]
> 生产对外服务流量路径已确认：`https://yanlan.maomao.im` 经由 Cloudflare Tunnel (`cloudflared-yanlan-cc-staging.service`) 路由至本地 127.0.0.1:4526 前端服务 (`serve.mjs`)，前端服务将 `/api/v1/*` 代理到 127.0.0.1:4503 后端。

---

## 二、 性能瓶颈综合评估与影响程度排序

通过线上真实日志统计、数据库事件时序分析、网络与代理基准测试以及前端代码审计，当前系统的性能瓶颈按用户体感与系统损耗排序如下：

```mermaid
flowchart TD
    B1["<b>1. SSE 流式输出渲染风暴 (极严重)</b><br>每 token 触发 paint → 遍历 1400+ 消息 → DOM 全扫 → Markdown + DOMPurify + KaTeX 重复执行"]
    B2["<b>2. 聊天页面 loadChat 全量拉取 (严重)</b><br>单会话 1467 条消息 → 15 次 HTTP 串行分页 → 后端每次耗时 1.5s+"]
    B3["<b>3. Claude P 冷启动与 Session 恢复耗时 (中等)</b><br>每轮独立 spawn CLI + MCP Bridge 握手，固定消耗 2.0s ~ 4.4s"]
    B4["<b>4. 伙伴页面 loadResources 逐个串行与重复请求 (中等)</b><br>4 伙伴串行等待 + 重复 4 次请求全局 /function-models，共 35 个 HTTP 请求"]
    B5["<b>5. Cloudflare Tunnel 放大效应与代理短连接 (轻微)</b><br>本机反代仅 3~5ms，但跨洋 RTT 被前端数十次串行往返成倍放大"]

    B1 --> B2 --> B3 --> B4 --> B5
```

---

## 三、 专项排查实测数据与代码剖析

### 1. 伙伴页面 `loadResources` / `loadPartner` 串行与重复加载

#### 测量证据
- 生产环境现有 `active` 伙伴 4 个（克宝、测试专用、小清、opus5.5）。
- 加载伙伴页面时，总网络请求量为 **35 个 HTTP 请求**。
- 产生 4 轮严格的串行等待（第 1 个伙伴加载完成前，第 2 个伙伴不会发起请求）。

#### 具体代码位置
- `ui/diary/live.js#L404-L408`:
  ```javascript
  for (const p of state.partners) {
    // Independent reads: one network round trip rather than two per partner.
    // Keep partners sequential because the shared server catalog is populated here.
    await Promise.all([loadPartner(p.id), loadConversations(p.id)]);
  }
  ```
- `ui/diary/live.js#L419-L426`:
  ```javascript
  const [d, catalog, settings, links, avatar, functionModels] = await Promise.all([
    api(base),
    api(base + "/tool-catalog"),
    api(base + "/settings"),
    api(base + "/mcp-links"),
    api(base + "/avatar"),
    api("/function-models"), // 冗余点：全局配置在每个伙伴内部重复请求
  ]);
  ```

#### 瓶颈成因与影响
1. **串行阻塞**: `for (const p of state.partners)` 使用 `await` 导致每个伙伴必须等待上一位伙伴的所有 7 个接口返回。在跨洋延迟 150-200ms 下，仅串行网络往返就造成 **1.2s ~ 1.8s** 的页面卡顿。
2. **重复请求**: `/function-models`（用于记忆工具的模型选择）是全局接口，与伙伴 ID 无关，但写在 `loadPartner(id)` 内部，导致 4 个伙伴连续重复调用 4 次。

#### 最小优化方案
1. 将 `api("/function-models")` 提取到 `loadResources` 顶层 `Promise.all` 中，全局只请求 1 次。
2. 伙伴数据加载改为并行发起：`await Promise.all(state.partners.map(p => Promise.all([loadPartner(p.id), loadConversations(p.id)])))`，消除串行 RTT 阶梯等待。

---

### 2. 聊天页面 `loadChat` 多次请求、全量历史与高频耗时

#### 测量证据
- 当前活跃真实会话（`06GR72W3TZD1DCCX43JYMWSMXG`）在数据库中包含 **1,467 条历史消息**。
- 服务端真实访问日志显示，该会话每次拉取消息耗时稳定在 **1,245ms ~ 1,754ms**：
  ```json
  {"time":1793950667150,"req":{"method":"GET","url":"/api/v1/conversations/06GR72W3TZD1DCCX43JYMWSMXG/messages"},"responseTime":1694.20,"msg":"request completed"}
  {"time":1793950672085,"req":{"method":"GET","url":"/api/v1/conversations/06GR72W3TZD1DCCX43JYMWSMXG/messages"},"responseTime":1639.36,"msg":"request completed"}
  ```
- 前端 `all()` 分页逻辑以 `limit=100` 逐页请求，加载此会话必须发起 **15 次连续 HTTP 请求**，网络总耗时达到数秒。

#### 具体代码位置
- `ui/diary/live.js#L550-L557` (`loadChat` 触发 `all`):
  ```javascript
  async function loadChat(cid) {
    const rows = await all("/conversations/" + enc(cid) + "/messages", "messages");
    ...
    turn = await api("/conversations/" + enc(cid) + "/last-turn");
    recovery = await api("/conversations/" + enc(cid) + "/generation-state");
  ```
- `ui/diary/live.js#L213-L230` (`all` 分页实现):
  ```javascript
  do {
    const r = await api(path + (path.includes("?") ? "&" : "?") + "limit=100" + (cursor ? "&cursor=" + enc(cursor) : ""));
    out.push(...(r[key] || []));
    cursor = r.next_cursor || null;
  } while (cursor);
  ```
- `ui/diary/live.js#L2310-L2325` (每 5 秒的 Wakeup 轮询):
  ```javascript
  setInterval(async () => {
    ...
    const result = await api("/conversations/" + enc(cid) + "/messages?order=desc&limit=1");
    if (latest?.source_event?.kind === "wakeup_trigger" && latest.id !== c?.messages.at(-1)?.id) {
      await loadChat(cid);
    }
  }, 5000);
  ```
- `src/routes/message.ts#L306` 与 `src/repository/message.ts#L210-L230` (`usageForMessages` 查询):
  每次查询消息列表均触发重度 SQL，在 106,386 行的 `generation_message_link` 上执行反连接 (`NOT EXISTS`) 与排序。

#### 瓶颈成因与影响
1. **全量无分页渲染**: 无论会话多长，前端总是无条件下载整段历史，1,467 条消息导致产生 15 个串行网络往返，消耗大量移动端内存并阻塞界面。
2. **后端单次响应偏慢 (1.5s)**: 消息列表接口每次必须计算消息对应 generation 的实际 token usage，导致 DB CPU 占用与查询延迟。
3. **5 秒轮询加剧负担**: 虽然轮询传了 `limit=1`，但在高频轮询下持续占用后端连接池。

#### 最小优化方案
1. **按需拉取（首屏分页）**: `loadChat` 改为仅拉取最新 50 条消息展示，仅当用户向上滑动查看历史时才拉取上一页。
2. **请求合并**: 将首屏消息拉取、`/last-turn` 与 `/generation-state` 并行发出。
3. **后端只读轻量化**: 对于 `limit=1` 的轮询检查，可提供轻量接口或跳过重度 `usageForMessages` 聚合。

---

### 3. SSE 流式输出：渲染风暴与滑动掉帧

#### 测量证据
- 浏览器端渲染逻辑审计发现：流式输出期间每秒接收 30~50 次 `text.delta` 或 `reasoning.delta`。
- 每次事件接收**完全无防抖与节流**，立即同步触发 `ui.paint()`。

#### 具体代码位置
- `ui/diary/live.js#L1814-L1840` (`processEvent`):
  ```javascript
  if (["message.started", "text.delta", "reasoning.delta", "message.completed"].includes(event)) {
    ...
    ui.paint(f.cid); // 每一个 chunk 同步调用！
  }
  ```
- `prototypes/diary-v1/app.js#L2484-L2530` (`paint(cid)`):
  ```javascript
  paint(cid) {
    ...
    c.messages.forEach((m, index) => { // 遍历所有 1400+ 条消息！
      let article = [...list.querySelectorAll("article")].find(
        (a) => a.dataset.message === (m.id || `${c.id}-${index}`)
      );
      ...
      renderChatText(article.querySelector(".message-text"), m.text, true, ...);
      ...
    });
    if (chatFollow) list.scrollTop = list.scrollHeight;
  }
  ```
- `ui/paper-stream.js#L58-L69` (`YanlanPaperStream.render`):
  ```javascript
  function render(element, raw, animate = false) {
    ...
    const draft = document.createElement("div");
    if (window.YanlanRichText) window.YanlanRichText.renderInto(draft, source);
    reconcile(element, draft, animate);
    ...
  }
  ```
- `ui/richtext.js#L68-L80` (`YanlanRichText.renderInto`):
  每次调用均执行完整的：
  1. `getMarkdownRenderer().render(source)` (Markdown-it 全文解析)
  2. `DOMPurify.sanitize(...)` (全量安全标签过滤)
  3. `global.renderMathInElement(...)` (KaTeX 全局公式解析)
  4. `reconcile(...)` (逐节点 diff 与动态插入 `span.ink-arrival` 补间动画)

#### 瓶颈成因与影响
- **O(N) 消息全遍历**: 单次事件重绘竟然在 `forEach` 会话所有历史消息并执行 DOM 查询，在 1400+ 消息的长会话中，单次循环的 DOM 检索开销就足以卡顿。
- **重型解析器的高频空转**: 一个 token 仅有几个字符，却引起整段正文被 Markdown-it、DOMPurify、KaTeX 完整重新走一遍。
- **主线程持续阻塞**: CPU 长期处于 100% 满负荷，导致用户在流式输出期间滚动屏幕时发生严重掉帧（FPS 骤降至 10-20 FPS）。

#### 最小优化方案
1. **定向更新正在流式的消息**: `paint` 不应 `forEach` 整个 `c.messages`，直接根据当前正在输出的 `messageId` 定位末尾 `article` 进行更新。
2. **`requestAnimationFrame` 缓冲批处理**: 引入 50ms 节流窗口或 `requestAnimationFrame`，在多 chunk 高频到达时仅合并更新最新文本，将重绘频率控制在 15~20 次/秒内。
3. **KaTeX / DOMPurify 流式期间延迟**: 流式输出期间以快速文本/轻量 Markdown 呈现，待完整回复结束（`message.completed`）再进行全量 KaTeX 和公式美化渲染。

---

### 4. Claude P / Claude Code 端到端耗时测量与链路分段

#### 测量证据（基于生产真实历史日志与数据库毫秒级时序）
通过对数据库表 `generation`, `cc_generation_run`, `generation_event` 关联分析，取近期典型完成的会话采样测量：

| 阶段 | 典型耗时范围 | 均值 / 统计证据 | 耗时主要归属与性质 |
| :--- | :--- | :--- | :--- |
| **① 请求排队与 DB 写入** | 20ms ~ 50ms | 极快（<0.05s） | Fastify 请求解析、插入 generation 记录、锁检查 |
| **② CLI 进程启动与 Session 恢复** | 1.9s ~ 4.5s | **平均 2.87s**（1468 次 resume 统计实测） | **本地固定开销**：Worker 独立 `spawn` Claude CLI (`claude-2.1.280`)，加载 Node/Bun 运行时，生成系统提示词临时文件，启动 MCP Bridge 子进程握手，读取并恢复本地 session |
| **③ 上游网络传输与模型首字 (TTFT)** | 1.6s ~ 5.8s | **约 2.5s ~ 3.5s** | 经本地 `127.0.0.1:7890` 代理出境到达 Anthropic API，上游排队与模型首 Token 计算 |
| **④ 思考过程持续耗时 (Thinking)** | 0s ~ 89.3s | 无思考为 0s；深思考可达数十秒 | 仅在 Opus 5.5 / Sonnet 4.5 开启 thinking 时发生；期间向前端发送 `reasoning.delta`，前端显示折叠气泡 |
| **⑤ 正文首字出现 (Total to Text)** | 3.7s ~ 8.1s (常规)<br>最高 104.5s (深思考) | 中位数约 **5.5s** | 客户端从点击发送到屏幕渲染出第 1 个正文字符的总时长 |

典型代表生成详细时序对照：
- **生成 `06GTZHYFWED2C1P3R9H15EQ1YG` (Opus 5.5, 短思考)**:
  - `08:34:38.155`: Generation 创建
  - `08:34:42.592`: CLI 启动就绪，捕获 session (+4.44s)
  - `08:34:42.626`: 发送 `generation.started` (+4.47s)
  - `08:34:45.599`: 上游返回首 Token，发送 `message.started` (+7.44s)
  - `08:34:45.630`: 首个思考字符 `reasoning.delta` (+7.48s)
  - `08:34:46.271`: 思考完成，首个正文字符 `text.delta` (+8.12s)
  - `08:34:47.092`: 全部完成 `generation.completed` (+8.94s)
- **生成 `06GTZJ2T2N9XZ0V28A0B9Z8AHR` (Opus 5.5, 新会话深思考)**:
  - CLI 启动耗时: **9.52s**（新会话冷启动）
  - 上游首 Token: **5.75s**
  - 思考阶段: **89.33s**
  - 正文首字总耗时: **104.59s**

#### 瓶颈成因与推测边界
- **已实测事实**:
  Claude Code 架构下，每个交互 turn 都会全新启动一次完整的 Claude CLI CLI 二进制进程，并拉起 MCP Bridge。**这 2.0s ~ 3.0s 的 CLI 启动耗时属于进程架构带来的固定开销**，与会话历史长度关系较小（`new` 均值 3.42s，`resume` 均值 2.87s）。
- **无法测量部分标记**:
  由于 Anthropic 官方 CLI 为封装二进制，从 CLI 内部发起 HTTP POST 到其海外服务端的细分握手耗时无法在不侵入注入的前提下单独剥离，已将该段统一合并于“上游 TTFT（1.6s~5.8s）”。

#### 最小优化方案
1. 交互体验优化：前端在收到 `generation.started`（约 2.5s）时明确展示“正在唤醒助手…”，在 `reasoning.delta` 时展示动态思考占位符，避免用户在 5~8 秒内误认为页面无响应。
2. 保持会话生命周期内尽可能 `resume`，避免不必要地重建会话（`new` 平均耗时比 `resume` 慢约 0.55s）。

---

### 5. Cloudflare Tunnel 及本机前端代理耗时评估

#### 测量证据
1. **本机前端代理 `serve.mjs` (Port 4526 -> 4503)**:
   - 直连 4503（后端）：平均 3.07 ms (min 2.04 ms, max 4.06 ms)
   - 经 4526 代理（`serve.mjs`）：平均 8.15 ms (min 4.28 ms, max 16.44 ms)
   - **纯代理开销仅约 3 ~ 5 ms**，属于轻量转发。
2. **Cloudflare Tunnel (`cloudflared`)**:
   - 生产 metrics 监控实测已稳定转发 **224,527 个请求**，绑定边缘节点为西雅图机房 (`sea07/09/10/11`)。
   - 本机测试域名的回环延迟为 159 ms（DNS 22ms, TCP 25ms, TLS 95ms, TTFB 160ms）。

#### 瓶颈成因与影响
- **Tunnel 本身并非直接罪魁祸首**，其提供的跨国穿透和 TLS 终结耗时在合理范围内（150-200ms）。
- **核心问题在于乘数放大效应**：由于前端存在前述的“35 次串行伙伴加载”和“15 次串行消息分页”，单次 180ms 的 RTT 在几十次串行叠加后直接转化为 **3 ~ 6 秒的绝对延迟**。
- `serve.mjs` 未配置 Keep-Alive：反代向 4503 发起请求时使用的是 Node 默认的无状态连接，每次请求均新建 TCP，虽在 loopback 上开销仅数毫秒，但在并发增多时不必要地消耗套接字。

#### 最小优化方案
1. 在 `serve.mjs` 中为代理请求引入 `new http.Agent({ keepAlive: true, maxSockets: 50 })`，复用后端 Keep-Alive 连接。
2. 彻底解决前端串行请求问题，从源头消灭 Tunnel RTT 的多倍放大。

---

## 四、 结论与建议落地排期

本阶段为**只读排查**，未对生产环境产生任何修改或影响。基于上述已验证的实测数据，建议后续开发阶段按以下节奏最小改动推进：

1. **第一优先级（高收益、低风险）**:
   - 优化前端 `ui.paint()`：增加 `requestAnimationFrame` 缓冲，移除流式期间对全量 1400+ 消息的 `forEach` 检索，抑制 KaTeX 在打字机过程中的全量重绘。
2. **第二优先级（解决主会话卡死）**:
   - 重构 `loadChat`：将全量 15 次分页改为首屏仅拉取 50 条消息（`limit=50`），滚动按需加载历史；将会话初始化时的附属接口改为并行。
3. **第三优先级（加快冷启动导航）**:
   - 伙伴页面并行化：提取公共 `/function-models`，将 4 个伙伴的加载由串行 `for...of` 改为并行 `Promise.all`。
4. **第四优先级（长效架构观察）**:
   - 保持 Claude Code CLI 的进程隔离安全边界，针对 2.8s 的 CLI 启动开销提供明确的前端阶段性反馈状态。
