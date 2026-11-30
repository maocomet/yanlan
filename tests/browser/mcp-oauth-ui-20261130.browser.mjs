import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import http from "node:http";
import { chromium } from "@playwright/test";
import { makeConnectedServer } from "../../ui/diary/serve.mjs";

const SHOT_DIR = "reports/mcp-oauth-ui-20261130/screenshots";
await mkdir(SHOT_DIR, { recursive: true });

const REDIRECT_URI = "https://miao.maomao.im/api/v1/mcp-oauth/callback";
let seq = 10;

const state = {
  servers: [
    { id: "s-1f916", name: "1f916", url: "https://fixture-1f916.example/mcp", transport: "streamable-http", auth_type: "oauth", needs_authorization: false, credential_available: true, enabled: 1, status: "connected" },
    { id: "s-github", name: "github", url: "https://fixture-github.example/mcp", transport: "streamable-http", auth_type: "none", needs_authorization: false, credential_available: true, enabled: 1, status: "connected" },
    { id: "s-gmail", name: "gmail kebao", url: "https://gmailmcp.googleapis.com/mcp/v1", transport: "streamable-http", auth_type: "oauth", needs_authorization: true, credential_available: false, enabled: 0, status: "disconnected" },
    { id: "s-xmcp", name: "xmcp", url: "https://fixture-xmcp.example/mcp", transport: "streamable-http", auth_type: "oauth", needs_authorization: false, credential_available: true, enabled: 1, status: "connected" },
  ],
  headers: new Map([
    ["s-1f916", []],
    ["s-github", [{ name: "Authorization", value: "Bearer fixture-gh-secret" }]],
    ["s-gmail", []],
    ["s-xmcp", []],
  ]),
  oauthConfigs: new Map([
    ["s-1f916", { configured: false, mode: "dcr", provider_profile: "generic", client_id: null, has_client_secret: false, scopes: [] }],
    ["s-github", { configured: false, mode: "none", provider_profile: "generic", client_id: null, has_client_secret: false, scopes: [] }],
    ["s-gmail", { configured: false, mode: "none", provider_profile: "google_workspace", client_id: null, has_client_secret: false, scopes: ["https://www.googleapis.com/auth/gmail.readonly"] }],
    ["s-xmcp", { configured: false, mode: "dcr", provider_profile: "generic", client_id: null, has_client_secret: false, scopes: [] }],
  ]),
  discoveryOverride: new Map(),
  pendingApprovals: [],
  decisionPosts: [],
  testCalls: [],
  generations: new Map(),
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { resolve({}); }
    });
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function buildOAuthDto(id, url) {
  const rec = state.oauthConfigs.get(id) || { configured: false, mode: "none", provider_profile: "generic", client_id: null, has_client_secret: false, scopes: [] };
  const profile = String(url || "").includes("gmailmcp.googleapis.com") ? "google_workspace" : (rec.provider_profile || "generic");
  return {
    ...rec,
    provider_profile: profile,
    redirect_uri: REDIRECT_URI,
    callback_configured: true,
  };
}

const backend = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const path = url.pathname.replace(/^\/api\/v1/, "");
  const input = await readBody(req);

  if (path === "/auth/session") return sendJson(res, 200, { authenticated: true, user: { id: "u1", name: "fixture" } });
  if (path === "/auth/logout") return sendJson(res, 200, { ok: true });
  if (path === "/me/preferences") {
    if (req.method === "PUT" || req.method === "PATCH") return sendJson(res, 200, { version: 2, preferences: { version: 2, active: {} } });
    return sendJson(res, 200, { version: 1, preferences: { version: 1, active: {} } });
  }
  if (path === "/me/avatar") return sendJson(res, 200, { avatar: null });
  if (path === "/avatar-assets") return sendJson(res, 200, { avatar_assets: [] });
  if (path === "/agents") return sendJson(res, 200, { agents: [{ id: "a1", name: "小岚", status: "active", avatar_id: null, runtime: { model: "fixture", provider: "fixture" } }] });
  if (path === "/agents/a1") return sendJson(res, 200, { agent: { id: "a1", name: "小岚", status: "active" }, profile: { avatar_emoji: "猫", system_prompt: "", about: "" }, runtime_config: null });
  if (path === "/agents/a1/tool-catalog") return sendJson(res, 200, { tools: [] });
  if (path === "/agents/a1/settings") return sendJson(res, 200, { settings: { memory: "off", tools: {} } });
  if (path === "/agents/a1/mcp-links") return sendJson(res, 200, { mcp_links: [] });
  if (path === "/agents/a1/avatar") return sendJson(res, 200, { avatar: null });
  if (path === "/function-models") return sendJson(res, 200, { available: false });
  if (path === "/provider-connections") return sendJson(res, 200, { provider_connections: [] });
  if (path === "/external-runtimes") return sendJson(res, 200, { external_runtimes: [] });
  if (path === "/skills") return sendJson(res, 200, { skills: [] });
  if (path === "/conversations" && req.method === "GET") return sendJson(res, 200, { conversations: [{ id: "c1", agent_id: "a1", title: "日常聊天", status: "active" }], next_cursor: null });
  if (path === "/conversations/c1/messages" && req.method === "GET") {
    return sendJson(res, 200, { messages: [{ id: "m1", role: "user", content: "帮我检查草稿箱", created_at: "2026-11-30T01:00:00Z", conversation_seq: 1 }], next_cursor: null });
  }
  if (path === "/conversations/c1/messages" && req.method === "POST") {
    return sendJson(res, 201, { message: { id: "m2", role: "user", content: input.content || "send", created_at: "2026-11-30T01:01:00Z", conversation_seq: 2 } });
  }
  if (path === "/conversations/c1/last-turn") {
    return sendJson(res, 200, { supported: false, versions: [], hidden_message_ids: [] });
  }
  if (path === "/conversations/c1/generation-state") {
    const active = [...state.generations.values()].find((g) => g.cid === "c1" && g.status === "running");
    return sendJson(res, 200, { active_generation: active ? { generation_id: active.id, status: "running" } : null });
  }
  if (path === "/conversations/c1/generations" && req.method === "POST") {
    const id = "g" + seq++;
    const gen = { id, cid: "c1", status: "running", events: [], sinks: new Set() };
    state.generations.set(id, gen);
    setTimeout(() => {
      const ap = {
        kind: "mcp_elicitation",
        generation_id: id,
        conversation_id: "c1",
        agent_id: "a1",
        approval_id: "ap-" + id,
        server_id: "s-gmail",
        server_title: "Gmail",
        tool_name: "send_message",
        message: '确认发送测试邮件给 alice@example.com？<img src=x onerror="window.__xss=1">',
        question: "允许发送邮件吗？",
        options: [
          { value: "ALLOW_ONCE", label: "允许一次", kind: "allow_once" },
          { value: "ALLOW_ALWAYS", label: "总是允许发邮件", kind: "persistent" },
          { value: "DENY_ONCE", label: "拒绝", kind: "deny" },
        ],
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      };
      state.pendingApprovals.push(ap);
      const evt = { seq: 1, type: "tool.approval_required", payload: ap };
      gen.events.push(evt);
      for (const s of gen.sinks) s(evt);
    }, 60);
    return sendJson(res, 202, { generation: { generation_id: id } });
  }
  if (path.startsWith("/generations/")) {
    const m = /^\/generations\/([^/]+)(.*)$/.exec(path);
    const g = m ? state.generations.get(m[1]) : null;
    if (!g) return sendJson(res, 404, { error: { code: "not_found" } });
    if (!m[2]) return sendJson(res, 200, { generation: { generation_id: g.id, status: g.status, output_messages: [], trigger_messages: [], error: null } });
    if (m[2] === "/events") return sendJson(res, 200, { generation_id: g.id, status: g.status, events: g.events, last_seq: g.events.at(-1)?.seq || 0, has_more: false });
    if (m[2] === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const push = (e) => {
        if (!res.writableEnded) res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e.payload)}\n\n`);
      };
      g.events.forEach(push);
      g.sinks.add(push);
      req.on("close", () => g.sinks.delete(push));
      return;
    }
  }
  if (path === "/tool-approvals" && req.method === "GET") {
    const gid = url.searchParams.get("generation_id");
    return sendJson(res, 200, { approvals: state.pendingApprovals.filter((a) => !gid || a.generation_id === gid) });
  }
  if (/^\/tool-approvals\/[^/]+\/decision$/.test(path) && req.method === "POST") {
    const apId = decodeURIComponent(path.split("/")[2]);
    state.decisionPosts.push({ apId, input });
    await new Promise((r) => setTimeout(r, 80));
    state.pendingApprovals = state.pendingApprovals.filter((a) => a.approval_id !== apId);
    const g = [...state.generations.values()].find((gen) => gen.events.some((e) => e.payload?.approval_id === apId));
    if (g && g.status === "running") {
      g.status = "completed";
      const msg = { seq: 2, type: "message.completed", payload: { message_id: "m-reply-" + g.id, content: "已按你的决定处理完成。" } };
      const done = { seq: 3, type: "generation.completed", payload: { generation_id: g.id } };
      g.events.push(msg, done);
      for (const s of g.sinks) { s(msg); s(done); }
    }
    return sendJson(res, 200, { approval: { approval_id: apId, status: "approved" } });
  }

  if (path === "/mcp-servers/oauth-meta" && req.method === "GET") {
    return sendJson(res, 200, { redirect_uri: REDIRECT_URI, callback_configured: true });
  }
  if (path === "/mcp-servers" && req.method === "GET") {
    return sendJson(res, 200, {
      mcp_servers: state.servers.map((s) => ({
        ...s,
        oauth_configured: state.oauthConfigs.get(s.id)?.configured ?? false,
      })),
    });
  }
  if (path === "/mcp-servers/config" && req.method === "POST") {
    const id = "s-" + seq++;
    const hasOauth = !!input.oauth_client?.client_id;
    const srv = {
      id,
      name: input.name,
      url: input.url,
      transport: "streamable-http",
      auth_type: hasOauth ? "oauth" : "none",
      needs_authorization: hasOauth,
      credential_available: !hasOauth,
      enabled: 0,
      status: "disconnected",
    };
    state.servers.unshift(srv);
    state.headers.set(id, (input.headers || []).map((h) => ({ name: h.name, value: h.value || "secret" })));
    if (hasOauth) {
      state.oauthConfigs.set(id, {
        configured: true,
        mode: input.oauth_client.client_secret ? "preregistered_confidential" : "preregistered_public",
        provider_profile: input.url.includes("googleapis.com") ? "google_workspace" : "generic",
        client_id: input.oauth_client.client_id,
        has_client_secret: !!input.oauth_client.client_secret,
        scopes: input.oauth_client.scopes || [],
      });
    }
    return sendJson(res, 201, {
      mcp_server: srv,
      headers: (state.headers.get(id) || []).map((h) => ({ name: h.name, configured: true })),
      oauth_config: buildOAuthDto(id, srv.url),
    });
  }
  const mSrv = /^\/mcp-servers\/([^/]+)(\/.*)?$/.exec(path);
  if (mSrv) {
    const id = decodeURIComponent(mSrv[1]);
    const sub = mSrv[2] || "";
    const srv = state.servers.find((s) => s.id === id);
    if (!srv) return sendJson(res, 404, { error: { code: "not_found" } });
    if (sub === "" && req.method === "PATCH") {
      if (input.enabled !== undefined) srv.enabled = input.enabled ? 1 : 0;
      if (input.name !== undefined) srv.name = input.name;
      if (input.url !== undefined) srv.url = input.url;
      return sendJson(res, 200, { mcp_server: srv });
    }
    if (sub === "" && req.method === "DELETE") {
      state.servers = state.servers.filter((s) => s.id !== id);
      res.writeHead(204);
      return res.end();
    }
    if (sub === "/headers" && req.method === "GET") {
      return sendJson(res, 200, {
        headers: (state.headers.get(id) || []).map((h) => ({ name: h.name, configured: true })),
      });
    }
    if (sub === "/oauth/config" && req.method === "GET") {
      return sendJson(res, 200, { oauth_config: buildOAuthDto(id, srv.url) });
    }
    if (sub === "/config" && req.method === "PUT") {
      if (input.name !== undefined) srv.name = input.name;
      if (input.url !== undefined) srv.url = input.url;
      if (Array.isArray(input.headers)) {
        const old = state.headers.get(id) || [];
        state.headers.set(id, input.headers.map((h) => ({
          name: h.name,
          value: h.value ?? old.find((o) => o.name.toLowerCase() === h.name.toLowerCase())?.value ?? "v",
        })));
      }
      if (input.oauth_client) {
        if (input.oauth_client.clear) {
          state.oauthConfigs.set(id, { configured: false, mode: "none", provider_profile: "generic", client_id: null, has_client_secret: false, scopes: [] });
          srv.auth_type = "none";
        } else if (input.oauth_client.client_id) {
          const prev = state.oauthConfigs.get(id) || {};
          const hasSecret = input.oauth_client.clear_client_secret ? false : !!(input.oauth_client.client_secret || prev.has_client_secret);
          state.oauthConfigs.set(id, {
            configured: true,
            mode: hasSecret ? "preregistered_confidential" : "preregistered_public",
            provider_profile: srv.url.includes("googleapis.com") ? "google_workspace" : "generic",
            client_id: input.oauth_client.client_id,
            has_client_secret: hasSecret,
            scopes: input.oauth_client.scopes || prev.scopes || [],
          });
          srv.auth_type = "oauth";
        }
      }
      return sendJson(res, 200, {
        mcp_server: srv,
        headers: (state.headers.get(id) || []).map((h) => ({ name: h.name, configured: true })),
        oauth_config: buildOAuthDto(id, srv.url),
      });
    }
    if (sub === "/oauth/status") {
      const cfg = state.oauthConfigs.get(id);
      const needsCfg = srv.url.includes("googleapis.com") && !cfg?.client_id;
      return sendJson(res, 200, {
        authorization: {
          connected: !srv.needs_authorization,
          needs_authorization: !!srv.needs_authorization,
          needs_client_config: needsCfg,
          can_authorize: true,
        },
      });
    }
    if (sub === "/oauth/discover") {
      const ov = state.discoveryOverride.get(id);
      if (ov) return sendJson(res, 200, { discovery: ov });
      if (srv.auth_type === "none") return sendJson(res, 200, { discovery: { state: "none" } });
      return sendJson(res, 200, { discovery: { state: "oauth", authenticated: !srv.needs_authorization, can_authorize: true } });
    }
    if (sub === "/oauth/revoke") {
      srv.needs_authorization = true;
      return sendJson(res, 200, {
        authorization: {
          status: "needs_authorization",
          local_revoked: true,
          remote_revoked: false,
          ...(srv.url.includes("googleapis.com") ? { remote_revoke_url: "https://myaccount.google.com/permissions" } : {}),
        },
      });
    }
    if (sub === "/test") {
      state.testCalls.push({ id, body: input });
      return sendJson(res, 200, {
        mcp_server: srv,
        test: {
          status: "connected",
          enabled: srv.enabled === 1,
          handshake: { ok: true, protocol: "2026-07-28", protocol_mode: "stateless" },
          tools: { ok: true, tool_count: 4 },
        },
      });
    }
    if (sub === "/tools/refresh") {
      return sendJson(res, 200, { refresh: { status: "ok", tool_count: 4 } });
    }
  }
  return sendJson(res, 404, { error: { code: "not_found" } });
});

await new Promise((r) => backend.listen(0, "127.0.0.1", r));
const connected = makeConnectedServer({ backendPort: backend.address().port });
await new Promise((r) => connected.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${connected.address().port}`;
const browser = await chromium.launch({ headless: true });

try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const p = await ctx.newPage();
  const pageErrors = [];
  p.on("pageerror", (e) => pageErrors.push(e.message));

  await p.goto(`${baseUrl}/`);
  await p.locator("#yl-splash").waitFor({ state: "detached" }).catch(() => {});
  await p.locator(".home, .conversation").waitFor();
  await p.evaluate(() => {
    if (document.querySelector(".home")) return;
    document.querySelector('.topbar [data-action="home"]')?.click();
  });
  await p.locator(".home").waitFor();
  await p.locator(".home").evaluate((el) => {
    const b = document.createElement("button");
    b.id = "fixture-settings";
    b.dataset.action = "settings";
    el.append(b);
  });
  await p.locator("#fixture-settings").tap();
  await p.locator('[data-action="servers"]').tap();
  await p.locator('[data-mcp-row="s-github"]').waitFor();
  await p.waitForFunction(() => document.querySelector('[data-mcp-row="s-gmail"] [data-mcp-oauth]')?.textContent?.includes("配置 OAuth"));

  // 1. Mobile 390 list checks + screenshot.
  assert.equal(await p.locator(".page-intro").count(), 0, "no duplicate page-intro heading/subtitle");
  assert.equal(await p.locator(".topbar h1").innerText(), "MCP 连接");
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "mobile 390 zero horizontal overflow");
  const subrowHidden = await p.locator('[data-mcp-row="s-github"] .mcp-connection-subrow').evaluate((el) => el.hidden);
  assert.equal(subrowHidden, true, "healthy row hides subrow");
  await p.screenshot({ path: `${SHOT_DIR}/after-list-mobile-390.png`, fullPage: false });

  // 2. Edit github header sheet + height/footer/eye toggle/secret masking + screenshot.
  await p.locator('[data-mcp-row="s-github"] [data-action="server"]').click();
  await p.locator('#sheet[data-kind="mcp-editor"][open] [name="header-name"]').waitFor();
  await p.waitForTimeout(280);
  const metrics390 = await p.evaluate(() => {
    const surface = document.querySelector("#sheet .sheet-surface").getBoundingClientRect();
    const save = document.querySelector("[data-save-mcp]").getBoundingClientRect();
    const test = document.querySelector("[data-test]").getBoundingClientRect();
    const inp = document.querySelector('[name="header-value"]');
    return {
      ratio: surface.height / window.innerHeight,
      widthDiff: Math.abs(save.width - test.width),
      saveHeight: save.height,
      testHeight: test.height,
      sameTop: Math.abs(save.top - test.top),
      maskedPlaceholder: inp.placeholder,
      maskedValue: inp.value,
      inpBorder: getComputedStyle(inp).borderTopColor,
      btnBg: getComputedStyle(document.querySelector("[data-save-mcp]")).backgroundColor,
    };
  });
  assert.ok(metrics390.ratio >= 0.56 && metrics390.ratio <= 0.70, `sheet height ratio ${metrics390.ratio} should be ~60-68%`);
  assert.ok(metrics390.widthDiff <= 2 && metrics390.sameTop <= 2, "equal-width footer buttons on same row");
  assert.ok(metrics390.saveHeight >= 44 && metrics390.testHeight >= 44, "footer buttons >= 44px");
  assert.equal(metrics390.maskedValue, "", "existing saved secret never echoed");
  assert.ok(metrics390.maskedPlaceholder.includes("已保存"));

  // Scroll sheet to top to capture crisp layout of all primary fields, then test eye toggle.
  await p.evaluate(() => { const s = document.querySelector(".mcp-sheet-scroll"); if (s) s.scrollTop = 0; });
  await p.screenshot({ path: `${SHOT_DIR}/after-edit-mobile-390.png`, fullPage: false });
  await p.locator('[name="header-value"]').fill("typed-new-header-secret");
  await p.locator("[data-toggle-secret]").first().click();
  assert.equal(await p.locator('[name="header-value"]').first().getAttribute("type"), "text");

  await p.locator("[data-save-mcp]").click();
  await p.locator("[data-resource-status]").filter({ hasText: "已安全保存" }).waitFor();
  assert.equal(await p.locator('[name="header-value"]').first().inputValue(), "");
  assert.equal(await p.locator('[name="header-value"]').first().getAttribute("type"), "password");

  // Android Back simulation (`dialog.close()`) resets sheet kind and wipes unsaved secret inputs.
  await p.locator('[name="header-value"]').first().fill("transient-unsaved-secret");
  await p.evaluate(() => document.getElementById("sheet").close());
  await p.waitForFunction(() => document.getElementById("sheet").dataset.kind === "");
  await p.locator('[data-mcp-row="s-github"] [data-action="server"]').click();
  await p.locator('#sheet[data-kind="mcp-editor"][open] [name="header-name"]').waitFor();
  assert.equal(await p.locator('[name="header-value"]').first().inputValue(), "");
  await p.locator("#sheet [data-close]").click();
  await p.locator("#sheet[open]").waitFor({ state: "detached" });

  // 3. Google Workspace OAuth flow: clicking `配置 OAuth` opens edit sheet with OAuth expanded + Gmail scope chips + safe disabled probe.
  await p.locator('[data-mcp-row="s-gmail"] [data-mcp-oauth]').click();
  await p.locator("#sheet[open] [data-gmail-scope-chips]").waitFor({ state: "visible" });
  await p.waitForTimeout(280);
  const redirectVal = await p.locator("[data-oauth-redirect-uri]").inputValue();
  assert.equal(redirectVal, REDIRECT_URI);
  assert.equal(await p.locator("[data-scope-chip='https://www.googleapis.com/auth/gmail.readonly']").getAttribute("aria-pressed"), "true");
  await p.locator('[name="oauth-client-id"]').fill("12345-fixture.apps.googleusercontent.com");
  await p.evaluate(() => { const d = document.querySelector("[data-oauth-details]"); d?.scrollIntoView({ block: "start" }); });
  await p.locator('[data-gmail-scope-chips]').scrollIntoViewIfNeeded();
  await p.screenshot({ path: `${SHOT_DIR}/after-oauth-mobile-390.png`, fullPage: false });
  await p.locator('[name="oauth-client-secret"]').fill("fixture-client-secret-top");
  await p.locator("[data-save-mcp]").click();
  await p.locator("[data-resource-status]").filter({ hasText: "已安全保存" }).waitFor();
  assert.equal(await p.locator('[name="oauth-client-secret"]').inputValue(), "");

  // 4. Unified create -> in-place transition to edit + safe disabled test (`allow_disabled_probe`).
  await p.locator("#sheet [data-close]").click();
  await p.locator("#sheet[open]").waitFor({ state: "detached" });
  await p.locator('[data-action="new-server"]').click();
  await p.locator('#sheet[data-kind="mcp-editor"][open]').waitFor();
  assert.equal(await p.locator("#sheet-title").innerText(), "添加 MCP 连接");
  await p.locator('[name="name"]').fill("new-gmail-fixture");
  await p.locator('[name="url"]').fill("https://gmailmcp.googleapis.com/mcp/v1");
  await p.locator("[data-save-mcp]").click();
  await p.locator("[data-resource-status]").filter({ hasText: "已安全保存" }).waitFor();
  assert.equal(await p.locator("#sheet-title").innerText(), "编辑 MCP 连接");
  await p.locator("[data-test]").click();
  await p.locator("[data-resource-status]").filter({ hasText: "2026-07-28" }).waitFor();
  assert.ok(state.testCalls.some((c) => c.body?.allow_disabled_probe === true));
  await p.locator("#sheet [data-close]").click();
  await p.locator("#sheet[open]").waitFor({ state: "detached" });

  // 5. Desktop 1280x800 + Mobile 360x640 + Mobile 430x932 overflow & layout checks + screenshots.
  for (const vp of [{ width: 360, height: 640 }, { width: 430, height: 932 }, { width: 1280, height: 800 }]) {
    await p.setViewportSize(vp);
    await p.waitForTimeout(100);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `zero overflow at ${vp.width}`);
  }
  await p.screenshot({ path: `${SHOT_DIR}/after-list-desktop-1280.png`, fullPage: false });
  await p.locator('[data-mcp-row="s-gmail"] [data-action="server"]').click();
  await p.locator('#sheet[data-kind="mcp-editor"][open] [name="oauth-client-id"]').waitFor();
  await p.waitForTimeout(280);
  await p.evaluate(() => { const s = document.querySelector(".mcp-sheet-scroll"); if (s) s.scrollTop = 0; });
  await p.screenshot({ path: `${SHOT_DIR}/after-edit-desktop-1280.png`, fullPage: false });
  await p.locator("#sheet [data-close]").click();
  await p.locator("#sheet[open]").waitFor({ state: "detached" });

  // 6. Discovery-error full-width subrow check (verify full-width below primary row).
  p.on("dialog", (d) => d.accept());
  state.discoveryOverride.set("s-github", { state: "unknown", keep_switch: true, message: "连接检查失败，未改变启用设置" });
  await p.setViewportSize({ width: 390, height: 844 });
  await p.locator('[data-mcp-row="s-github"] [name="enabled"]').uncheck();
  await p.locator('[data-mcp-row="s-github"] .mcp-connection-subrow [data-mcp-check]').waitFor({ state: "visible" });
  const subBox = await p.locator('[data-mcp-row="s-github"] .mcp-connection-subrow').boundingBox();
  assert.ok(subBox && subBox.width > 300, "error subrow spans full width below primary row");

  // 7. Chat MRTR Elicitation approval card (XSS escape, dismiss banner, reopen, reconnect recovery, double-click guard).
  const openChat = async () => {
    await p.locator('.topbar [data-action="home"]').click();
    await p.locator('.home-shortcut.selected[data-shortcut="chat"]').waitFor();
    await p.locator('.home-shortcut.selected[data-shortcut="chat"]').click();
    await p.locator('[data-id="c1"]').first().waitFor();
    await p.locator('[data-id="c1"]').first().click();
    await p.locator(".composer textarea").waitFor();
  };
  await openChat();
  await p.locator(".composer textarea").fill("请帮我发送邮件");
  await p.locator('.composer button[data-action="send"]').click();
  await p.locator('#sheet[data-kind="mcp-approval"][open]').waitFor();
  await p.waitForTimeout(280);
  assert.equal(await p.evaluate(() => window.__xss || 0), 0, "XSS payload in MCP message must not execute");
  await p.screenshot({ path: `${SHOT_DIR}/after-approval-mobile-390.png`, fullPage: false });

  // Dismiss sheet without deciding -> persistent banner shows -> clicking reopens sheet -> double-click sends only 1 POST.
  await p.locator("#sheet [data-close]").click();
  await p.locator("#sheet[open]").waitFor({ state: "detached" });
  await p.locator(".mcp-approval-banner").waitFor({ state: "visible" });
  await p.locator(".mcp-approval-banner").click();
  await p.locator('#sheet[data-kind="mcp-approval"][open]').waitFor();
  await p.waitForTimeout(280);
  const allowBtn = p.locator('[data-action="live-approve-mcp"][data-mcp-action="accept"]').first();
  await allowBtn.click();
  await allowBtn.dispatchEvent("click").catch(() => {});
  await p.locator("#sheet[open]").waitFor({ state: "detached" });
  assert.equal(state.decisionPosts.length, 1, "double-click sends exactly 1 approval POST");

  // Reconnect / chat-reopen recovery via GET /tool-approvals?generation_id=... when active generation has a pending approval.
  await p.locator(".composer textarea").fill("第二条待审批消息");
  await p.locator('.composer button[data-action="send"]').click();
  await p.locator('#sheet[data-kind="mcp-approval"][open]').waitFor();
  await p.locator("#sheet [data-close]").click();
  await p.locator("#sheet[open]").waitFor({ state: "detached" });
  // Navigate away and back into active chat: chat recovery fetches /tool-approvals and re-displays pending banner.
  await openChat();
  await p.locator(".mcp-approval-banner").waitFor({ state: "visible" });
  await p.locator(".mcp-approval-banner").click();
  await p.locator('#sheet[data-kind="mcp-approval"][open]').waitFor();
  await p.locator('[data-action="live-approve-mcp"][data-mcp-action="decline"]').click();
  await p.locator("#sheet[open]").waitFor({ state: "detached" });
  assert.equal(state.decisionPosts.length, 2, "decline after chat return sends decline action");

  // Verify zero secret leakage in web storage.
  const storageDump = await p.evaluate(() => JSON.stringify({ local: localStorage, session: sessionStorage }));
  assert.ok(!storageDump.includes("fixture-gh-secret") && !storageDump.includes("fixture-client-secret-top") && !storageDump.includes("typed-new-header-secret"));
  assert.deepEqual(pageErrors, [], "zero page errors across entire acceptance flow");

  console.log(JSON.stringify({
    ok: true,
    viewports_checked: [360, 390, 430, 1280],
    sheet_ratio_390: Number(metrics390.ratio.toFixed(3)),
    decision_posts: state.decisionPosts.length,
    screenshots: 6,
    page_errors: pageErrors.length,
  }));
} finally {
  await browser.close();
  connected.closeAllConnections();
  backend.closeAllConnections();
  await Promise.all([new Promise((r) => connected.close(r)), new Promise((r) => backend.close(r))]);
}
