import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { chromium } from "@playwright/test";
import { createDb } from "../../dist/db/db.js";
import { buildApp } from "../../dist/server/app.js";
import { loadConfig } from "../../dist/config/load.js";
import { InMemorySecretStore, ProviderConnectionSecretService } from "../../dist/secret/index.js";
import {
  UserAccountRepository,
  DeviceSessionRepository,
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  RuntimeConfigRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
} from "../../dist/repository/index.js";
import { DeviceSessionService } from "../../dist/auth/device-session.js";
import { ManagedMemoryService } from "../../dist/managed-memory/service.js";
import { makeConnectedServer } from "../../ui/diary/serve.mjs";

const seed = new URL(process.env.TEST_DATABASE_URL || "");
assert.match(seed.pathname, /_test$/);
assert.equal(seed.hostname, "127.0.0.1");

const admin = new pg.Pool({ connectionString: seed.href });
const dbName = "yanlan_joint_ui_" + randomBytes(4).toString("hex") + "_test";
await admin.query("CREATE DATABASE " + pg.escapeIdentifier(dbName));
seed.pathname = "/" + dbName;

const pool = new pg.Pool({ connectionString: seed.href });
const db = createDb(pool);
const out = process.env.EVIDENCE_DIR || "/tmp/yanlan-joint-ui-evidence";
await mkdir(out, { recursive: true });

const checks = [];
function pass(name, cond, detail) {
  assert.ok(cond, detail ? `${name}: ${detail}` : name);
  checks.push({ name, status: "pass" });
  console.log("PASS", name);
}

let app, server, browser;

try {
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  const user = await new UserAccountRepository(db).create({
    username: "fictional-joint-ui-owner",
    passwordHash: "unused",
  });
  const session = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
  const secret = new InMemorySecretStore(randomBytes(32).toString("base64"));
  const actor = await new ActorRepository(db).create({
    name: "檐岚",
    slug: "fictional-joint-ui-partner",
  });
  await new AgentProfileRepository(db).upsert({
    agentId: actor.id,
    systemPrompt: "虚构伙伴",
    userManaged: { configuration_state: "ready" },
  });

  const connService = new ProviderConnectionSecretService(new ProviderConnectionRepository(db), secret);
  const llmConn = await connService.create({
    provider: "openai-compatible",
    name: "虚构连接",
    baseUrl: "https://fixture.example/v1",
    apiKey: "fictional-key",
    enabled: true,
  });
  await new ProviderModelRepository(db).upsertMany(
    llmConn.id,
    [{ modelId: "fixture-model", contextLength: 32768 }],
    new Date(),
  );
  await new RuntimeConfigRepository(db).create({
    agentId: actor.id,
    runtimeType: "openai-compatible",
    providerConnectionId: llmConn.id,
    model: "fixture-model",
    params: {},
    capabilities: { tools: true },
  });
  await new ManagedMemoryService(db).saveSettings(actor.id, { memory: "managed", tools: {} });
  await new ConversationRepository(db).create({
    agentId: actor.id,
    title: "UI 检查会话",
  });

  app = buildApp({
    db,
    logger: false,
    secretStore: secret,
    config: loadConfig({ NODE_ENV: "test", LOG_LEVEL: "silent", YANLAN_READING_ENABLED: "true" }),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const backendPort = app.server.address().port;
  server = makeConnectedServer({ backendPort });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Verify makeConnectedServer forwards Authorization header for /api/v1/android-screen-usage/sync and rejects unauthenticated requests
  const regRes = await fetch(`${base}/api/v1/android-screen-usage/device`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      cookie: `yanlan_session=${session.token}`,
      origin: base,
    },
    body: JSON.stringify({
      installation_id: "inst-proxy-check-1",
      device_label: "Fixture Phone",
      timezone: "Asia/Shanghai",
    }),
  });
  assert.equal(regRes.status, 200, "device registration through connected server must return 200");
  const regBody = await regRes.json();
  const unauthSync = await fetch(`${base}/api/v1/android-screen-usage/sync`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_id: regBody.device_id, days: [] }),
  });
  pass("Unauthenticated /api/v1/android-screen-usage/sync returns 401 via connected server", unauthSync.status === 401);

  const shanghaiToday = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const nowIso = new Date().toISOString();
  const authSync = await fetch(`${base}/api/v1/android-screen-usage/sync`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${regBody.sync_secret}`,
    },
    body: JSON.stringify({
      device_id: regBody.device_id,
      device_label: "Fixture Phone",
      days: [{
        day_date: shanghaiToday,
        timezone: "Asia/Shanghai",
        collected_at: nowIso,
        coverage_start_at: nowIso,
        coverage_end_at: nowIso,
        completeness: "partial",
        screen_interactive_ms: 600000,
        unlock_count: 3,
        last_screen_activity_at: nowIso,
        last_screen_activity_type: "screen_interactive",
        apps: [],
      }],
    }),
  });
  pass("Authenticated /api/v1/android-screen-usage/sync succeeds via connected server proxy", authSync.status === 200, `${authSync.status}`);
  await fetch(`${base}/api/v1/android-screen-usage/revoke`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${regBody.sync_secret}`,
    },
    body: JSON.stringify({ device_id: regBody.device_id }),
  });

  // Enable tool_search function model so yellow toolbox default states are active in UI
  const fmGet = await fetch(`${base}/api/v1/function-models`, {
    headers: { cookie: `yanlan_session=${session.token}` },
  });
  const fmBody = await fmGet.json();
  const fmPut = await fetch(`${base}/api/v1/function-models`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      cookie: `yanlan_session=${session.token}`,
      origin: base,
    },
    body: JSON.stringify({
      version: fmBody.version ?? 0,
      selection: { connection_id: llmConn.id, model: "fixture-model" },
    }),
  });
  assert.equal(fmPut.status, 200, "enabling tool_search function model must succeed");

  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });

  const openPageAndWait = async (page) => {
    await page.goto(base, { waitUntil: "networkidle" });
    await page.locator("#yl-splash").waitFor({ state: "detached" });
  };
  const navHomeShortcut = async (page, id) => {
    if (!(await page.locator(".home-carousel").count())) {
      await page.locator('#app [data-action="home"]').first().click();
    }
    if (id === "home") return;
    await page.locator(".home-carousel").evaluate((el, shortcutId) => {
      const b = el.querySelector(`[data-shortcut=${shortcutId}]`);
      el.scrollTo({
        left: ([...el.children].indexOf(b) * el.clientWidth) / 3,
        behavior: "instant",
      });
    }, id);
    await page.waitForFunction(
      (shortcutId) => document.querySelector(`[data-shortcut=${shortcutId}]`)?.getAttribute("aria-current") === "true",
      id,
    );
    await page.waitForTimeout(250);
    await page.locator(`[data-shortcut=${id}]`).click();
  };

  // 1. PWA context (no window.YanlanNative)
  const pwaCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await pwaCtx.addCookies([{ name: "yanlan_session", value: session.token, url: base }]);
  const pwaPage = await pwaCtx.newPage();
  await openPageAndWait(pwaPage);
  await navHomeShortcut(pwaPage, "settings");
  await pwaPage.locator('[data-action="message-notifications"]').waitFor();

  const pwaHasNativePerm = (await pwaPage.locator('[data-action="native-permissions"]').count()) > 0;
  pass("PWA hides 原生功能授权 in Settings", !pwaHasNativePerm);

  // Navigate to partner -> local-tools
  await navHomeShortcut(pwaPage, "partners");
  await pwaPage.locator(`[data-action="partner"][data-id="${actor.id}"]`).first().click();
  await pwaPage.locator('#app [data-action="local-tools"]').first().click();
  await pwaPage.locator('[data-action="local-tool-card"][data-id="device"]').waitFor();
  const deviceRowLabel = await pwaPage.locator('[data-action="local-tool-card"][data-id="device"]').innerText();
  pass("Local tools renders 设备工具 group", deviceRowLabel.trim() === "设备工具", deviceRowLabel);

  const deviceGroupOn = await pwaPage.locator('[data-local-group="device"]').isChecked();
  pass("get_screen_usage group switch defaults OFF", !deviceGroupOn);

  // Check real registered tool names across modals & zero Chinese tool aliases
  const checkModalTools = async (groupId, expectedNames, forbiddenAliases) => {
    await pwaPage.locator(`[data-action="local-tool-card"][data-id="${groupId}"]`).click();
    await pwaPage.locator("dialog#sheet[open]").waitFor();
    const modalText = await pwaPage.locator("dialog#sheet .tool-options").innerText();
    for (const name of expectedNames) {
      assert.ok(modalText.includes(name), `Expected ${name} in ${groupId} modal, got: ${modalText}`);
    }
    for (const alias of forbiddenAliases) {
      assert.ok(!modalText.includes(alias), `Forbidden alias ${alias} found in ${groupId} modal`);
    }
    for (const width of [360, 390, 430]) {
      await pwaPage.setViewportSize({ width, height: 844 });
      const noOverflow = await pwaPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
      assert.ok(noOverflow, `Horizontal overflow at width=${width} in ${groupId} modal`);
    }
    if (groupId === "device" || groupId === "memory") {
      await pwaPage.screenshot({ path: `${out}/tool-modal-${groupId}.png` });
    }
    await pwaPage.keyboard.press("Escape");
    await pwaPage.locator("dialog#sheet[open]").waitFor({ state: "detached" });
  };

  await checkModalTools("device", ["get_screen_usage"], ["读取屏幕使用时长"]);
  await checkModalTools("artifact", ["artifact_begin", "artifact_append", "artifact_finalize", "artifact_abort"], ["创建文件", "续写内容"]);
  await checkModalTools("memory", ["memory_search", "memory_get", "apply_memory_todo", "social_person_search"], ["搜索记忆", "读取记忆", "搜索人物"]);
  await checkModalTools("avatar", ["list_avatar_gallery", "set_my_avatar"], ["查看头像", "更换头像"]);
  await checkModalTools("reading", ["reading_list_books", "reading_get_state", "reading_read", "reading_send_message", "reading_finish"], ["查看书架", "共读发言", "结束共读"]);

  // Toggle device group ON -> verify yellow toolbox pill for get_screen_usage defaults ON
  await pwaPage.locator('[data-local-group="device"]').click({ force: true });
  await pwaPage.waitForFunction(() =>
    document
      .querySelector('[data-local-group="device"]')
      ?.closest(".pencil-switch")
      ?.querySelector(".switch-save-status")
      ?.textContent?.includes("已保存到服务器"),
  );
  await pwaPage.locator('[data-action="local-tool-card"][data-id="device"]').click();
  await pwaPage.locator("dialog#sheet[open]").waitFor();
  await pwaPage.waitForTimeout(250);
  const greenChecked = await pwaPage.locator('dialog#sheet [name="get_screen_usage"]').isChecked();
  const yellowChecked = await pwaPage.locator('[data-toolbox="get_screen_usage"]').isChecked();
  pass("get_screen_usage green enable and yellow toolbox switch both ON when enabled", greenChecked && yellowChecked);
  await pwaPage.screenshot({ path: `${out}/tool-modal-device-enabled.png` });
  await pwaPage.keyboard.press("Escape");
  await pwaPage.locator("dialog#sheet[open]").waitFor({ state: "detached" });

  // Check large font scale on memory modal at 360px
  await pwaPage.setViewportSize({ width: 360, height: 844 });
  await pwaPage.evaluate(() => { document.documentElement.style.fontSize = "20px"; });
  await pwaPage.locator('[data-action="local-tool-card"][data-id="memory"]').click();
  await pwaPage.locator("dialog#sheet[open]").waitFor();
  const largeFontOverflow = await pwaPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  pass("Tool modal fits 360px at enlarged font without horizontal overflow", largeFontOverflow);
  await pwaPage.keyboard.press("Escape");
  await pwaCtx.close();

  // 2. Native Android mock context
  const androidCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await androidCtx.addCookies([{ name: "yanlan_session", value: session.token, url: base }]);
  await androidCtx.addInitScript(() => {
    const listeners = new Set();
    let state = { enabled: false, systemGranted: false };
    window.__mockNativeCalls = [];
    window.__emitUsageState = (next) => {
      state = { ...next };
      for (const fn of listeners) fn(state);
    };
    window.YanlanNative = {
      isReady: () => true,
      status: () => {},
      onRendered: () => {},
      afterSync: () => {},
      persist: () => {},
      saveDraft: () => {},
      commitSync: async () => {},
      readChat: async () => [],
      sync: async () => null,
      restore: async () => null,
      afterLogin: async () => null,
      getScreenUsageState: async () => ({ ...state }),
      setScreenUsageEnabled: async (enabled) => {
        window.__mockNativeCalls.push({ action: "setScreenUsageEnabled", enabled });
        if (enabled && !state.systemGranted) {
          return { enabled: false, systemGranted: false, needsSystemPermission: true };
        }
        state = { ...state, enabled: !!enabled };
        return { ...state, remoteCleared: enabled ? undefined : false };
      },
      triggerUsageSync: (reason) => {
        window.__mockNativeCalls.push({ action: "triggerUsageSync", reason });
      },
      onUsageStateChange: (fn) => {
        listeners.add(fn);
        return { remove: () => listeners.delete(fn) };
      },
    };
  });
  const androidPage = await androidCtx.newPage();
  await openPageAndWait(androidPage);
  await navHomeShortcut(androidPage, "settings");
  await androidPage.locator('[data-action="native-permissions"]').waitFor();

  const orderedSettings = await androidPage
    .locator('#app [data-action="message-notifications"] strong, #app [data-action="native-permissions"] strong, #app [data-action="function-models"] strong')
    .allTextContents();
  pass(
    "Android Settings places 原生功能授权 between 消息通知 and 功能模型",
    orderedSettings.join("|") === "消息通知|原生功能授权|功能模型",
    orderedSettings.join("|"),
  );
  await androidPage.screenshot({ path: `${out}/android-settings.png`, fullPage: true });

  await androidPage.locator('[data-action="native-permissions"]').click();
  await androidPage.locator('[data-native-screen-usage]').waitFor();

  const pageText = await androidPage.locator("#app main").innerText();
  pass(
    "Native permissions page shows ONLY 读取屏幕使用时长 + ON/OFF without extra status badges",
    pageText.includes("读取屏幕使用时长") && !pageText.includes("已授权") && !pageText.includes("未授权"),
    pageText,
  );
  await androidPage.screenshot({ path: `${out}/android-native-permissions.png`, fullPage: true });

  // Attempt toggle ON while system permission missing -> remains unchecked
  await androidPage.locator('[data-native-screen-usage]').click({ force: true });
  await androidPage.waitForTimeout(100);
  pass("Switch remains OFF when Android system Usage Access is denied", !(await androidPage.locator('[data-native-screen-usage]').isChecked()));

  // Simulate returning from Android settings with granted permission
  await androidPage.evaluate(() => window.__emitUsageState({ enabled: true, systemGranted: true }));
  await androidPage.waitForFunction(() => document.querySelector("[data-native-screen-usage]")?.checked === true);
  pass("Switch reflects granted state upon return from Android settings", true);

  // Toggle OFF offline -> emits honest remote-clear notice
  await androidPage.locator('[data-native-screen-usage]').click({ force: true });
  await androidPage.locator("#notice").waitFor({ state: "visible" });
  const noticeText = await androidPage.locator("#notice").innerText();
  pass("Offline toggle-off displays honest pending-clear notice", noticeText.includes("联网后将清除云端统计"), noticeText);

  for (const width of [360, 390, 430]) {
    await androidPage.setViewportSize({ width, height: 844 });
    const ok = await androidPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    assert.ok(ok, `Native permissions overflow at width=${width}`);
  }
  await androidCtx.close();

  console.log("ALL_JOINT_UI_CHECKS_PASSED", checks.length);
} finally {
  await browser?.close().catch(() => undefined);
  await new Promise((r) => (server ? server.close(() => r()) : r()));
  await app?.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await admin.query("DROP DATABASE IF EXISTS " + pg.escapeIdentifier(dbName)).catch(() => undefined);
  await admin.end().catch(() => undefined);
}
