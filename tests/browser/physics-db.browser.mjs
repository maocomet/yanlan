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
const {makeConnectedServer,makeReviewServer}=await import(process.env.PHYSICS_SERVER || "../../ui/diary/serve.mjs");

const seed = new URL(process.env.TEST_DATABASE_URL || "");
assert.match(seed.pathname, /_test$/);
assert.equal(seed.hostname, "127.0.0.1");

const admin = new pg.Pool({ connectionString: seed.href });
const dbName = "yanlan_physics_ui_" + randomBytes(4).toString("hex") + "_test";
await admin.query("CREATE DATABASE " + pg.escapeIdentifier(dbName));
seed.pathname = "/" + dbName;

const pool = new pg.Pool({ connectionString: seed.href });
const db = createDb(pool);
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
  server = (makeReviewServer || makeConnectedServer)({ backendPort });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const pwaCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await pwaCtx.addCookies([{ name: "yanlan_session", value: session.token, url: base }]);
  const pwaPage = await pwaCtx.newPage();
  const page=pwaPage;
  const el=s=>page.locator(s);
  const errors=[];
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.status()>=400)errors.push([new URL(r.url()).pathname,r.status()])});
  await page.addInitScript(()=>{
    localStorage.setItem('yanlan.ui.style.v1','physics');
    const raw=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(k,...args){return k.startsWith('webgl')?null:raw.call(this,k,...args)};
  });
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(base);
  const click=s=>el(s).first().click();
  const open=id=>click('#physics-stage [data-node="'+id+'"]');
  const entry=id=>el('#assistant-space [data-node="'+id+'"]').press('Enter');
  await el('#physics-stage').waitFor({state:'attached'});
  await click('[data-action=home]');
  await open('partners');await open('partner-'+actor.id);
  await el('#assistant-space[data-render=fallback]').waitFor();
  await entry('basic');
  await el('.anchored-body input[name=partner-name]').fill('白桦');
  await el('.anchored-body input[name=partner-name]').blur();
  await page.waitForFunction(()=>YanlanDiaryLive.state.partners[0].name==='白桦');
  await page.keyboard.press('Escape');
  await entry('memory');
  const mem=el('#memory-stage');
  await el('#memory-stage[data-mode=flight]:not([data-transition])').waitFor();
  await page.waitForFunction(()=>Number(JSON.parse(document.querySelector('#memory-stage')?.dataset.memoryStats||'{}').calls)>=5);
  const sector=id=>el('#memory-'+id).press('Enter');
  for(const id of ['recall','review','diagnostics','runs','schedule']){
   await sector('index');await click('[data-entry="'+id+'"]');
   await el('#memory-stage[data-card-phase=open]').waitFor();
   await page.waitForTimeout(250);
   const body=await mem.locator('.anchored-body').innerText();
   console.log(id,body.slice(0,120));
   assert.doesNotMatch(body,/undefined|not a function|Cannot read|读取失败/);
   await page.keyboard.press('Escape');await el('#memory-stage[data-card-phase=idle]').waitFor()
  }
  await sector('add');
  const card=mem.locator('.anchored-body');
  await card.getByPlaceholder('标题',{exact:true}).fill('灯塔');
  await card.getByPlaceholder('记忆',{exact:true}).fill('第九座白塔');
  await card.getByRole('button',{name:'保存记忆'}).click();
  await el('#memory-stage[data-card-phase=idle]').waitFor();
  await sector('search');await el('#memory-query').fill('白塔');
  await el('#memory-results button').filter({hasText:'灯塔'}).click();
  await card.getByText('第九座白塔').waitFor();
  await card.getByText('记录与历史',{exact:true}).click();
  await card.getByRole('button',{name:'追加',exact:true}).click();
  await card.locator('textarea').fill('虚构附注');
  await card.locator('button[type=submit]').click();
  await card.getByText('虚构附注').waitFor();
  await card.getByText('记录与历史',{exact:true}).click();
  await card.locator('[data-edit]').click();
  await card.locator('textarea[name=content]').fill('白塔第二版');
  await card.locator('button[type=submit]').click();
  await card.locator('.memory-text').filter({hasText:'白塔第二版'}).waitFor();
  await card.getByText('记录与历史',{exact:true}).click();
  const deletion=page.waitForResponse(r=>r.url().endsWith('/memories/delete'));
  page.once('dialog',d=>d.accept());
  await card.locator('[data-delete]').click();
  const response=await deletion;
  assert(response.ok());
  assert(response.request().postDataJSON().expected_version>=2);
  await card.getByText('记忆已删除',{exact:true}).waitFor();
  await card.getByText('已保存',{exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await el('#memory-stage[data-card-phase=idle]').waitFor();
  await page.waitForTimeout(250);
  await page.keyboard.press('Escape');
  await el('#memory-stage').waitFor({state:'detached'});
  await click('#assistant-space .physics-heading button');
  await open('reading');
  await el('#physics-study[data-phase=room]').waitFor();
  const chooser=page.waitForEvent('filechooser');
  await el('[data-catalog-id="folio:import"]').press('Enter');
  const result=page.waitForResponse(r=>r.url().endsWith('/reading/import'));
  await (await chooser).setFiles({name:'灯塔.txt',mimeType:'text/plain',
    buffer:Buffer.from(Array.from({length:36},(_,i)=>'第'+(i+1)+'段。风吹过虚构的灯塔，海面波光粼粼。'.repeat(4)).join('\n\n'))});
  const uploaded=await result;
  assert(uploaded.ok());
  const book=await uploaded.json();
  assert(book.id && !book.duplicate);
  await el('[data-catalog-id="'+book.id+'"]').press('Enter');
  await el('#physics-study[data-phase=paper]').waitFor();
  await page.getByText(/风吹过虚构的灯塔/).first().waitFor({state:'attached'});
  await page.goBack();
  await el('#physics-study[data-phase=room]').waitFor();
  console.log('PASS real TXT import, book detail, reader and back');
  assert.deepEqual(errors,[]);
  console.log('PASS authenticated Physics agent, memory, search, append, edit and versioned delete');
} catch(e) {
 const page=browser?.contexts()[0]?.pages()[0];
 console.log((await page?.locator('body').innerText())?.slice(-400));
 throw e;
} finally {
  await browser?.close().catch(() => undefined);
  await new Promise((r) => (server ? server.close(() => r()) : r()));
  await app?.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await admin.query("DROP DATABASE IF EXISTS " + pg.escapeIdentifier(dbName)).catch(() => undefined);
  await admin.end().catch(() => undefined);
}
