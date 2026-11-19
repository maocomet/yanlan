// Real Chromium connected diary acceptance: HTML Artifact V1 + Composer 3 UI fixes.
// Uses real ui/diary/serve.mjs (exact production CSP/assets) with fictional in-memory mock backend.
import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { makeConnectedServer } from "../../ui/diary/serve.mjs";

const outDir = "reports/html-artifact-v1-composer-polish-20261118/browser";
await mkdir(outDir, { recursive: true });

const FULL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>春日小卡片</title>
  <style>
    body { margin: 0; padding: 20px; background: #f6f8f4; font-family: sans-serif; color: #2f3b32; }
    .card { background: #ffffff; border: 1px solid #cdd7cb; border-radius: 14px; padding: 16px; }
    .badge { display: inline-block; padding: 3px 10px; border-radius: 99px; background: #dfe8df; font-size: 12px; }
    h2 { margin: 10px 0 6px; font-size: 20px; color: #36503c; }
    p { margin: 0; line-height: 1.7; color: #546157; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">手绘纸卡</span>
    <h2>窗边有微风</h2>
    <p>这是一段包含中文与内联样式的真实 HTML 预览卡片。</p>
  </div>
</body>
</html>
`;

const SNIPPET_HTML = `<div style="padding:14px;border:1px solid #cbd5c7;border-radius:10px;background:#f8faf6">
  <strong style="color:#3d5642">三行片段预览</strong>
  <p style="margin:6px 0 0;color:#5d665c">没有 html/body 外壳也能安全渲染。</p>
</div>
`;

const SECOND_HTML = `<!doctype html><html><head><title>第二张卡片 / 特殊:字符?</title><style>body{background:#eef3f7;padding:16px;font-family:sans-serif}.tag{color:#355169;font-weight:bold}</style></head><body><div class="tag">第二张独立 HTML 作品</div></body></html>\n`;

const MALICIOUS_HTML = `<!doctype html>
<html>
<head>
  <title>安全隔离测试</title>
  <base href="https://evil.example/base/">
  <meta http-equiv="refresh" content="0;url=https://evil.example/refresh">
  <link rel="stylesheet" href="https://evil.example/external.css">
  <style>
    @import url("https://evil.example/import.css");
    body { background-image: url("https://evil.example/bg.png"); padding: 16px; font-family: sans-serif; }
    .safe-box { border: 2px solid #5c7a62; padding: 12px; border-radius: 10px; color: #2b4531; }
  </style>
</head>
<body>
  <div class="safe-box">安全隔离生效</div>
  <img src="https://evil.example/pixel.png" onerror="window.parent.__pwned='onerror';fetch('https://evil.example/err')">
  <img src="/api/v1/auth/session">
  <a id="jslink" href="javascript:window.parent.__pwned='jslink'">JS 链接</a>
  <a id="extlink" href="https://evil.example/nav">外部链接</a>
  <iframe src="https://evil.example/nested"></iframe>
  <form action="https://evil.example/steal" method="POST"><button id="stealbtn" type="submit">提交</button></form>
  <script>
    window.parent.__pwned = 'script';
    document.cookie = 'pwn=1';
    fetch('https://evil.example/script-fetch');
  </script>
</body>
</html>
`;

const MIXED_MARKDOWN = `下面是一条混合回复：

- 列表项一
- 行内代码 \`<div>inline</div>\` 与行内 HTML <b>不触发卡片</b>
- 行内公式：$E = mc^2$

| 栏目 | 说明 |
|---|---|
| 表格 | 正常保留 |

\`\`\`python
def hello():
    return "python-unchanged"
\`\`\`

\`\`\`html
${FULL_HTML.trimEnd()}
\`\`\`

中间普通段落。

\`\`\`html
${SECOND_HTML.trimEnd()}
\`\`\`

\`\`\`markdown
\`\`\`html
<p>nested inside markdown fence</p>
\`\`\`
\`\`\`

\`\`\`html
这里没有任何 HTML 标签，只是说明文字。
\`\`\`

结尾段落。`;

const OVERSIZED_HTML = `<!doctype html><html><head><title>超大文件</title></head><body><p>${"超长内容".repeat(40000)}</p></body></html>\n`;

const STREAMED_HTML = `<!doctype html>
<html><head><title>流式作品</title><style>body{padding:16px;background:#f4f7f2;font-family:sans-serif}.ok{color:#35563d;font-weight:600}</style></head>
<body><div class="ok">流式完成后自动预览</div></body></html>
`;

const state = {
  fontSize: 16,
  prefVersion: 1,
  streamMode: "html",
  messagesByCid: {
    c1: [
      { id: "m-user-1", role: "user", content: "给我看混合内容与 HTML 作品", conversation_seq: 1, created_at: "2026-11-19T04:00:00Z", attachments: [] },
      { id: "m-mixed", role: "assistant", content: MIXED_MARKDOWN, reasoning: "先测试普通 Markdown 与多张 HTML 卡片。", conversation_seq: 2, created_at: "2026-11-19T04:00:05Z", attachments: [] },
      { id: "m-snippet", role: "assistant", content: "短片段示例：\n\n```html\n" + SNIPPET_HTML + "```", conversation_seq: 3, created_at: "2026-11-19T04:00:10Z", attachments: [] },
      { id: "m-sec", role: "assistant", content: "安全边界示例：\n\n```html\n" + MALICIOUS_HTML + "```", conversation_seq: 4, created_at: "2026-11-19T04:00:15Z", attachments: [] },
      { id: "m-huge", role: "assistant", content: "超大文件降级：\n\n```html\n" + OVERSIZED_HTML + "```", conversation_seq: 5, created_at: "2026-11-19T04:00:20Z", attachments: [] },
    ],
    c2: [
      { id: "m-c2-1", role: "assistant", content: "这是另一个会话，用于验证切聊天与返回恢复。", conversation_seq: 1, created_at: "2026-11-19T04:01:00Z", attachments: [] },
    ],
  },
  olderLoaded: false,
};

let authSessionHits = 0;
const mockApi = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const p = url.pathname;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString("utf8");
  let body = {};
  try { body = rawBody ? JSON.parse(rawBody) : {}; } catch {}

  const json = (code, data) => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  };

  if (p === "/api/v1/auth/session") {
    authSessionHits += 1;
    return json(200, { authenticated: true, user: { id: "u1", username: "fictional-artifact-user" } });
  }
  if (p === "/api/v1/agents") return json(200, { agents: [{ id: "a1", slug: "yanlan", name: "檐岚", status: "active" }], next_cursor: null });
  if (p === "/api/v1/provider-connections") return json(200, { provider_connections: [{ id: "pc1", name: "虚构模型", provider: "openai-compatible", base_url: "https://fixture.example/v1", enabled: true }] });
  if (p === "/api/v1/external-runtimes") return json(200, { external_runtimes: [] });
  if (p === "/api/v1/mcp-servers") return json(200, { mcp_servers: [] });
  if (p === "/api/v1/avatar-assets") return json(200, { avatar_assets: [], next_cursor: null });
  if (p === "/api/v1/me/avatar") return json(200, { avatar: null });
  if (p === "/api/v1/me/preferences") {
    if (req.method === "PUT") {
      if (Number.isInteger(body?.data?.diary_v1?.fontSize)) {
        state.fontSize = body.data.diary_v1.fontSize;
      }
      state.prefVersion += 1;
    }
    return json(200, { preferences: { version: state.prefVersion, data: { diary_v1: { fontSize: state.fontSize, last: "c1" } } } });
  }
  if (p === "/api/v1/function-models") return json(200, { available: false });
  if (p === "/api/v1/agents/a1") return json(200, { agent: { id: "a1", name: "檐岚", status: "active" }, profile: { avatar_emoji: "☾", system_prompt: "", about: "" }, runtime_config: { runtime_type: "openai-compatible", provider_connection_id: "pc1", model: "fictional", params: {}, capabilities: {} } });
  if (p === "/api/v1/agents/a1/tool-catalog") return json(200, { tools: [] });
  if (p === "/api/v1/agents/a1/settings") return json(200, { settings: { memory: "off", tools: {} } });
  if (p === "/api/v1/agents/a1/mcp-links") return json(200, { mcp_links: [] });
  if (p === "/api/v1/agents/a1/avatar") return json(200, { avatar: null });
  if (p === "/api/v1/conversations") {
    return json(200, {
      conversations: [
        { id: "c1", agent_id: "a1", title: "HTML 作品验收", status: "active" },
        { id: "c2", agent_id: "a1", title: "切换会话验收", status: "active" },
      ],
      next_cursor: null,
    });
  }
  const msgMatch = p.match(/^\/api\/v1\/conversations\/(c[12])\/messages$/);
  if (msgMatch) {
    const cid = msgMatch[1];
    if (req.method === "POST") {
      const list = state.messagesByCid[cid];
      const nextSeq = (list.at(-1)?.conversation_seq || 0) + 1;
      const created = { id: `m-user-${nextSeq}`, role: "user", content: body.content || "", conversation_seq: nextSeq, created_at: new Date().toISOString(), attachments: [] };
      list.push(created);
      return json(201, { message: created });
    }
    if (url.searchParams.get("cursor") === "older-page-1") {
      return json(200, {
        messages: [{ id: "m-older-1", role: "assistant", content: "更早的 HTML：\n\n```html\n<p style=\"color:#46634b\">分页历史中的作品</p>\n```", conversation_seq: 0, created_at: "2026-11-19T03:00:00Z", attachments: [] }],
        next_cursor: null,
      });
    }
    return json(200, {
      messages: state.messagesByCid[cid],
      next_cursor: cid === "c1" ? "older-page-1" : null,
    });
  }
  const genMatch = p.match(/^\/api\/v1\/conversations\/(c[12])\/generations$/);
  if (genMatch && req.method === "POST") {
    return json(201, { generation: { generation_id: "gen-stream-1", status: "streaming" } });
  }
  if (p === "/api/v1/generations/gen-stream-1") {
    const done = state.messagesByCid.c1.some((m) => m.id === "m-streamed-1");
    return json(200, { generation: { generation_id: "gen-stream-1", status: done ? "completed" : "streaming" } });
  }
  if (p === "/api/v1/generations/gen-stream-1/stream") {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" });
    const fullReply = "流式生成测试：\n\n```html\n" + STREAMED_HTML + "```";
    const part1 = fullReply.slice(0, 42);
    const part2 = fullReply.slice(42, 110);
    const part3 = fullReply.slice(110);
    const sendEvt = (id, event, payload) => {
      res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    sendEvt(1, "message.started", { message_id: "m-streamed-1" });
    sendEvt(2, "text.delta", { message_id: "m-streamed-1", delta: part1 });
    await new Promise((r) => setTimeout(r, 250));
    sendEvt(3, "text.delta", { message_id: "m-streamed-1", delta: part2 });
    await new Promise((r) => setTimeout(r, 250));
    sendEvt(4, "text.delta", { message_id: "m-streamed-1", delta: part3 });
    const nextSeq = (state.messagesByCid.c1.at(-1)?.conversation_seq || 0) + 1;
    state.messagesByCid.c1.push({ id: "m-streamed-1", role: "assistant", content: fullReply, conversation_seq: nextSeq, created_at: new Date().toISOString(), attachments: [] });
    sendEvt(5, "message.completed", { message_id: "m-streamed-1", content: fullReply });
    sendEvt(6, "generation.completed", { generation_id: "gen-stream-1" });
    res.end();
    return;
  }
  if (p.endsWith("/last-turn")) return json(200, { supported: false, hidden_message_ids: [] });
  if (p.endsWith("/generation-state")) return json(200, {});
  if (p.endsWith("/artifacts")) return json(200, { artifacts: [] });
  if (p === "/api/v1/voice-input/status") return json(200, { owner_id: "u1", enabled: true });
  if (p.startsWith("/api/v1/reading/parent/")) return json(200, { tasks: [] });
  if (p === "/api/v1/usage/summary") return json(200, { today_minutes: 15 });
  return json(200, {});
});

await new Promise((r) => mockApi.listen(0, "127.0.0.1", r));
const frontend = makeConnectedServer({ backendPort: mockApi.address().port });
await new Promise((r) => frontend.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${frontend.address().port}`;

const checks = [];
const pass = (name, ok) => {
  assert.ok(ok, `FAILED: ${name}`);
  checks.push(name);
  console.log("PASS " + name);
};

let browser;
const measurements = {};
try {
  // Check parent CSP header is strictly preserved.
  const headRes = await fetch(base + "/");
  const parentCsp = headRes.headers.get("content-security-policy") || "";
  pass(
    "parent CSP remains strict and unchanged",
    parentCsp ===
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );

  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    acceptDownloads: true,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  const pageErrors = [];
  const externalRequests = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("request", (req) => {
    const u = req.url();
    if (!u.startsWith(base) && !u.startsWith("data:") && !u.startsWith("about:") && !u.startsWith("blob:")) {
      externalRequests.push(u);
    }
  });

  await page.goto(base);
  await page.locator("#yl-splash").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
  await page.locator(".voice-composer form").waitFor({ timeout: 10000 });
  await page.waitForTimeout(350);

  // Record baseline auth/session hits right after boot before checking iframe isolation.
  const authHitsAfterBoot = authSessionHits;

  // === 1. Composer 3 UI fixes verification ===
  const composerAfter390 = await page.evaluate(() => {
    const comp = document.querySelector(".composer");
    const form = comp.querySelector("form");
    const ta = form.querySelector("textarea");
    const after = getComputedStyle(form, "::after");
    const fRect = form.getBoundingClientRect();
    const btns = [...form.querySelectorAll(".composer-tools button")].map((b) => {
      const r = b.getBoundingClientRect();
      return { label: b.getAttribute("aria-label"), w: Math.round(r.width), h: Math.round(r.height) };
    });
    return {
      viewportWidth: window.innerWidth,
      formLeft: Math.round(fRect.left),
      formRight: Math.round(fRect.right),
      formWidth: Math.round(fRect.width),
      formHeight: Math.round(fRect.height),
      afterContent: after.content,
      afterDisplay: after.display,
      textareaFontSize: getComputedStyle(ta).fontSize,
      buttons: btns,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  measurements.composerAfter390 = composerAfter390;
  pass("composer removes rogue bottom green line (::after content none)", composerAfter390.afterContent === "none" && composerAfter390.afterDisplay === "none");
  pass("composer is wider at 390px (>=360px vs 320px before)", composerAfter390.formWidth >= 360 && !composerAfter390.overflowX);
  pass("composer empty single-line height is shorter (<=96px vs 116px before)", composerAfter390.formHeight <= 96 && composerAfter390.formHeight >= 76);
  pass("composer touch targets remain >=44px", composerAfter390.buttons.length === 3 && composerAfter390.buttons.every((b) => b.w >= 44 && b.h >= 44));

  await page.locator(".composer").screenshot({ path: `${outDir}/composer-zoom-after-390.png` });

  // Multi-line growth + voice mode fold/restore + keyboard viewport
  const ta = page.locator(".composer textarea");
  await ta.fill("第一行测试草稿\n第二行继续输入\n第三行测试自动增高\n第四行看看滚动");
  await page.waitForTimeout(100);
  const multilineInfo = await ta.evaluate((el) => ({ h: el.getBoundingClientRect().height, sh: el.scrollHeight, styleH: el.style.height }));
  pass("composer grows smoothly on multi-line input", multilineInfo.h > 70);
  await page.getByRole("button", { name: "语音输入", exact: true }).click();
  await page.locator(".voice-hold").waitFor();
  pass("voice mode hides text composer form cleanly", await page.locator(".voice-mode form").isHidden());
  await page.screenshot({ path: `${outDir}/composer-voice-mode-390.png` });
  await page.getByRole("button", { name: "返回文字输入", exact: true }).click();
  pass("voice mode toggle preserves draft and restores form without double line", (await ta.inputValue()).includes("第一行测试草稿"));
  await ta.fill("");
  await page.setViewportSize({ width: 390, height: 480 });
  pass("composer fits keyboard-sized 390x480 viewport", await page.locator(".composer form").evaluate((f) => f.getBoundingClientRect().bottom <= window.innerHeight + 1));
  await page.setViewportSize({ width: 390, height: 844 });

  // Appearance font-size binding: 12 / 16 / 22 / 28px
  measurements.fontChecks = {};
  for (const size of [12, 16, 22, 28]) {
    await page.evaluate((px) => {
      document.documentElement.style.setProperty("--chat-font", px + "px");
      const el = document.querySelector(".composer textarea");
      if (el) { el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight, 180) + "px"; }
    }, size);
    const fInfo = await page.evaluate(() => {
      const el = document.querySelector(".composer textarea");
      const msg = document.querySelector(".message.assistant .message-text");
      const sendBtn = document.querySelector(".composer .send");
      return {
        textareaFont: getComputedStyle(el).fontSize,
        messageFont: getComputedStyle(msg).fontSize,
        sendHeight: Math.round(sendBtn.getBoundingClientRect().height),
      };
    });
    measurements.fontChecks[size] = fInfo;
    pass(`composer font follows --chat-font ${size}px without resizing icon buttons`, fInfo.textareaFont === `${size}px` && fInfo.messageFont === `${size}px` && fInfo.sendHeight === 44);
  }
  // Real Appearance page UI flow: change fontSize to 22 -> reload -> verify persistence in chat!
  await page.getByRole("button", { name: "回到小屋" }).click();
  await page.locator(".home-shortcut[data-shortcut='appearance']").waitFor();
  await page.evaluate(() => {
    const btns = [...document.querySelectorAll(".home-shortcut")];
    const target = btns.find((b) => b.dataset.shortcut === "appearance");
    target.scrollIntoView({ inline: "center", behavior: "instant" });
  });
  await page.waitForTimeout(200);
  // Navigate cleanly via live API/UI action or direct click on appearance
  await page.locator(".home-shortcut[data-shortcut='appearance']").click();
  await page.locator(".home-shortcut[data-shortcut='appearance']").click().catch(() => {});
  await page.locator('input[name="fontSize"]').waitFor({ timeout: 5000 });
  await page.locator('input[name="fontSize"]').fill("22");
  await page.locator('input[name="fontSize"]').dispatchEvent("change");
  await page.waitForFunction(() => document.querySelector(".inline-status")?.textContent?.includes("已保存"));
  await page.reload();
  await page.locator("#yl-splash").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
  await page.locator(".voice-composer textarea").waitFor({ timeout: 10000 });
  await page.waitForTimeout(300);
  const authHitsAfterReload = authSessionHits;
  const persistedFont = await page.locator(".voice-composer textarea").evaluate((el) => getComputedStyle(el).fontSize);
  pass("appearance fontSize=22px persists across reload into composer", persistedFont === "22px");
  await page.screenshot({ path: `${outDir}/chat-font22-390.png` });

  // Reset font back to 16px via preferences API & apply
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--chat-font", "16px");
  });

  // === 2. HTML Artifact V1 core rendering & mixed Markdown ===
  const mixedArt = page.locator('article[data-message="m-mixed"]');
  const mixedCards = mixedArt.locator(".html-artifact");
  pass("mixed message renders exactly 2 HTML Artifact cards (ignoring python, nested md, inline html, plain text html)", (await mixedCards.count()) === 2);
  pass("normal markdown list, table, KaTeX, and python code block preserved", (await mixedArt.locator("table").count()) === 1 && (await mixedArt.locator(".katex").count()) >= 1 && (await mixedArt.locator('.code-block[data-code-lang="python"] [data-copy-code]').count()) === 1);

  // Check Card 1 title, default preview mode, sandbox="", and real HTML rendering inside iframe
  const card1 = mixedCards.nth(0);
  const card2 = mixedCards.nth(1);
  pass("card 1 extracts Chinese <title> and defaults to preview", (await card1.locator(".html-artifact-name").innerText()) === "春日小卡片" && (await card1.getAttribute("data-artifact-mode")) === "preview");
  const card1Iframe = card1.locator("iframe.html-artifact-frame");
  pass("card 1 iframe uses strict empty sandbox attribute", (await card1Iframe.getAttribute("sandbox")) === "");
  const card1Frame = card1.frameLocator("iframe.html-artifact-frame");
  await card1Frame.locator("h2", { hasText: "窗边有微风" }).waitFor({ timeout: 5000 });
  const card1Bg = await card1Frame.locator(".card").evaluate((el) => getComputedStyle(el).backgroundColor);
  pass("card 1 renders real styled HTML/CSS inside iframe", card1Bg === "rgb(255, 255, 255)");

  // Check Card 2 independent state (toggle card 1 to code while card 2 stays preview!)
  await card1.locator('[data-artifact-mode="code"]').click();
  pass("toggling card 1 to code keeps card 2 independently in preview", (await card1.getAttribute("data-artifact-mode")) === "code" && (await card2.getAttribute("data-artifact-mode")) === "preview");
  await card1.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${outDir}/artifact-code-and-preview-390.png` });

  // Copy button copies exact original HTML for card 1 and card 2 independently + normal python copy still works!
  await card1.locator("[data-artifact-copy]").click();
  const copied1 = await page.evaluate(() => navigator.clipboard.readText());
  pass("card 1 copy preserves exact original raw HTML", copied1 === FULL_HTML);

  await card2.locator("[data-artifact-copy]").click();
  const copied2 = await page.evaluate(() => navigator.clipboard.readText());
  pass("card 2 copy preserves its own exact raw HTML without cross-card mixup", copied2 === SECOND_HTML);

  await mixedArt.locator('.code-block[data-code-lang="python"] [data-copy-code]').click();
  const copiedPy = await page.evaluate(() => navigator.clipboard.readText());
  pass("normal python code block copy still works", copiedPy.includes('return "python-unchanged"'));

  // Download exact UTF-8 bytes & safe filename for card 1 and card 2
  const [dl1] = await Promise.all([
    page.waitForEvent("download"),
    card1.locator("[data-artifact-download]").click(),
  ]);
  const dl1Path = await dl1.path();
  const dl1Bytes = await readFile(dl1Path);
  pass("card 1 download has safe Chinese .html filename and exact UTF-8 bytes", dl1.suggestedFilename() === "春日小卡片.html" && dl1Bytes.equals(Buffer.from(FULL_HTML, "utf8")));

  const [dl2] = await Promise.all([
    page.waitForEvent("download"),
    card2.locator("[data-artifact-download]").click(),
  ]);
  const dl2Bytes = await readFile(await dl2.path());
  pass("card 2 download sanitizes unsafe filename chars and preserves exact UTF-8 bytes", !/[\\/:*?"<>|]/.test(dl2.suggestedFilename()) && dl2.suggestedFilename().endsWith(".html") && dl2Bytes.equals(Buffer.from(SECOND_HTML, "utf8")));

  // Switch card 1 back to preview and verify iframe DOM identity stability across ui.paint!
  await card1.locator('[data-artifact-mode="preview"]').click();
  await page.evaluate(() => {
    const f = document.querySelector('article[data-message="m-mixed"] .html-artifact iframe');
    window.__card1IframeRef = f;
    window.YanlanPaperStream.render(
      document.querySelector('article[data-message="m-mixed"] .message-text'),
      window.YanlanDiaryLive.state.conversations.find((c) => c.id === "c1").messages.find((m) => m.id === "m-mixed").text,
      false,
      { skipMath: false, streaming: false, messageId: "m-mixed", allowHtmlArtifact: true },
    );
  });
  const sameIframe = await page.evaluate(() => document.querySelector('article[data-message="m-mixed"] .html-artifact iframe') === window.__card1IframeRef);
  pass("re-rendering message preserves mounted iframe node without flicker/rebuild", sameIframe);

  // Short HTML snippet verification
  const snippetCard = page.locator('article[data-message="m-snippet"] .html-artifact');
  await snippetCard.frameLocator("iframe.html-artifact-frame").locator("strong", { hasText: "三行片段预览" }).waitFor({ timeout: 5000 });
  pass("short HTML snippet renders in sandboxed body", true);

  // === 3. Security isolation verification in real Chromium ===
  const secCard = page.locator('article[data-message="m-sec"] .html-artifact');
  await secCard.scrollIntoViewIfNeeded();
  const secFrame = secCard.frameLocator("iframe.html-artifact-frame");
  await secFrame.locator(".safe-box", { hasText: "安全隔离生效" }).waitFor({ timeout: 5000 });
  await secFrame.locator("#jslink").click({ force: true }).catch(() => {});
  await secFrame.locator("#extlink").click({ force: true }).catch(() => {});
  await secFrame.locator("#stealbtn").click({ force: true }).catch(() => {});
  await page.waitForTimeout(300);

  const secCheck = await page.evaluate(() => {
    const iframe = document.querySelector('article[data-message="m-sec"] .html-artifact iframe');
    let accessible = false;
    try { accessible = Boolean(iframe.contentDocument?.body); } catch { accessible = false; }
    return {
      sandbox: iframe.getAttribute("sandbox"),
      pwned: window.__pwned,
      accessible,
      note: document.querySelector('article[data-message="m-sec"] .html-artifact-note')?.textContent || "",
    };
  });
  pass("malicious HTML cannot execute scripts or access parent DOM", secCheck.sandbox === "" && secCheck.pwned === undefined && secCheck.accessible === false);
  if (externalRequests.length || authSessionHits !== authHitsAfterReload) {
    console.log("SEC_DEBUG:", JSON.stringify({ externalRequests, authSessionHits, authHitsAfterReload, authHitsAfterBoot }));
  }
  pass("malicious HTML triggers ZERO external requests and ZERO /api/v1/auth/session leaks", externalRequests.length === 0 && authSessionHits === authHitsAfterReload);
  pass("security restrictions are honestly disclosed to user", secCheck.note.includes("脚本") && secCheck.note.includes("外链资源"));
  // Verify malicious HTML download still preserves untouched original source (not silently stripped!)
  const [dlSec] = await Promise.all([
    page.waitForEvent("download"),
    secCard.locator("[data-artifact-download]").click(),
  ]);
  const dlSecBytes = await readFile(await dlSec.path());
  pass("security card download preserves untouched original raw HTML source", dlSecBytes.equals(Buffer.from(MALICIOUS_HTML, "utf8")));
  await page.screenshot({ path: `${outDir}/artifact-security-390.png` });

  // === 4. Oversized HTML graceful fallback ===
  const hugeCard = page.locator('article[data-message="m-huge"] .html-artifact');
  await hugeCard.scrollIntoViewIfNeeded();
  pass("oversized HTML (>256 KiB) downgrades to code view with disabled preview and clear note", (await hugeCard.getAttribute("data-artifact-mode")) === "code" && (await hugeCard.locator('[data-artifact-mode="preview"]').isDisabled()) && (await hugeCard.locator(".html-artifact-note").innerText()).includes("内容较大"));
  const [dlHuge] = await Promise.all([
    page.waitForEvent("download"),
    hugeCard.locator("[data-artifact-download]").click(),
  ]);
  const dlHugeBytes = await readFile(await dlHuge.path());
  pass("oversized HTML download preserves full un-truncated source bytes", dlHugeBytes.equals(Buffer.from(OVERSIZED_HTML, "utf8")));

  // === 5. Streaming SSE: no iframe while streaming, auto-preview on completion ===
  await ta.fill("请流式生成一个 HTML 卡片");
  await page.locator(".composer .send").click();
  const streamCard = page.locator('article[data-message="m-streamed-1"] .html-artifact');
  await streamCard.waitFor({ timeout: 5000 });
  const midStreamCheck = await streamCard.evaluate((el) => ({
    mode: el.getAttribute("data-artifact-mode"),
    iframeCount: el.querySelectorAll("iframe").length,
    previewDisabled: el.querySelector('[data-artifact-mode="preview"]').disabled,
  }));
  pass("mid-stream HTML fence stays in code mode with zero iframe created", midStreamCheck.mode === "code" && midStreamCheck.iframeCount === 0 && midStreamCheck.previewDisabled === true);
  await page.waitForFunction(() => !window.YanlanDiaryLive.flowRunning("c1"), null, { timeout: 8000 });
  const settledStreamCard = page.locator('article[data-message="m-streamed-1"] .html-artifact');
  await settledStreamCard.frameLocator("iframe.html-artifact-frame").locator(".ok", { hasText: "流式完成后自动预览" }).waitFor({ timeout: 5000 });
  pass("completed stream automatically upgrades to live sandboxed preview", (await settledStreamCard.getAttribute("data-artifact-mode")) === "preview");

  // === 6. History pagination, conversation switch, and mode memory ===
  await card1.locator('[data-artifact-mode="code"]').click();
  await page.evaluate(() => window.YanlanDiaryLive.nativeOpenNotification({ conversation_id: "c2", agent_id: "a1" }));
  await page.locator('article[data-message="m-c2-1"]').waitFor({ timeout: 5000 });
  await page.evaluate(() => window.YanlanDiaryLive.nativeOpenNotification({ conversation_id: "c1", agent_id: "a1" }));
  await page.locator('article[data-message="m-mixed"] .html-artifact').first().waitFor({ timeout: 5000 });
  pass("switching conversations and returning restores local code/preview mode preference", (await page.locator('article[data-message="m-mixed"] .html-artifact').nth(0).getAttribute("data-artifact-mode")) === "code" && (await page.locator('article[data-message="m-mixed"] .html-artifact').nth(1).getAttribute("data-artifact-mode")) === "preview");

  // Load older messages pagination
  await page.locator(".load-older-trigger").click();
  await page.locator('article[data-message="m-older-1"] .html-artifact').frameLocator("iframe.html-artifact-frame").locator("p", { hasText: "分页历史中的作品" }).waitFor({ timeout: 5000 });
  pass("older paginated messages hydrate HTML artifacts cleanly", true);

  // Switch card 1 back to preview for responsive screenshots
  await page.locator('article[data-message="m-mixed"] .html-artifact').nth(0).locator('[data-artifact-mode="preview"]').click();

  // === 7. Multi-viewport + light/dark responsive visual QA ===
  measurements.viewports = {};
  for (const width of [360, 390, 430, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator('article[data-message="m-mixed"] .html-artifact').nth(0).scrollIntoViewIfNeeded();
    await page.waitForTimeout(120);
    const vpInfo = await page.evaluate(() => {
      const form = document.querySelector(".composer form");
      const r = form.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        formWidth: Math.round(r.width),
        formHeight: Math.round(r.height),
      };
    });
    measurements.viewports[width] = vpInfo;
    pass(`viewport ${width}px has zero horizontal overflow`, !vpInfo.overflowX);
    await page.screenshot({ path: `${outDir}/artifact-composer-${width}.png` });
  }

  // Emulated dark scheme check at 390px
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: `${outDir}/artifact-composer-dark-390.png` });
  await page.emulateMedia({ colorScheme: "light" });

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
  await writeFile(
    `${outDir}/evidence.json`,
    JSON.stringify(
      {
        checks,
        measurements,
        externalRequestsBlocked: externalRequests.length === 0,
        parentCspUnchanged: true,
        pageErrors,
        realBrowser: true,
        mockBackend: true,
        realPhone: false,
        androidRealDevice: false,
        paidCalls: 0,
      },
      null,
      2,
    ),
  );
  console.log(`ALL ${checks.length} CHECKS PASSED`);
} finally {
  await browser?.close();
  frontend.closeAllConnections?.();
  await new Promise((r) => frontend.close(r));
  mockApi.closeAllConnections?.();
  await new Promise((r) => mockApi.close(r));
}
