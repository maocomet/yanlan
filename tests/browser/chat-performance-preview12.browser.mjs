import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
  GenerationRepository,
  GenerationMessageLinkRepository,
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
const dbName = "yanlan_perf_p12_" + randomBytes(4).toString("hex") + "_test";
await admin.query("CREATE DATABASE " + pg.escapeIdentifier(dbName));
seed.pathname = "/" + dbName;

const pool = new pg.Pool({ connectionString: seed.href });
const db = createDb(pool);
const dir = await mkdtemp("/tmp/yanlan-perf-p12-");
const out = process.env.EVIDENCE_DIR || "/tmp/yanlan-perf-p12-evidence";
await mkdir(out, { recursive: true });

const checks = [];
function pass(name, condition, detail) {
  assert.ok(condition, detail ? `${name}: ${detail}` : name);
  checks.push(name);
  console.log("PASS", name);
}

let app, server, browser, page;
let mockMode = "normal"; // "normal" | "multi_output"

try {
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  const user = await new UserAccountRepository(db).create({
    username: "fictional-p12-owner",
    passwordHash: "unused",
  });
  const session = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
  const secret = new InMemorySecretStore(randomBytes(32).toString("base64"));
  const actor = await new ActorRepository(db).create({
    name: "虚构性能伙伴",
    slug: "fictional-p12-partner",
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
    [{ modelId: "fixture-model", contextLength: 32768, supportsTools: true }],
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

  const convRepo = new ConversationRepository(db);
  const msgRepo = new MessageRepository(db);
  const genRepo = new GenerationRepository(db);
  const linkRepo = new GenerationMessageLinkRepository(db);

  const otherConv = await convRepo.create({ agentId: actor.id, title: "虚构对照切换对话" });
  const conv = await convRepo.create({ agentId: actor.id, title: "虚构长对话主聊" });

  // 60 messages in main long conversation
  for (let i = 1; i <= 60; i++) {
    await msgRepo.create({
      id: ulid(),
      agentId: actor.id,
      conversationId: conv.id,
      conversationSeq: i,
      role: i % 2 === 1 ? "user" : "assistant",
      authorKind: i % 2 === 1 ? "user" : "ai",
      contentType: "text",
      content: i % 2 === 1 ? `第 ${i} 条虚构长对话用户消息` : `第 ${i} 条虚构长对话助手消息`,
      status: "complete",
    });
  }
  await msgRepo.create({
    id: ulid(),
    agentId: actor.id,
    conversationId: otherConv.id,
    conversationSeq: 1,
    role: "user",
    authorKind: "user",
    contentType: "text",
    content: "另一个对话的虚构消息",
    status: "complete",
  });

  const registry = new RuntimeRegistry().register("openai-compatible", () => {
    const inner = new OpenRouterRuntime({
      apiKey: "fictional",
      runtimeIdentity: "openai-compatible",
      baseUrl: "https://fixture.example/v1",
      fetchImpl: async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            const text = "单段虚构流畅回复。";
            for (const part of [text.slice(0, 4), text.slice(4)]) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`),
              );
              await new Promise((r) => setTimeout(r, 60));
            }
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  usage: {
                    prompt_tokens: 41,
                    completion_tokens: 13,
                    total_tokens: 54,
                    prompt_tokens_details: { cached_tokens: 7 },
                  },
                  choices: [{ delta: {}, finish_reason: "stop" }],
                })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    return {
      runtimeType: "openai-compatible",
      generate: (req, deps) => inner.generate(req, deps),
      abort: (id) => inner.abort(id),
      status: () => inner.status(),
      usage: (id) => inner.usage(id),
      async stream(req, deps) {
        if (mockMode !== "multi_output") return inner.stream(req, deps);
        const g = req.generationId;
        const m1 = ulid();
        const m2 = ulid();
        const usage = {
          inputTokens: 41,
          outputTokens: 13,
          totalTokens: 54,
          cacheReadTokens: 7,
          accuracy: "official",
          derivedFields: [],
          estimatedFields: [],
        };
        await deps.sink("generation.started", {
          generation_id: g,
          agent_id: req.agentId,
          conversation_id: req.conversationId,
          runtime_type: "openai-compatible",
          provider: "openai-compatible",
          model: req.model,
          started_at: new Date().toISOString(),
        });
        await deps.sink("message.started", { generation_id: g, message_id: m1, seq_in_generation: 1 });
        await deps.sink("text.delta", { generation_id: g, message_id: m1, delta: "第一段虚构中间回复。" });
        await deps.sink("message.completed", {
          generation_id: g,
          message_id: m1,
          role: "assistant",
          content: "第一段虚构中间回复。",
          seq: 1,
        });
        await new Promise((r) => setTimeout(r, 60));
        await deps.sink("message.started", { generation_id: g, message_id: m2, seq_in_generation: 2 });
        await deps.sink("text.delta", { generation_id: g, message_id: m2, delta: "第二段虚构最终回复。" });
        await deps.sink("message.completed", {
          generation_id: g,
          message_id: m2,
          role: "assistant",
          content: "第二段虚构最终回复。",
          seq: 2,
        });
        await deps.sink("generation.completed", {
          generation_id: g,
          status: "completed",
          message_ids: [m1, m2],
          usage,
          finished_at: new Date().toISOString(),
        });
        return { status: "completed", messageIds: [m1, m2], usage, error: null };
      },
    };
  });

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
  server = makeConnectedServer({ backendPort: app.server.address().port });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;

  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
    reducedMotion: "no-preference",
  });
  await context.addCookies([
    { name: "yanlan_session", value: session.token, url: base, httpOnly: true, sameSite: "Strict" },
  ]);

  page = await context.newPage();
  const pageErrors = [];
  const requestedUrls = [];
  page.on("pageerror", (e) => pageErrors.push(e.stack || e.message));
  page.on("request", (req) => requestedUrls.push(req.url()));

  await page.goto(base);
  await page.locator("#yl-splash").waitFor({ state: "detached" });
  // Switch to Clawd early to also verify resized Clawd geometry & streaming
  await page.evaluate(() => window.YanlanDiaryLive.composerPetChanged("clawd"));
  const openBtn = page.locator(`[data-action=open-chat][data-id="${conv.id}"]`);
  if (await openBtn.count()) await openBtn.click();
  await page.locator("#messages article.message").first().waitFor();
  assert.equal(await page.evaluate(() => window.YanlanDiaryLive.nativeContext().cid), conv.id);
  assert.equal(await page.locator("#messages article.message").count(), 50);

  // Fix 3: Idle > 6.2s produces ZERO /messages?order=desc&limit=1 requests
  const reqCountBeforeIdle = requestedUrls.length;
  await page.waitForTimeout(6200);
  const idleRequests = requestedUrls.slice(reqCountBeforeIdle);
  const wakeupPollingReqs = idleRequests.filter((u) => u.includes("order=desc") && u.includes("limit=1"));
  pass("Idle chat for >6s sends 0 messages?order=desc&limit=1 polling requests", wakeupPollingReqs.length === 0, JSON.stringify(wakeupPollingReqs));

  // Fix 4: Verify resized Clawd action GIF naturalWidth=324, naturalHeight=218, flush anchor
  for (let i = 0; i < 6; i++) {
    await page.locator("[data-composer-pet]").click();
    await page.waitForFunction(() => document.querySelector("[data-composer-pet]")?.dataset.petPhase === "action");
    const act = await page.locator("[data-composer-pet]").getAttribute("data-pet-action");
    if (act && act !== "lurking") break;
  }
  await page.waitForFunction(() => {
    const img = document.querySelector("[data-composer-pet] img");
    return img && img.complete && img.naturalWidth > 0;
  });
  const clawdActionMetrics = await page.evaluate(() => {
    const pet = document.querySelector("[data-composer-pet]");
    const img = pet.querySelector("img");
    const fr = document.querySelector(".composer form").getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    return {
      action: pet.dataset.petAction,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      width: ir.width,
      height: ir.height,
      bottomDelta: Math.abs(ir.bottom - fr.top),
    };
  });
  await page.screenshot({ path: `${out}/clawd-324-action-390.png` });
  pass(
    "Resized Clawd GIF loads at 324x218 with flush composer border placement",
    clawdActionMetrics.naturalWidth === 324 &&
      clawdActionMetrics.naturalHeight === 218 &&
      Math.abs(clawdActionMetrics.width - 108) <= 0.5 &&
      Math.abs(clawdActionMetrics.height - 73) <= 0.5 &&
      clawdActionMetrics.bottomDelta <= 4,
    JSON.stringify(clawdActionMetrics),
  );

  // Fix 1: Long conversation + multiple outputs + blocked/failing history sync
  mockMode = "multi_output";
  let releaseSync1;
  const syncGate1 = new Promise((r) => { releaseSync1 = r; });
  const syncPattern = "**/conversations/" + conv.id + "/messages?limit=50";
  await page.route(syncPattern, async (route) => {
    await syncGate1;
    await route.fulfill({ status: 503, json: { error: { message: "模拟历史同步失败" } } });
  });
  const ta = page.locator(".composer textarea");
  await ta.fill("请测试长对话多输出终态");
  await page.locator(".composer button.send").click();
  await page.waitForFunction(() => document.body.innerText.includes("第二段虚构最终回复"));
  await page.waitForFunction((cId) => !window.YanlanDiaryLive.flowRunning(cId), conv.id);

  const multiOutCheck = await page.evaluate(() => {
    const articles = [...document.querySelectorAll("#messages article.assistant")];
    const lastTwo = articles.slice(-2);
    return {
      count: lastTwo.length,
      firstText: lastTwo[0]?.querySelector(".message-text")?.innerText || "",
      firstHasUsage: Boolean(lastTwo[0]?.querySelector(".reply-usage")),
      firstHasTime: Boolean(lastTwo[0]?.querySelector("time.reply-time")?.getAttribute("datetime")),
      firstHasRegen: Boolean(lastTwo[0]?.querySelector(".reply-versions")),
      secondText: lastTwo[1]?.querySelector(".message-text")?.innerText || "",
      secondUsage: lastTwo[1]?.querySelector(".reply-usage")?.innerText || "",
      secondHasTime: Boolean(lastTwo[1]?.querySelector("time.reply-time")?.getAttribute("datetime")),
      secondHasRegen: Boolean(lastTwo[1]?.querySelector(".reply-versions")),
    };
  });
  pass(
    "Multi-output generation renders server timestamps on all outputs and usage+regenerate only on final output with history sync blocked",
    multiOutCheck.firstText.includes("第一段") &&
      !multiOutCheck.firstHasUsage &&
      multiOutCheck.firstHasTime &&
      !multiOutCheck.firstHasRegen &&
      multiOutCheck.secondText.includes("第二段") &&
      multiOutCheck.secondUsage.includes("↑41 tokens ↓13 tokens 7 cache read") &&
      multiOutCheck.secondHasTime &&
      multiOutCheck.secondHasRegen,
    JSON.stringify(multiOutCheck),
  );

  // Fast next turn BEFORE releasing turn 1's blocked sync!
  mockMode = "normal";
  await ta.fill("快速下一轮消息");
  await page.locator(".composer button.send").click();
  // Now release turn 1's failing sync while turn 2 is running/finishing
  releaseSync1();
  await page.waitForFunction(() => document.body.innerText.includes("单段虚构流畅回复"));
  await page.waitForFunction((cId) => !window.YanlanDiaryLive.flowRunning(cId), conv.id);
  await page.unroute(syncPattern);
  const afterFastTurn = await page.evaluate(() => {
    const last = [...document.querySelectorAll("#messages article.assistant")].at(-1);
    return {
      text: last?.querySelector(".message-text")?.innerText || "",
      usage: last?.querySelector(".reply-usage")?.innerText || "",
      hasRegen: Boolean(last?.querySelector(".reply-versions")),
    };
  });
  pass(
    "Fast next turn is not overwritten when earlier blocked history sync settles",
    afterFastTurn.text.includes("单段虚构流畅回复") &&
      afterFastTurn.usage.includes("↑41 tokens ↓13 tokens 7 cache read") &&
      afterFastTurn.hasRegen,
    JSON.stringify(afterFastTurn),
  );

  // Switch chat via back-to-sessions and back again
  async function openConvViaSessions(targetId) {
    await page.locator('header [data-action="back"]').click();
    await page.locator(`[data-action=open-chat][data-id="${targetId}"]`).click();
  }
  await openConvViaSessions(otherConv.id);
  await page.locator("#messages article.message").first().waitFor();
  pass("Switching to another chat keeps unrelated conversation isolated",
    !(await page.locator("#messages").innerText()).includes("单段虚构流畅回复"));
  await openConvViaSessions(conv.id);
  await page.locator("#messages article.assistant").last().locator(".reply-usage").waitFor();
  pass("Switching back displays completed reply metadata and regenerate control",
    (await page.locator("#messages article.assistant").last().locator(".reply-versions").count()) === 1);

  // Fix 3: Foreground completed proactive/wakeup message via 15s unread poll & visibilitychange local reconciliation
  await ta.focus();
  await ta.fill("别丢草稿内容");
  await ta.evaluate((el) => {
    el.setSelectionRange(2, 5);
    window.__taRef = el;
    window.__histArticleRef = document.querySelector("#messages article.message");
  });

  // Helper to create a completed wakeup message in isolated DB
  async function insertCompletedWakeup(seqNum, label, bodyText) {
    const runId = ulid();
    const wakeMsg = await msgRepo.create({
      id: ulid(),
      agentId: actor.id,
      conversationId: conv.id,
      conversationSeq: seqNum,
      role: "assistant",
      authorKind: "ai",
      contentType: "text",
      content: bodyText,
      sourceEvent: { kind: "wakeup_trigger", wakeup_run_id: runId, name: label },
      status: "complete",
    });
    const wakeGen = await genRepo.create({
      conversationId: conv.id,
      agentId: actor.id,
      status: "completed",
      runtimeSnapshot: { runtime_type: "openai-compatible", wakeup: { runId } },
      systemPromptSnapshot: "虚构唤醒",
    });
    await linkRepo.create({
      generationId: wakeGen.id,
      messageId: wakeMsg.id,
      direction: "output",
      seqInGeneration: 1,
      isTrigger: false,
      roleSnapshot: "assistant",
      contentSnapshot: bodyText,
    });
    return wakeMsg;
  }

  // Max seq right now: let's query DB for exact max seq
  const maxSeqRow = (await pool.query("SELECT max(conversation_seq)::int AS s FROM message WHERE conversation_id=$1", [conv.id])).rows[0];
  const wake1 = await insertCompletedWakeup(maxSeqRow.s + 1, "午后提醒", "虚构主动消息一号");
  await page.evaluate(() => window.YanlanNewMessages.poll());
  await page.locator(`article[data-message="${wake1.id}"]`).waitFor();
  const afterPollFocus = await page.evaluate(() => {
    const taEl = document.querySelector(".composer textarea");
    return {
      sameTa: taEl === window.__taRef,
      focused: document.activeElement === window.__taRef,
      value: taEl?.value,
      selStart: taEl?.selectionStart,
      selEnd: taEl?.selectionEnd,
      histConnected: window.__histArticleRef?.isConnected,
    };
  });
  pass(
    "Foreground 15s unread poll surfaces completed proactive message via local reconcile while keeping focus, selection, draft and history DOM",
    afterPollFocus.sameTa &&
      afterPollFocus.focused &&
      afterPollFocus.value === "别丢草稿内容" &&
      afterPollFocus.selStart === 2 &&
      afterPollFocus.selEnd === 5 &&
      afterPollFocus.histConnected,
    JSON.stringify(afterPollFocus),
  );

  // Foreground return (visibilitychange) local reconcile test
  const wake2 = await insertCompletedWakeup(maxSeqRow.s + 2, "傍晚问候", "虚构切回前台主动消息二号");
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.locator(`article[data-message="${wake2.id}"]`).waitFor();
  const afterVisFocus = await page.evaluate(() => {
    const taEl = document.querySelector(".composer textarea");
    return {
      sameTa: taEl === window.__taRef,
      focused: document.activeElement === window.__taRef,
      value: taEl?.value,
      selStart: taEl?.selectionStart,
      selEnd: taEl?.selectionEnd,
      histConnected: window.__histArticleRef?.isConnected,
    };
  });
  pass(
    "Returning to foreground (visibilitychange) reconciles proactive message locally without losing focus, selection, draft or history DOM",
    afterVisFocus.sameTa &&
      afterVisFocus.focused &&
      afterVisFocus.value === "别丢草稿内容" &&
      afterVisFocus.selStart === 2 &&
      afterVisFocus.selEnd === 5 &&
      afterVisFocus.histConnected,
    JSON.stringify(afterVisFocus),
  );

  // Fix 3: Preserved 5s unconfirmed send-receipt recovery check
  // Intercept POST /generations once with 503 so attempt stays pending with saved user message,
  // then fulfill server-side generation linked to that saved message and wait ~5.5s for 5s timer recovery.
  await ta.fill("");
  let interceptedGenFail = false;
  await page.route("**/conversations/" + conv.id + "/generations", async (route) => {
    if (!interceptedGenFail) {
      interceptedGenFail = true;
      await route.fulfill({ status: 503, json: { error: { message: "模拟回执断网" } } });
    } else {
      await route.continue();
    }
  });
  await ta.fill("测试未确认发信回执恢复");
  const [msgSavedResp, genFailResp] = await Promise.all([
    page.waitForResponse((r) => r.url().includes(`/conversations/${conv.id}/messages`) && r.request().method() === "POST"),
    page.waitForResponse((r) => r.url().includes(`/conversations/${conv.id}/generations`) && r.request().method() === "POST"),
    page.locator(".composer button.send").click(),
  ]);
  assert.equal(msgSavedResp.status(), 201);
  assert.equal(genFailResp.status(), 503);
  await page.waitForFunction(() => document.querySelector(".composer-note")?.textContent?.includes("正在核对回复状态"));
  const savedUserRow = (
    await pool.query(
      "SELECT id, conversation_seq, content FROM message WHERE conversation_id=$1 AND content='测试未确认发信回执恢复' ORDER BY conversation_seq DESC LIMIT 1",
      [conv.id],
    )
  ).rows[0];
  assert.ok(savedUserRow, "Saved user message should exist in DB");
  const recoveredGen = await genRepo.create({
    conversationId: conv.id,
    agentId: actor.id,
    status: "completed",
    runtimeSnapshot: { runtime_type: "openai-compatible", model: "fixture-model" },
    systemPromptSnapshot: "虚构恢复",
  });
  await linkRepo.create({
    generationId: recoveredGen.id,
    messageId: savedUserRow.id,
    direction: "input",
    seqInGeneration: 1,
    isTrigger: true,
    roleSnapshot: "user",
    contentSnapshot: savedUserRow.content,
  });
  const recoveredReply = await msgRepo.create({
    id: ulid(),
    agentId: actor.id,
    conversationId: conv.id,
    conversationSeq: savedUserRow.conversation_seq + 1,
    role: "assistant",
    authorKind: "ai",
    contentType: "text",
    content: "虚构五秒回执恢复成功",
    status: "complete",
  });
  await linkRepo.create({
    generationId: recoveredGen.id,
    messageId: recoveredReply.id,
    direction: "output",
    seqInGeneration: 1,
    isTrigger: false,
    roleSnapshot: "assistant",
    contentSnapshot: recoveredReply.content,
  });
  await page.locator(`article[data-message="${recoveredReply.id}"]`).waitFor({ timeout: 12000 });
  pass(
    "Preserved 5s send-receipt recovery confirms saved message reply automatically",
    await page.locator(`article[data-message="${recoveredReply.id}"]`).isVisible(),
  );
  await page.unroute("**/conversations/" + conv.id + "/generations");

  // Multi-width overflow check with Clawd active
  for (const w of [360, 390, 430, 1024]) {
    await page.setViewportSize({ width: w, height: 800 });
    await page.waitForTimeout(50);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    pass(`Resized Clawd viewport width ${w}px has zero horizontal overflow`, !overflow);
  }

  pass("Zero page errors", pageErrors.length === 0, JSON.stringify(pageErrors));
  console.log("ALL PREVIEW12 BROWSER CHECKS PASSED:", checks.length);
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
