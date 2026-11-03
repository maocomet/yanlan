// Real authenticated paper UI + isolated PostgreSQL. No upstream model requests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { chromium } from "@playwright/test";
import { createDb } from "../../dist/db/db.js";
import { buildApp, getWakeupRunner } from "../../dist/server/app.js";
import { loadConfig } from "../../dist/config/load.js";
import { InMemorySecretStore } from "../../dist/secret/SecretStore.js";
import { RuntimeRegistry } from "../../dist/runtime/registry.js";
import { OpenRouterRuntime } from "../../dist/runtime/openrouter/runtime.js";
import {
  UserAccountRepository,
  DeviceSessionRepository,
  ActorRepository,
  AgentProfileRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  ConversationRepository,
} from "../../dist/repository/index.js";
import { DeviceSessionService } from "../../dist/auth/device-session.js";
import { makeConnectedServer } from "../../ui/diary/serve.mjs";
const seed = new URL(process.env.TEST_DATABASE_URL || "");
assert.equal(seed.pathname, "/" + process.env.TEST_DATABASE_NAME);
assert.match(seed.pathname, /_test$/);
const admin = new pg.Pool({ connectionString: seed.href }),
  name = "yanlan_wakeup_browser_" + randomBytes(5).toString("hex") + "_test";
await admin.query("CREATE DATABASE " + pg.escapeIdentifier(name));
seed.pathname = "/" + name;
const pool = new pg.Pool({ connectionString: seed.href }),
  db = createDb(pool);
let app,
  server,
  browser,
  mode = "send";
const checks = [];
const check = (label, value) => {
  assert.ok(value, label);
  checks.push(label);
  console.log("PASS " + label);
};
try {
  await migrate(drizzle(pool), { migrationsFolder: "drizzle" });
  const user = await new UserAccountRepository(db).create({
      username: "fictional-wakeup-browser",
      passwordHash: "unused",
    }),
    session = await new DeviceSessionService(
      new DeviceSessionRepository(db),
    ).issue(user.id, {});
  const a = await new ActorRepository(db).create({
    name: "虚构唤醒伙伴",
    slug: "fictional-wakeup-browser",
  });
  await new AgentProfileRepository(db).upsert({
    agentId: a.id,
    systemPrompt: "Fictional only",
    userManaged: { configuration_state: "ready" },
  });
  const secret = new InMemorySecretStore(randomBytes(32).toString("base64")),
    p = await new ProviderConnectionRepository(db).create({
      provider: "openai-compatible",
      name: "虚构模拟接口",
      baseUrl: "https://fixture.example/v1",
      apiKeyCiphertext: Buffer.from(await secret.encrypt("fictional-only")),
      keyRef: "fictional",
    });
  await new RuntimeConfigRepository(db).create({
    agentId: a.id,
    runtimeType: "openai-compatible",
    providerConnectionId: p.id,
    model: "fictional",
    params: {},
    capabilities: {
      tools: true,
      context_window_mode: "manual",
      context_window_tokens: 100000,
    },
  });
  const c = await new ConversationRepository(db).create({
      agentId: a.id,
      title: "虚构蓝莓灯塔",
    }),
    other = await new ConversationRepository(db).create({
      agentId: a.id,
      title: "虚构另一个聊天",
    });
  const registry = new RuntimeRegistry().register(
    "openai-compatible",
    (snap) =>
      new OpenRouterRuntime({
        params: snap.params,
        apiKey: "fictional",
        fetchImpl: async (_url, init) => {
          const wire = JSON.parse(String(init.body)),
            decided = wire.messages.some(
              (m) =>
                m.role === "tool" && String(m.content).includes('"action"'),
            );
          const delta = decided
            ? mode === "silent"
              ? {}
              : { content: "虚构主动问候，仅用于验收" }
            : {
                tool_calls: [
                  {
                    index: 0,
                    id: "fictional-decision",
                    type: "function",
                    function: {
                      name: "wakeup_decide",
                      arguments: JSON.stringify({ action: mode }),
                    },
                  },
                ],
              };
          return new Response(
            "data: " +
              JSON.stringify({
                choices: [
                  { delta, finish_reason: decided ? "stop" : "tool_calls" },
                ],
                usage: { prompt_tokens: 80, completion_tokens: 12 },
              }) +
              "\n\ndata: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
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
      HOST: "127.0.0.1",
      PORT: "3000",
      YANLAN_ATTACHMENT_DIR: "/tmp/yanlan-wakeup-browser-files",
      AVATAR_DATA_DIR: "/tmp/yanlan-wakeup-browser-avatars",
    }),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  server = makeConnectedServer({ backendPort: app.server.address().port });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  await context.addCookies([
    {
      name: "yanlan_session",
      value: session.token,
      url: base,
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  const page = await context.newPage(),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base);
  await page.locator("#yl-splash").waitFor({ state: "detached" });
  await page.waitForFunction(
    () =>
      document.querySelector(".home") ||
      document.querySelector("[data-action=home]"),
  );
  if (!(await page.locator(".home").count()))
    await page.locator("[data-action=home]").click();
  await page.locator(".home").waitFor();
  await page.locator(".home-carousel").evaluate((el) => {
    const b = el.querySelector("[data-shortcut=partners]");
    el.scrollTo({
      left: ([...el.children].indexOf(b) * el.clientWidth) / 3,
      behavior: "instant",
    });
  });
  await page.waitForFunction(
    () =>
      document
        .querySelector("[data-shortcut=partners]")
        ?.getAttribute("aria-current") === "true",
  );
  await page.waitForTimeout(250);
  await page.locator("[data-shortcut=partners]").click();
  await page
    .locator(`[data-action=partner][data-id="${a.id}"]`)
    .first()
    .click();
  await page.locator("[data-action=wakeups]").click();
  await page.getByRole("button", { name: "＋ 添加定时唤醒" }).click();
  const choose = async (label, value) => {
    const picker = page.locator("details.paper-choice").filter({ has: page.locator("summary", { hasText: new RegExp("^" + label + " ·") }) });
    if (!(await picker.evaluate(e => e.open))) await picker.locator(":scope > summary").click();
    await picker.getByRole("radio", { name: value, exact: true }).click();
  };
  check("new plan asks mode before revealing settings", !(await page.getByLabel("名称", { exact: true }).isVisible()) && !(await page.getByRole("button", { name: "保存计划", exact: true }).isVisible()));
  await choose("唤醒模式", "固定时间");
  await page.getByLabel("名称", { exact: true }).fill("虚构早安 <script>");
  await choose("绑定聊天", "虚构蓝莓灯塔 · …" + c.id.slice(-6));
  await choose("重复方式", "单次");
  check("time and date use keyboard text fields without native pickers", await page.getByLabel("当地时间", { exact: true }).getAttribute("type") === "text" && await page.getByLabel("日期", { exact: true }).getAttribute("type") === "text");
  await page.getByLabel("日期", { exact: true }).fill("2099-10-25");
  await page.getByLabel("当地时间", { exact: true }).fill("08:27");
  check("single fixed schedule allows manually entered date/time", await page.getByLabel("日期", { exact: true }).inputValue() === "2099-10-25");
  const repeatPicker = page.locator("details.paper-choice").filter({ has: page.locator("summary", { hasText: /^重复方式 ·/ }) });
  await repeatPicker.locator(":scope > summary").click();
  await repeatPicker.getByRole("radio", { name: "单次", exact: true }).focus();
  await page.keyboard.press("End");
  check("repeat accordion supports keyboard radio navigation", await repeatPicker.getByRole("radio", { name: "每周指定星期", exact: true }).getAttribute("aria-checked") === "true");
  await repeatPicker.getByRole("radio", { name: "每周指定星期", exact: true }).click();
  check("weekly hides single date and reveals weekday accordion", !(await page.getByLabel("日期", { exact: true }).isVisible()) && await page.locator("summary", { hasText: /^每周星期 ·/ }).isVisible());
  await page.locator("summary", { hasText: /^每周星期 ·/ }).click();
  await page.locator('[data-weekday="3"]').check();
  await choose("重复方式", "每日");
  check("daily hides weekday and date controls", !(await page.locator("summary", { hasText: /^每周星期 ·/ }).isVisible()) && !(await page.getByLabel("日期", { exact: true }).isVisible()));
  await page.locator("summary", { hasText: "唤醒提示词", exact: true }).click();
  await page.getByLabel("唤醒提示词", { exact: true }).fill("FICTIONAL_PRIVATE_WAKE_PROMPT 不应写入本地诊断");
  await choose("唤醒模式", "空闲随机");
  check("idle shows only idle fields without overwriting custom prompt", await page.getByLabel("最少空闲（分钟）", { exact: true }).isVisible() && !(await page.getByLabel("当地时间", { exact: true }).isVisible()) && (await page.getByLabel("唤醒提示词", { exact: true }).inputValue()).includes("FICTIONAL_PRIVATE_WAKE_PROMPT"));
  await choose("唤醒模式", "固定时间");
  check("switching mode preserves typed settings", await page.getByLabel("当地时间", { exact: true }).inputValue() === "08:27");
  await choose("唤醒模式", "空闲随机");
  check("unsaved plan cannot run", await page.getByRole("button", { name: "立即测试唤醒" }).isDisabled());
  await page.getByRole("button", { name: "保存计划", exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(el => el.textContent === '立即测试唤醒' && !el.disabled) && [...document.querySelectorAll('.paper-choice')].some(el => el.value && el.textContent.includes('虚构蓝莓灯塔')));
  await page.getByRole('button', { name: '立即测试唤醒', exact: true }).waitFor();
  await page.getByRole('switch',{name:'启用定时唤醒',exact:true}).waitFor();
  check('reuses accessible paper switches before history fetch completes',await page.locator('.wakeup-form .pencil-switch').count()===3);
  const persisted = (await pool.query("SELECT * FROM wakeup_plan_v1")).rows[0];
  check(
    "real backend persisted stable conversation ID",
    persisted.conversation_id === c.id,
  );
  check("saved mode and manual time survive reload", persisted.config.mode === "idle" && persisted.config.fixed.time === "08:27");
  await choose("绑定聊天", "虚构另一个聊天 · …" + other.id.slice(-6));
  check(
    "dirty binding blocks test against old target",
    await page.getByRole("button", { name: "立即测试唤醒" }).isDisabled(),
  );
  await choose("绑定聊天", "虚构蓝莓灯塔 · …" + c.id.slice(-6));
  await page.getByRole("button", { name: "保存计划", exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(el => el.textContent === '立即测试唤醒' && !el.disabled) && [...document.querySelectorAll('.paper-choice')].some(el => el.value && el.textContent.includes('虚构蓝莓灯塔')));
  await page.getByRole('button', { name: '立即测试唤醒', exact: true }).waitFor();
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    check(
      "detail fits width " + width,
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const shots =
    process.env.WAKEUP_SCREENSHOTS || "/tmp/yanlan-wakeup-screenshots";
  await mkdir(shots, { recursive: true });
  await page.screenshot({ path: shots + "/detail.png", fullPage: true });
  await page.getByRole("button", { name: "立即测试唤醒" }).click();
  await page.getByRole("dialog", { name: "确认测试唤醒" }).waitFor();
  check(
    "real-use confirmation shown",
    (await page
      .getByText("会在已保存的绑定聊天中运行真实模型", { exact: false })
      .count()) === 1,
  );
  await page.getByRole("button", { name: "确认测试", exact: true }).click();
  await page.getByText("等待执行", { exact: true }).waitFor();
  await getWakeupRunner(app).tick();
  await page
    .getByText("已发送消息", { exact: true })
    .waitFor({ timeout: 10000 });
  await page.screenshot({ path: shots + "/record.png", fullPage: true });
  await page.getByRole("button", { name: "查看已发送消息" }).click();
  await page
    .getByText("定时唤醒：虚构早安 <script>", { exact: true })
    .waitFor();
  check(
    "trigger is safe text and reply stays in same conversation",
    (
      await pool.query(
        "SELECT count(*)::int n FROM message WHERE author_kind='user'",
      )
    ).rows[0].n === 0,
  );
  await page.screenshot({ path: shots + "/chat.png", fullPage: true });
  await page.getByText("定时唤醒：虚构早安 <script>", { exact: true }).click();
  await page.getByText("已发送消息", { exact: true }).waitFor();
  check(
    "private prompt is absent from browser diagnostics and storage",
    await page.evaluate(
      () =>
        !JSON.stringify(window.YanlanDiagnostics.report("day")).includes(
          "FICTIONAL_PRIVATE_WAKE_PROMPT",
        ) &&
        !JSON.stringify({ ...localStorage, ...sessionStorage }).includes(
          "FICTIONAL_PRIVATE_WAKE_PROMPT",
        ),
    ),
  );
  check(
    "unauthenticated management denied",
    (await fetch(base + "/api/v1/agents/" + a.id + "/wakeups")).status === 401,
  );
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        passed: checks.length,
        mode: "isolated real backend/database; simulated API only",
        checks,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await app?.close();
  await pool.end();
  await admin.query("DROP DATABASE " + pg.escapeIdentifier(name));
  await admin.end();
}
