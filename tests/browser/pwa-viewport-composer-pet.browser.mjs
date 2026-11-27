import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  MessageRepository,
} from "../../dist/repository/index.js";
import { DeviceSessionService } from "../../dist/auth/device-session.js";
import { RuntimeRegistry } from "../../dist/runtime/registry.js";
import { OpenRouterRuntime } from "../../dist/runtime/openrouter/runtime.js";
import { makeConnectedServer } from "../../ui/diary/serve.mjs";
import { ulid } from "../../dist/types/ulid.js";

const seed = new URL(process.env.TEST_DATABASE_URL || "");
assert.match(seed.pathname, /_test$/);
assert.equal(seed.hostname, "127.0.0.1");

const admin = new pg.Pool({ connectionString: seed.href });
const dbName = "yanlan_pwa_pet_" + randomBytes(4).toString("hex") + "_test";
await admin.query("CREATE DATABASE " + pg.escapeIdentifier(dbName));
seed.pathname = "/" + dbName;

const pool = new pg.Pool({ connectionString: seed.href });
const db = createDb(pool);
const dir = await mkdtemp("/tmp/yanlan-pwa-pet-");
const out = process.env.EVIDENCE_DIR || "/tmp/yanlan-pwa-pet-evidence";
await mkdir(out, { recursive: true });

const checks = [];
function pass(name, condition, detail) {
  assert.ok(condition, detail ? `${name}: ${detail}` : name);
  checks.push({ name, status: "pass" });
  console.log("PASS", name);
}

let app, server, browser, page;

try {
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  const user = await new UserAccountRepository(db).create({
    username: "fictional-pwa-pet-owner",
    passwordHash: "unused",
  });
  const session = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
  const secret = new InMemorySecretStore(randomBytes(32).toString("base64"));
  const actor = await new ActorRepository(db).create({
    name: "檐岚",
    slug: "fictional-pwa-pet-partner",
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
    capabilities: { tools: false },
  });

  const conv = await new ConversationRepository(db).create({
    agentId: actor.id,
    title: "Android PWA 视口与小宠物测试",
  });
  for (let i = 1; i <= 50; i++) {
    await new MessageRepository(db).create({
      id: ulid(),
      agentId: actor.id,
      conversationId: conv.id,
      conversationSeq: i,
      role: i % 2 === 1 ? "user" : "assistant",
      authorKind: i % 2 === 1 ? "user" : "ai",
      contentType: "text",
      content: i % 2 === 1 ? `第 ${i} 条用户测试消息，确认滚动位置保持。` : `第 ${i} 条虚构助手回复，用于填充可滚动历史列表。`,
      status: "complete",
    });
  }

  // Stream SSE tokens in 3 gradual chunks so we can verify pet does NOT reset mid-stream.
  const registry = new RuntimeRegistry().register("openai-compatible", () =>
    new OpenRouterRuntime({
      apiKey: "fictional",
      runtimeIdentity: "openai-compatible",
      baseUrl: "https://fixture.example/v1",
      fetchImpl: async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            const chunks = ["慢慢来，", "我在看你", "打字呢。"];
            for (const c of chunks) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`),
              );
              await new Promise((r) => setTimeout(r, 90));
            }
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ usage: { prompt_tokens: 37, completion_tokens: 9, total_tokens: 46, prompt_tokens_details: { cached_tokens: 5 } }, choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    }),
  );

  app = buildApp({
    db,
    logger: false,
    secretStore: secret,
    runtimeRegistry: registry,
    config: loadConfig({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + "/avatars",
    }),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const backendPort = app.server.address().port;
  server = makeConnectedServer({ backendPort });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;

  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "no-preference",
  });
  await context.addCookies([
    { name: "yanlan_session", value: session.token, url: base, httpOnly: true, sameSite: "Strict" },
  ]);

  page = await context.newPage();
  const pageErrors = [];
  const petRequests = [];
  page.on("pageerror", (e) => pageErrors.push(e.stack || e.message));
  page.on("request", (req) => {
    const u = new URL(req.url());
    if (u.pathname.startsWith("/pets/")) petRequests.push(u.pathname + u.search);
  });

  await page.goto(base);
  await page.locator("#yl-splash").waitFor({ state: "detached" });
  const openBtn = page.locator(`[data-action=open-chat][data-id="${conv.id}"]`);
  if (await openBtn.count()) await openBtn.click();
  await page.locator(".composer form").waitFor();
  await page.locator("[data-composer-pet]").waitFor();
  await page.waitForFunction(() => {
    const img = document.querySelector("[data-composer-pet] img");
    return img && img.complete && img.naturalWidth > 0;
  });

  // 1. Codex initial static idle + geometry on upper-left rounded border
  const initState = await page.evaluate(() => {
    const pet = document.querySelector("[data-composer-pet]");
    const img = pet.querySelector("img");
    const form = document.querySelector(".composer form");
    const plus = form.querySelector("[data-action=attach]");
    const composer = document.querySelector(".composer");
    const pr = pet.getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    const fr = form.getBoundingClientRect();
    const cr = composer.getBoundingClientRect();
    const plusR = plus.getBoundingClientRect();
    return {
      char: pet.dataset.petCharacter,
      phase: pet.dataset.petPhase,
      src: new URL(img.src).pathname + new URL(img.src).search,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      imgBottom: ir.bottom,
      width: ir.width, height: ir.height,
      formTop: fr.top,
      petCenterXRatio: (pr.left + pr.width / 2 - fr.left) / fr.width,
      petWidth: pr.width,
      petHeight: pr.height,
      composerBottom: cr.bottom,
      plusTop: plusR.top,
      petOverlapPlus: !(pr.right < plusR.left || pr.left > plusR.right || pr.bottom <= plusR.top),
      scrollY: window.scrollY,
      docScrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  pass(
    "Codex static idle mounts cleanly on composer upper-left border without overlapping + button or overflowing",
    initState.char === "codex" &&
      initState.phase === "idle" &&
      initState.src.startsWith("/pets/codex/idle-static.png?rev=") &&
      initState.naturalWidth === 192 &&
      initState.naturalHeight === 208 &&
      Math.abs(initState.imgBottom - initState.formTop) <= 4 &&
      initState.petCenterXRatio >= 0.08 &&
      initState.petCenterXRatio <= 0.25 &&
      !initState.petOverlapPlus &&
      Math.abs(initState.composerBottom - 844) <= 2 &&
      initState.scrollY === 0 &&
      initState.docScrollHeight === 844 &&
      !initState.overflowX,
    JSON.stringify(initState),
  );
  await page.screenshot({ path: `${out}/01-chat-codex-idle-390.png` });

  // 2. Tap pet while textarea focused & draft present -> keeps focus & draft, plays animated GIF, rapid click interrupts
  const ta = page.locator(".composer textarea");
  await ta.focus();
  await ta.fill("不要丢失这段草稿");
  const unreadMessage = await new MessageRepository(db).create({
    id:ulid(), agentId:actor.id, conversationId:conv.id, conversationSeq:51,
    role:"assistant", authorKind:"ai", contentType:"text", content:"未读刷新测试", status:"complete",
  });
  const inputBeforeRefresh = await ta.elementHandle();
  await ta.evaluate(el => el.setSelectionRange(2, 4));
  await page.route("**/api/v1/android-push/unread", route => route.fulfill({ json: {
    conversations:[{conversation_id:conv.id,agent_id:actor.id,unread:1,last_message_seq:51,latest_at:new Date().toISOString()}]
  }}));
  await page.evaluate(() => window.YanlanNewMessages.poll());
  await page.locator(`article[data-message="${unreadMessage.id}"]`).waitFor();
  pass("Unread refresh preserves the focused composer, draft and selection",
    await inputBeforeRefresh.evaluate(el => el === document.activeElement && el.value === "不要丢失这段草稿" && el.selectionStart === 2 && el.selectionEnd === 4));
  await page.unroute("**/api/v1/android-push/unread");
  const msgCountBeforePoke = await page.locator("article.message").count();
  await page.locator("[data-composer-pet]").click();
  await page.waitForFunction(() => document.querySelector("[data-composer-pet]")?.dataset.petPhase === "action");
  const afterPoke = await page.evaluate(() => {
    const pet = document.querySelector("[data-composer-pet]");
    const img = pet.querySelector("img");
    return {
      phase: pet.dataset.petPhase,
      action: pet.dataset.petAction,
      src: new URL(img.src).pathname + new URL(img.src).search,
      activeTag: document.activeElement?.tagName,
      draft: document.querySelector(".composer textarea")?.value,
      msgCount: document.querySelectorAll("article.message").length,
    };
  });
  await page.waitForFunction(() => {
    const img = document.querySelector("[data-composer-pet] img");
    return img && img.complete && img.naturalWidth > 0;
  });
  await page.screenshot({ path: `${out}/02-chat-codex-action-390.png` });
  await page.locator("[data-composer-pet]").click();
  const secondAction = await page.locator("[data-composer-pet]").getAttribute("data-pet-action");
  pass(
    "Poking Codex immediately starts GIF, keeps textarea focus/draft, sends zero messages, and rapid tap switches action",
    afterPoke.phase === "action" &&
      afterPoke.src.includes(".gif?rev=") &&
      afterPoke.activeTag === "TEXTAREA" &&
      afterPoke.draft === "不要丢失这段草稿" &&
      afterPoke.msgCount === msgCountBeforePoke &&
      secondAction !== afterPoke.action,
    JSON.stringify({ afterPoke, secondAction }),
  );
  await ta.fill("");

  const list = page.locator("#messages");
  const distanceFromBottom = () => list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await ta.focus();
  await page.setViewportSize({ width: 390, height: 520 });
  await page.waitForFunction(() => document.documentElement.dataset.keyboardOpen === "true");
  pass("Latest message stays in view when keyboard opens on a long chat", Math.abs(await distanceFromBottom()) <= 2);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.documentElement.dataset.keyboardOpen === "false");
  await list.evaluate(el => { el.scrollTop = 300; });
  await page.waitForTimeout(60);
  await page.setViewportSize({ width: 390, height: 520 });
  await page.waitForFunction(() => document.documentElement.dataset.keyboardOpen === "true");
  pass("Keyboard preserves the reading position in older messages", Math.abs(await list.evaluate(el=>el.scrollTop) - 300) <= 2);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.documentElement.dataset.keyboardOpen === "false");

  // 3. Soft keyboard stress cycles (3x resizes-content + 3x resizes-visual with offsetTop)
  await page.evaluate(() => {
    const list = document.getElementById("messages");
    list.scrollTop = 25;
  });
  const sparkBefore = await page.evaluate(() => {
    const r = document.getElementById("floatingSpark").getBoundingClientRect();
    return { x: r.left, y: r.top, stored: localStorage.getItem("yanlan.diary.live.spark.v1") };
  });

  // 3 cycles of resizes-content (focus retained on close!)
  await ta.focus();
  for (let i = 0; i < 3; i++) {
    await page.setViewportSize({ width: 390, height: 520 });
    await page.waitForTimeout(80);
    const openM = await page.evaluate(() => {
      const cr = document.querySelector(".composer").getBoundingClientRect();
      const fr = document.querySelector(".composer form").getBoundingClientRect();
      const ir = document.querySelector("[data-composer-pet] img").getBoundingClientRect();
      const sr = document.getElementById("floatingSpark").getBoundingClientRect();
      return {
        appVh: getComputedStyle(document.documentElement).getPropertyValue("--app-vh").trim(),
        kbOpen: document.documentElement.dataset.keyboardOpen,
        composerBottom: cr.bottom,
        petOnFormTop: Math.abs(ir.bottom - fr.top),
        sparkBottom: sr.bottom,
        scrollY: window.scrollY,
      };
    });
    pass(
      `resizes-content cycle ${i + 1} open sticks composer flush to 520px with anchored pet and clamped spark`,
      openM.appVh === "520px" &&
        openM.kbOpen === "true" &&
        Math.abs(openM.composerBottom - 520) <= 2 &&
        openM.petOnFormTop <= 4 &&
        openM.sparkBottom <= 520 &&
        openM.scrollY === 0,
      JSON.stringify(openM),
    );
    if (i === 0) await page.screenshot({ path: `${out}/03-keyboard-open-390.png` });

    // Restore viewport WITHOUT blurring textarea (simulates Android Back / IME dismiss)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(80);
    const closedM = await page.evaluate(() => {
      const cr = document.querySelector(".composer").getBoundingClientRect();
      const sr = document.getElementById("floatingSpark").getBoundingClientRect();
      return {
        appVh: getComputedStyle(document.documentElement).getPropertyValue("--app-vh").trim(),
        kbOpen: document.documentElement.dataset.keyboardOpen,
        composerBottom: cr.bottom,
        scrollY: window.scrollY,
        docScrollHeight: document.documentElement.scrollHeight,
        activeTag: document.activeElement?.tagName,
        sparkY: sr.top,
        messagesScrollTop: document.getElementById("messages").scrollTop,
      };
    });
    pass(
      `resizes-content cycle ${i + 1} close recovers full 844px while textarea focused & preserves scrollTop/spark`,
      closedM.appVh === "844px" &&
        closedM.kbOpen === "false" &&
        Math.abs(closedM.composerBottom - 844) <= 2 &&
        closedM.scrollY === 0 &&
        closedM.docScrollHeight === 844 &&
        closedM.activeTag === "TEXTAREA" &&
        Math.abs(closedM.sparkY - sparkBefore.y) <= 1 &&
        closedM.messagesScrollTop < 100,
      JSON.stringify(closedM),
    );
    if (i === 0) await page.screenshot({ path: `${out}/04-keyboard-closed-recovery-390.png` });
  }

  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(60);
  // 3 cycles of resizes-visual (innerHeight stays 844 while visualViewport shrinks + pans offsetTop)
  await page.evaluate(() => {
    window.__realVisualViewportDesc = Object.getOwnPropertyDescriptor(window, "visualViewport") || null;
    window.__realVisualViewportProtoDesc = Object.getOwnPropertyDescriptor(Window.prototype, "visualViewport") || null;
  });
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => {
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: {
          width: 390,
          height: 500,
          offsetLeft: 0,
          offsetTop: 95,
          scale: 1,
          addEventListener() {},
        },
      });
      window.YanlanViewport.sync("test-vv-open");
    });
    const vvOpen = await page.evaluate(() => {
      const appRect = document.getElementById("app").getBoundingClientRect();
      const cr = document.querySelector(".composer").getBoundingClientRect();
      const sr = document.getElementById("floatingSpark").getBoundingClientRect();
      return {
        appTop: appRect.top,
        appBottom: appRect.bottom,
        composerBottom: cr.bottom,
        sparkTop: sr.top,
        sparkBottom: sr.bottom,
        kbOpen: document.documentElement.dataset.keyboardOpen,
      };
    });
    pass(
      `resizes-visual + offsetTop cycle ${i + 1} keeps composer flush at visual bottom (595px) with zero gap`,
      Math.abs(vvOpen.appTop - 95) <= 1 &&
        Math.abs(vvOpen.appBottom - 595) <= 1 &&
        Math.abs(vvOpen.composerBottom - 595) <= 2 &&
        vvOpen.sparkTop >= 95 &&
        vvOpen.sparkBottom <= 595 &&
        vvOpen.kbOpen === "true" && Math.abs(await distanceFromBottom()) <= 2,
      JSON.stringify(vvOpen),
    );

    await page.evaluate(() => {
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: {
          width: 390,
          height: 844,
          offsetLeft: 0,
          offsetTop: 0,
          scale: 1,
          addEventListener() {},
        },
      });
      window.YanlanViewport.sync("test-vv-close");
    });
    const vvClosed = await page.evaluate(() => ({
      appTop: document.getElementById("app").getBoundingClientRect().top,
      composerBottom: document.querySelector(".composer").getBoundingClientRect().bottom,
      kbOpen: document.documentElement.dataset.keyboardOpen,
      sparkStored: localStorage.getItem("yanlan.diary.live.spark.v1"),
    }));
    pass(
      `resizes-visual cycle ${i + 1} restores full screen and never corrupts spark localStorage`,
      Math.abs(vvClosed.appTop) <= 1 &&
        Math.abs(vvClosed.composerBottom - 844) <= 2 &&
        vvClosed.kbOpen === "false" &&
        vvClosed.sparkStored === sparkBefore.stored,
      JSON.stringify(vvClosed),
    );
  }
  await page.evaluate(() => {
    if (window.__realVisualViewportDesc) {
      Object.defineProperty(window, "visualViewport", window.__realVisualViewportDesc);
    } else {
      delete window.visualViewport;
    }
    window.YanlanViewport.sync("test-vv-restore");
  });

  // Multiline textarea growth + sticker drawer + orientation check
  await ta.fill("第一行\n第二行\n第三行\n第四行");
  await page.waitForTimeout(50);
  const multi = await page.evaluate(() => {
    const fr = document.querySelector(".composer form").getBoundingClientRect();
    const ir = document.querySelector("[data-composer-pet] img").getBoundingClientRect();
    return { formH: fr.height, petDelta: Math.abs(ir.bottom - fr.top) };
  });
  pass(
    "Multiline composer growth keeps pet seated flush on top border",
    multi.formH > 100 && multi.petDelta <= 4,
    JSON.stringify(multi),
  );
  await page.locator(".sticker-toggle").click();
  await page.locator(".sticker-drawer:not([hidden])").waitFor();
  pass(
    "Sticker drawer opens cleanly with composer bottom flush at 844",
    Math.abs((await page.locator(".composer").boundingBox()).y + (await page.locator(".composer").boundingBox()).height - 844) <= 2,
  );
  await page.locator(".sticker-toggle").click();

  // Landscape orientation switch & restore
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(80);
  pass(
    "Landscape orientation updates --app-vh to 390px and keeps composer flush",
    (await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--app-vh").trim())) === "390px" &&
      Math.abs((await page.locator(".composer").boundingBox()).y + (await page.locator(".composer").boundingBox()).height - 390) <= 2,
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(80);

  // 4. SSE streaming tokens must NOT rebuild or reset pet animation
  await ta.fill("测试流式不重置小宠物");
  await page.evaluate(() => {
    window.__petBtnRef = document.querySelector("[data-composer-pet]");
  });
  await page.locator("[data-composer-pet]").click();
  await page.waitForFunction(() => document.querySelector("[data-composer-pet]")?.dataset.petPhase === "action");
  const genBeforeStream = await page.evaluate(() => window.YanlanComposerPet.getActiveState()?.generation);
  await page.evaluate(() => {
    const oldReply = document.querySelector("#messages article.assistant");
    window.oldPanelChanges = 0;
    new MutationObserver(records => { window.oldPanelChanges += records.length; })
      .observe(oldReply, { subtree: true, attributes: true, attributeFilter: ["aria-busy","aria-expanded","hidden"] });
  });
  let releaseSync;
  const syncGate = new Promise(resolve => { releaseSync = resolve; });
  const syncUrl = "**/conversations/" + conv.id + "/messages?limit=50";
  await page.route(syncUrl, async route => {
    await syncGate;
    await route.fulfill({status:503,json:{error:{message:"模拟消息同步失败"}}});
  });
  await page.locator(".composer button.send").click();
  await page.waitForFunction(() => document.body.innerText.includes("慢慢来"));
  pass("Sending and streaming leave historical reply panels untouched", await page.evaluate(() => window.oldPanelChanges === 0));
  const duringStream = await page.evaluate(() => ({
    sameDomNode: document.querySelector("[data-composer-pet]") === window.__petBtnRef,
    gen: window.YanlanComposerPet.getActiveState()?.generation,
  }));
  await page.waitForFunction((cId) => !window.YanlanDiaryLive.flowRunning(cId), conv.id);
  pass("Completed stream clears indicator before history synchronization",
    await page.locator(".ink-status").count() === 0 && await page.getByText("慢慢来", {exact:false}).count() > 0);
  const footer = page.locator("article.assistant").last().locator(".reply-footer");
  await footer.getByRole("button", {name:"重新生成"}).waitFor();
  pass("Final usage, server timestamp and regenerate control appear with history still blocked",
    (await footer.locator(".reply-usage").innerText()).includes("↑37 tokens ↓9 tokens 5 cache read") &&
    Boolean(await footer.locator("time.reply-time").getAttribute("datetime")));
  const syncResponse = page.waitForResponse(r => r.url().includes("/messages?limit=50") && r.status() === 503);
  releaseSync();
  await syncResponse;
  await page.unroute(syncUrl);
  pass("History sync failure leaves completed text visible and stop control cleared",
    await page.locator(".composer [data-action=stop]").count() === 0 && await page.getByText("慢慢来", {exact:false}).count() > 0);
  pass(
    "SSE streaming tokens never rebuild pet DOM or reset active animation generation",
    duringStream.sameDomNode && duringStream.gen === genBeforeStream,
    JSON.stringify({ genBeforeStream, duringStream }),
  );

  // 5. Voice mode hides pet; exiting restores; Visibility hidden resets to static idle
  await page.locator(".voice-mic").click();
  pass("Voice mode hides composer pet", await page.locator("[data-composer-pet]").isHidden());
  await page.locator(".voice-keyboard").click();
  pass("Leaving voice mode restores composer pet", await page.locator("[data-composer-pet]").isVisible());

  // 6. Appearance page segmented control, alignment, Spark OFF independence, persistence across reload
  await page.locator('[data-action="home"]').click();
  await page.waitForFunction(() => (document.querySelector(".home-carousel")?.clientWidth || 0) > 0);
  await page.locator(".home-carousel").evaluate((el) => {
    const b = el.querySelector('[data-shortcut="appearance"]');
    el.scrollTo({ left: ([...el.children].indexOf(b) * el.clientWidth) / 3, behavior: "instant" });
  });
  await page.waitForFunction(
    () => document.querySelector('[data-shortcut="appearance"]')?.getAttribute("aria-current") === "true",
  );
  await page.locator('[data-shortcut="appearance"]').click();
  await page.locator(".appearance-form").waitFor();
  await page.waitForFunction(() => !document.querySelector("[data-composer-pet]"));
  pass("Leaving chat removes composer pet", true);

  const appearanceMetrics = await page.evaluate(() => {
    const form = document.querySelector(".appearance-form");
    const rows = [...form.children].map((el) => ({ tag: el.tagName, cls: el.className, text: el.textContent.trim().slice(0, 20) }));
    const sparkCtrl = form.querySelector(".pencil-switch").getBoundingClientRect();
    const fontCtrl = form.querySelector(".appearance-row .sketch-field").getBoundingClientRect();
    const petRow = form.querySelector(".appearance-pet-row").getBoundingClientRect();
    const seg = form.querySelector(".pet-segmented").getBoundingClientRect();
    const radios = [...form.querySelectorAll('[data-composer-pet-control] [role="radio"]')];
    const r0 = radios[0].getBoundingClientRect();
    const r1 = radios[1].getBoundingClientRect();
    return {
      rows,
      rightAlignedDelta: Math.max(Math.abs(seg.right - fontCtrl.right), Math.abs(seg.right - (sparkCtrl.right - 4))),
      petRowLeftText: form.querySelector("#composer-pet-label").textContent.trim(),
      equalWidthDelta: Math.abs(r0.width - r1.width),
      codexChecked: radios[0].getAttribute("aria-checked"),
      clawdChecked: radios[1].getAttribute("aria-checked"),
      petRowHeight: petRow.height,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  await page.screenshot({ path: `${out}/05-appearance-390.png` });
  pass(
    "Appearance page places 小宠物 [ Codex | Clawd ] below 字体大小 with single equal-width segmented control",
    appearanceMetrics.petRowLeftText === "小宠物" &&
      appearanceMetrics.rows[1].cls.includes("appearance-row") &&
      appearanceMetrics.rows[2].cls.includes("appearance-pet-row") &&
      appearanceMetrics.equalWidthDelta <= 1.5 &&
      appearanceMetrics.codexChecked === "true" &&
      appearanceMetrics.clawdChecked === "false" &&
      !appearanceMetrics.overflowX,
    JSON.stringify(appearanceMetrics),
  );

  // Turn Spark OFF, switch to Clawd via ArrowRight keyboard navigation, wait for save
  await page.getByRole("switch", { name: "Spark" }).uncheck();
  await page.waitForFunction(() => document.querySelector(".switch-save-status")?.textContent === "已保存到服务器");
  const codexRadio = page.locator('[data-composer-pet-control] [data-pet="codex"]');
  await codexRadio.focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(
    () =>
      document.querySelector('[data-composer-pet-control] [data-pet="clawd"]')?.getAttribute("aria-checked") === "true" &&
      document.querySelector(".inline-status")?.textContent === "已保存",
  );

  // Reload page to confirm DB preference persistence
  await page.reload();
  await page.locator("#yl-splash").waitFor({ state: "detached" });
  const openBtnAfterReload = page.locator(`[data-action=open-chat][data-id="${conv.id}"]`);
  if (await openBtnAfterReload.count()) await openBtnAfterReload.click();
  await page.locator("[data-composer-pet]").waitFor();
  await page.waitForFunction(() => {
    const img = document.querySelector("[data-composer-pet] img");
    return img && img.complete && img.naturalWidth > 0;
  });

  const clawdIdle = await page.evaluate(() => {
    const pet = document.querySelector("[data-composer-pet]");
    const img = pet.querySelector("img");
    const fr = document.querySelector(".composer form").getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    const sparkHidden = document.getElementById("floatingSpark").hidden;
    return {
      char: pet.dataset.petCharacter,
      phase: pet.dataset.petPhase,
      src: new URL(img.src).pathname + new URL(img.src).search,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      imgBottom: ir.bottom,
      width: ir.width, height: ir.height,
      formTop: fr.top,
      sparkHidden,
    };
  });
  await page.screenshot({ path: `${out}/06-chat-clawd-idle-390.png` });
  pass(
    "Clawd persists across reload, works independently with Spark OFF, and sits flush in static SVG idle",
    clawdIdle.char === "clawd" &&
      clawdIdle.phase === "idle" &&
      clawdIdle.src.startsWith("/pets/clawd/clawd.svg?rev=") &&
      clawdIdle.naturalWidth > 0 && clawdIdle.width === 40 && clawdIdle.height === 32 &&
      Math.abs(clawdIdle.imgBottom - clawdIdle.formTop) <= 4 &&
      clawdIdle.sparkHidden === true,
    JSON.stringify(clawdIdle),
  );

  for (let attempt = 0; attempt < 8; attempt += 1) {
    await page.locator("[data-composer-pet]").click();
    await page.waitForFunction(() => document.querySelector("[data-composer-pet]")?.dataset.petPhase === "action");
    const action = await page.locator("[data-composer-pet]").getAttribute("data-pet-action");
    if (action && action !== "lurking") break;
  }
  await page.waitForFunction(() => {
    const img = document.querySelector("[data-composer-pet] img");
    const box = img?.getBoundingClientRect();
    return img && img.complete && img.naturalWidth > 0 && box && box.height > 20;
  });
  await page.waitForTimeout(450);
  await page.screenshot({ path: `${out}/07-chat-clawd-action-390.png` });

  const petButton = page.locator("[data-composer-pet]");
  const anchor = () => petButton.evaluate(el => {
    const form = el.offsetParent;
    const css = getComputedStyle(el);
    return {x: parseFloat(css.left), expectedX: Math.max(54, Math.min(116, form.clientWidth * .155)) - 1,
      y: parseFloat(css.bottom), expectedY: form.clientHeight - .5, transform: css.transform};
  });
  const normalAnchor = await anchor();
  await petButton.hover();
  await page.mouse.down();
  const pressedAnchor = await anchor();
  await page.mouse.up();
  pass("Normal and pressed pet use the adjusted form anchor",
    Math.abs(normalAnchor.x - normalAnchor.expectedX) < .1 && Math.abs(normalAnchor.y - normalAnchor.expectedY) < .1 &&
    normalAnchor.transform === pressedAnchor.transform && normalAnchor.x === pressedAnchor.x && normalAnchor.y === pressedAnchor.y);
  // Multi-width overflow checks (360 / 390 / 430 / 1024)
  for (const w of [360, 390, 430, 1024]) {
    await page.setViewportSize({ width: w, height: 800 });
    await page.waitForTimeout(60);
    const layout = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      composerBottom: document.querySelector(".composer").getBoundingClientRect().bottom,
      petVisible: !document.querySelector("[data-composer-pet]").hidden,
    }));
    pass(
      `Width ${w}px has zero horizontal overflow and composer bottom flush at 800px`,
      !layout.overflowX && Math.abs(layout.composerBottom - 800) <= 2 && layout.petVisible,
      JSON.stringify(layout),
    );
  }

  // Verify no random cache-busting query params were ever sent for /pets/*
  const badPetReqs = petRequests.filter((p) => !/^\S+\?rev=[a-f0-9]+$|^\S+\?rev=\d+$/.test(p));
  pass("All /pets/* requests use stable rev query only", badPetReqs.length === 0, JSON.stringify({ petRequests, badPetReqs }));
  pass("Zero page errors", pageErrors.length === 0, JSON.stringify(pageErrors));

  await writeFile(`${out}/evidence.json`, JSON.stringify({ checks, petRequests }, null, 2));
  console.log("ALL BROWSER CHECKS PASSED:", checks.length);
} catch (err) {
  await page?.screenshot({ path: `${out}/failure.png` }).catch(() => {});
  throw err;
} finally {
  await browser?.close();
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await app?.close();
  await pool.end();
  await admin.query("DROP DATABASE " + pg.escapeIdentifier(dbName));
  await admin.end();
  await rm(dir, { recursive: true, force: true });
}
