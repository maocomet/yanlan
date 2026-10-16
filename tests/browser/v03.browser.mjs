import { exerciseUi2 } from "./ui2-flow.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { chromium } from "@playwright/test";
import pg from "pg";
import { buildApp } from "../../dist/server/app.js";
import { createDb } from "../../dist/db/db.js";
import { loadConfig } from "../../dist/config/load.js";
import { InMemorySecretStore } from "../../dist/secret/SecretStore.js";
import { BridgeGenerationRegistry } from "../../dist/mcp-bridge/index.js";
import { RuntimeRegistry } from "../../dist/runtime/registry.js";
import { OpenRouterRuntime } from "../../dist/runtime/openrouter/runtime.js";
import { runMigrations } from "../../dist/scripts/migrate.js";
const dbName = "yanlan_v03_browser_" + Date.now() + "_test";
const admin = new pg.Pool({
  connectionString: "postgresql:///postgres?host=/tmp/yanlan-v03-pg",
});
const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [
  dbName,
]);
if (!exists.rows.length) await admin.query("CREATE DATABASE " + dbName);
await admin.end();
const url = `postgresql:///${dbName}?host=/tmp/yanlan-v03-pg`;
await runMigrations(url);
const pool = new pg.Pool({ connectionString: url });
const bootstrap = randomBytes(24).toString("hex"),
  password = randomBytes(24).toString("hex");
const app = buildApp({
  config: loadConfig({
    NODE_ENV: "test",
    BOOTSTRAP_SECRET: bootstrap,
    LOG_LEVEL: "silent",
  }),
  runtimeRegistry: new RuntimeRegistry().register(
    "openai-compatible",
    () =>
      new OpenRouterRuntime({
        apiKey: "synthetic-browser-key",
        baseUrl: "https://fixture.example/v1",
        runtimeIdentity: "openai-compatible",
        fetchImpl: async () =>
          new Response(
            "data: " +
              JSON.stringify({
                choices: [
                  {
                    delta: {
                      reasoning_content:
                        "公开思考测试摘要：这里只使用虚构资料。",
                    },
                  },
                ],
              }) +
              "\n\ndata: " +
              JSON.stringify({
                choices: [
                  {
                    delta: {
                      content:
                        "星河已亮起。\n\n**这是虚构的浏览器验收回答**，用于检查中文和 Markdown。\n\n```js\nconst sky = 'Yanlan';\n```\n\n公式：$E = mc^2$",
                    },
                    finish_reason: "stop",
                  },
                ],
              }) +
              "\n\ndata: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          ),
      }),
  ),
  bridgeRegistry: new BridgeGenerationRegistry(),
  logger: false,
  db: createDb(pool),
  secretStore: new InMemorySecretStore(randomBytes(32).toString("base64")),
  mcpServerFetch: async (url,init) => {
    const request=JSON.parse(String(init?.body));
    const names=String(url).includes('/ui2-a')?['fixture_a_read','fixture_a_write']:String(url).includes('/ui2-b')?['fixture_b_read']:[];
    const result=request.method==='tools/list'?{tools:names.map(name=>({name,description:'Fictional UI test tool',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:!name.endsWith('write')}}))}:request.method==='tools/call'?{content:[{type:'text',text:'fictional tool result'}]}:{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fictional',version:'1'}};
    return Response.json({jsonrpc:'2.0',id:request.id,result},{headers:{'mcp-session-id':'fictional-browser-session'}});
  },
  modelDiscoveryFetch: async () => {
    return Response.json({data:[{id:"fictional-auto-model"}]});
  },
});
await app.listen({ host: "127.0.0.1", port: 0 });
const origin = `http://127.0.0.1:${app.server.address().port}`;
const screenshotDir=process.env.YANLAN_SCREENSHOT_DIR||"reports/v0.3/screenshots";
let browser;
const errors = [];
try {
  browser = await chromium.launch({ headless: true });
  await mkdir(screenshotDir, { recursive: true });
  for (const [name, viewport] of [
    ["phone", { width: 390, height: 844 }],
    ["desktop", { width: 1280, height: 900 }],
  ]) {
    const context = await browser.newContext({
      viewport,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("response", (r) => {
      if (r.status() >= 400 && r.url().startsWith(origin))
        console.log("browser HTTP", r.status(), new URL(r.url()).pathname);
    });
    if (name === "phone") {
      const setup = await context.request.post(origin + "/api/v1/auth/setup", {
        headers: { authorization: "Bearer " + bootstrap },
        data: { username: "browser-fictional", password },
      });
      assert.equal(setup.status(), 201);
    }
    const login = await context.request.post(origin + "/api/v1/auth/login", {
      data: { username: "browser-fictional", password },
    });
    assert.equal(login.status(), 200);
    await page.goto(origin + "/app/");
    await page.waitForFunction(()=>Boolean(window.YanlanV03));
    await page.waitForTimeout(700);
    for (let attempt = 0; attempt < 2; attempt++) {
      const points = await page.locator("[data-dot]").evaluateAll((els) =>
        [1, 2, 3, 6].map((n) => {
          const r = els
            .find((e) => e.dataset.dot === String(n))
            .getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }),
      );
      await page.mouse.move(points[0].x, points[0].y);
      await page.mouse.down();
      for (const p of points.slice(1))
        await page.mouse.move(p.x, p.y, { steps: 5 });
      await page.mouse.up();
      await page.waitForTimeout(400);
    }
    await page.locator("#lockScreen").waitFor({ state: "hidden" });

    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.reducedMotion),
      "true",
    );
    await page.screenshot({
      path: `${screenshotDir}/${name}-home.png`,
      fullPage: true,
    });
    await page.evaluate(()=>window.YanlanV03.open());
    await page.locator(".v03-panel").getByRole("button", { name: "API 提供商", exact: true }).click();
    if (name === "phone") {
      const f = page.locator(".v03-panel [data-provider]");
      await f.locator("[name=name]").fill("虚构兼容服务");
      await f.locator("[name=url]").fill("https://fixture.example/v1");
      await f.locator("[name=key]").fill("synthetic-browser-value");
      await f.getByRole("button", { name: "加密保存连接" }).click();
      await page.locator(".v03-panel").getByRole("button", { name: "手动添加模型" }).click();
      await page
        .locator(".v03-panel [data-model-list] [name=model]")
        .fill("fictional-model");
      await page.locator(".v03-panel").getByRole("button", { name: "保存模型", exact: true }).click();
      await page.getByText("模型已保存，实际可用性仍待聊天验证。").waitFor();
      await page.locator(".v03-panel").getByRole('button',{name:'读取模型列表',exact:true}).click();await page.getByText('fictional-auto-model',{exact:false}).first().waitFor();
      await page.locator(".v03-panel").getByRole("button", { name: "关闭工作台" }).click();
      await page.evaluate(() => window.YanlanGate75.openCreate());
      const wizard = page.locator("#g75Form");
      await wizard.locator("[name=name]").fill("星河测试助手");
      await wizard.locator("[name=slug]").fill("browser-fictional");
      await wizard.locator("[name=system_prompt]").fill("虚构测试提示词");
      await wizard.locator("[name=model]").selectOption("fictional-model");
      await wizard.locator("button[type=submit]").click();
      await page.waitForTimeout(1000);
      const wizardError = await page
        .locator("#g75Form .g75-error")
        .textContent();
      assert.equal(wizardError, "", "assistant wizard: " + wizardError);
      await page.waitForFunction(
        () =>
          !document
            .querySelector("#gate75AgentScreen")
            .classList.contains("open"),
      );
      await page.evaluate(() => window.YanlanV03.open());
      await page.locator(".v03-panel").getByRole("button", { name: "助手", exact: true }).click();
      await page.locator('[data-assistant] [name=avatar]').fill('🌌');
      await page
        .locator("[data-assistant] [name=memory]")
        .selectOption("managed");
      await page
        .getByRole("button", { name: "保存当前助手", exact: true })
        .click();
      await page.waitForTimeout(500);
      await page.locator(".v03-panel").getByRole("button", { name: "记忆", exact: true }).click();
      const mf = page.locator("[data-new]");
      await mf.locator("[name=title]").fill("虚构灯塔");
      await mf.locator("[name=content]").fill("只用于自动化验收的虚构内容");
      await mf.locator("[name=keywords]").fill("灯塔");
      await mf.getByRole("button", { name: "创建记忆" }).click();
      await page.waitForTimeout(500);
      assert.equal(
        await page.locator("[data-error]").textContent(),
        "",
        "memory create error",
      );
      await page.getByText("虚构灯塔", { exact: true }).waitFor();
      await page.locator(".v03-panel").evaluate((el) => (el.scrollTop = 0));
      await page.screenshot({
        path: `${screenshotDir}/phone-memory.png`,
        fullPage: true,
      });
      await page.locator(".v03-panel").getByRole("button", { name: "MCP 连接", exact: true }).click();
      const mcp = page.locator("[data-new-mcp]");
      await mcp.locator("[name=name]").fill("虚构 MCP");
      await mcp.locator("[name=url]").fill("https://fixture.example/mcp");
      await mcp.getByRole("button", { name: "创建连接" }).click();
      await page.locator(".v03-panel [data-headers]").waitFor();
      if(!await page.locator(".v03-panel [name=header-name]").count())await page.locator(".v03-panel").getByRole("button", { name: "添加请求头" }).click();
      await page.locator(".v03-panel [name=header-name]").fill("X-Fixture");
      await page
        .locator(".v03-panel [name=header-value]")
        .fill("synthetic-browser-header");
      await page.locator(".v03-panel").getByRole("button", { name: "加密保存请求头" }).click();
      await page.waitForTimeout(300);
      assert.equal(await page.locator(".v03-panel [name=header-value]").inputValue(), "");
      await page.screenshot({
        path: `${screenshotDir}/phone-mcp.png`,
        fullPage: true,
      });
      await page.locator(".v03-panel").getByRole("button", { name: "关闭工作台" }).click();
      // The ordinary settings entry must expose the same encrypted Header feature.
      await page.evaluate(()=>openScreen('scr-settings'));
      await page.locator('#addMcpBtn').click();await page.locator('#newMcpName').fill('虚构设置 MCP');
      await page.locator('#newMcpUrl').fill('https://fixture.example/settings-mcp');
      await page.locator('#newMcpHeaders [name=header-name]').fill('Authorization');
      await page.locator('#newMcpHeaders [name=header-value]').fill('Bearer synthetic-browser-value');
      await page.locator('#addMcpHeaderBtn').click();
      await page.locator('#newMcpHeaders [name=header-name]').nth(1).fill('X-Second');
      await page.locator('#newMcpHeaders [name=header-value]').nth(1).fill('synthetic-second');
      await page.locator('#saveMcpBtn').click();await page.waitForFunction(()=>!document.getElementById('mcpAddForm').classList.contains('open'));
      const servers=(await (await context.request.get(origin+'/api/v1/mcp-servers')).json()).mcp_servers;
      const configured=servers.find(server=>server.name==='虚构设置 MCP');assert.ok(configured);
      const stored=await (await context.request.get(origin+'/api/v1/mcp-servers/'+configured.id+'/headers')).json();
      assert.equal(stored.headers.length,2);assert.ok(stored.headers.every(h=>h.configured&&!('value' in h)));
      await page.locator(`[data-mcp-id="${configured.id}"] .accordion-head`).click();
      await page.locator(`[data-mcp-id="${configured.id}"] [data-mcp-action=headers]`).click();
      await page.locator('.v03-panel [name=header-name]').first().waitFor();assert.equal(await page.locator('.v03-panel [name=header-name]').count(),2);
      assert.equal(await page.locator('.v03-panel [name=header-value]').first().inputValue(),'');
      await page.locator('.v03-panel [name=header-name]').first().evaluate(el=>el.scrollIntoView());
      await page.screenshot({path:`${screenshotDir}/phone-mcp-entry-fix.png`,fullPage:true});
      await page.locator(".v03-panel").getByRole('button',{name:'关闭工作台'}).click();await page.evaluate(()=>closeScreen('scr-settings'));
      const aid = (await context.request.get(origin + "/api/v1/agents")).ok()
        ? (await (await context.request.get(origin + "/api/v1/agents")).json())
            .agents[0].id
        : null;
      assert.ok(aid);
      await page.evaluate(
        (id) => window.YanlanGate75Host.openAgentById(id),
        aid,
      );
      await page.locator("#msgInput").fill("虚构测试，请介绍星空。");
      await page.locator("#sendBtn").click();
      await page.getByText("星河已亮起。", { exact: false }).first().waitFor();
      await page.locator(".v03-thinking").first().click();
      await page
        .getByText("公开思考测试摘要：这里只使用虚构资料。", { exact: true })
        .waitFor();
      await page.screenshot({
        path: `${screenshotDir}/phone-chat.png`,
        fullPage: true,
      });
      await exerciseUi2(page,context,origin,screenshotDir);
      await page.evaluate(async()=>{await window.YanlanV03.open();await window.YanlanContacts.open(AGENTS[0].id);await window.YanlanMemoryScene.open(AGENTS[0].id);});await page.evaluate(()=>window.YanlanGate6.invalidateSession('虚构验收会话失效'));
      assert.equal(await page.locator('.v03-panel').count(),0,'private workbench removed on terminal auth');assert.equal(await page.locator('.contact-editor,.memory-scene').count(),0,'contact and memory world private state removed on terminal auth');
    } else {
      await page.locator(".v03-panel").getByRole("button", { name: "助手", exact: true }).click();
      await page.locator("[data-assistant]").waitFor();
      assert.equal(await page.locator("[data-assistant] [name=avatar]").inputValue(),"🌌");
      await page.screenshot({
        path: `${screenshotDir}/desktop-assistant.png`,
        fullPage: true,
      });
    }
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
      "no horizontal page overflow",
    );
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log(
    "PASS mobile/desktop theme, reduced motion, provider/manual model, assistant setup, memory UI, masked MCP headers, public reasoning chat, no page errors",
  );
} finally {
  await browser?.close();
  await app.close();
  await pool.end();
}
