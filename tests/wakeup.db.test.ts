import {
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  it,
  expect,
  vi,
} from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { sql } from "drizzle-orm";
import {migrate} from "drizzle-orm/node-postgres/migrator";
import {
  createTestDb,
  resolveTestDatabaseUrl,
  type TestDb,
} from "./helpers/test-db.js";
import { buildApp, getWakeupRunner, getAndroidPush } from "../src/server/app.js";
import { loadConfig } from "../src/config/load.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { OpenRouterRuntime } from "../src/runtime/openrouter/runtime.js";
import { InMemorySecretStore } from "../src/secret/SecretStore.js";
import {
  UserAccountRepository,
  DeviceSessionRepository,
  ActorRepository,
  AgentProfileRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  ConversationRepository,
  GenerationRepository,
  MessageRepository,
} from "../src/repository/index.js";
import { DeviceSessionService } from "../src/auth/device-session.js";
import { WakeupService, type WakePlan } from "../src/wakeup/service.js";
import { DEFAULT_CONFIG, DEFAULT_PROMPTS } from "../src/wakeup/schedule.js";
import { ManagedMemoryService } from "../src/managed-memory/service.js";
let t: TestDb,
  app: ReturnType<typeof buildApp>,
  dir: string,
  uid: string,
  cookie: string,
  agent: string,
  cid: string,
  other: string,
  s: WakeupService,
  mode: "send" | "silent" | "whitespace" | "incomplete" | "toolerror" | "hold" | "ordinary-decision" = "send",
  calls = 0;
const pushDeliveries: Array<{token:string;eventId:string;deviceId:string;title:string;body:string}>=[];
let pushFailure: Error|undefined;
let wires: Array<{
  tools?: unknown;
  messages: Array<{
    role: string;
    content: string;
    tool_calls?: Array<{ function: { name: string } }>;
  }>;
}>;
beforeAll(async () => {
  t = await createTestDb(resolveTestDatabaseUrl()!);
  await migrate(t.db,{migrationsFolder:"drizzle"});
  dir = await mkdtemp("/tmp/yanlan-wakeup-fixtures-");
});
afterAll(async () => {
  await t.pool.end();
  await rm(dir, { recursive: true, force: true });
});
afterEach(async () => {
  await app?.close();
});
beforeEach(async () => {
  await t.truncateAll();
  mode = "send";
  calls = 0;
  pushDeliveries.length=0;pushFailure=undefined;
  wires = [];
  const user = await new UserAccountRepository(t.db).create({
    username: "fictional-wakeup-owner",
    passwordHash: "unused",
  });
  uid = user.id;
  cookie =
    "yanlan_session=" +
    (
      await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(
        uid,
        {},
      )
    ).token;
  agent = (
    await new ActorRepository(t.db).create({
      slug: "fictional-wakeup",
      name: "虚构唤醒伙伴",
    })
  ).id;
  await new AgentProfileRepository(t.db).upsert({
    agentId: agent,
    systemPrompt: "Fictional stable persona.",
    userManaged: { configuration_state: "ready" },
  });
  const secret = new InMemorySecretStore(
      Buffer.alloc(32, 5).toString("base64"),
    ),
    p = await new ProviderConnectionRepository(t.db).create({
      provider: "openai-compatible",
      name: "fixture",
      baseUrl: "https://fixture.example/v1",
      apiKeyCiphertext: Buffer.from(await secret.encrypt("fictional-only")),
      keyRef: "fictional",
    });
  await new RuntimeConfigRepository(t.db).create({
    agentId: agent,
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
  await new ManagedMemoryService(t.db).saveSettings(agent, {
    memory: "managed",
    tools: {},
  });
  cid = (
    await new ConversationRepository(t.db).create({
      agentId: agent,
      title: "虚构蓝莓灯塔",
    })
  ).id;
  other = (
    await new ConversationRepository(t.db).create({
      agentId: agent,
      title: "虚构另一个聊天",
    })
  ).id;
  s = new WakeupService(t.db);
  const registry = new RuntimeRegistry().register(
    "openai-compatible",
    (snap) =>
      new OpenRouterRuntime({
        params: (snap as { params: Record<string, unknown> }).params,
        apiKey: "fictional",
        fetchImpl: async (_url, init) => {
          const wire = JSON.parse(String(init?.body));
          wires.push(wire);
          calls++;
          if (mode === "hold")
            await new Promise<never>((_, reject) => {
              const stop = () =>
                reject(new DOMException("Cancelled fixture", "AbortError"));
              if (init?.signal?.aborted) stop();
              else
                init?.signal?.addEventListener("abort", stop, { once: true });
            });
          const wakeIndex = wire.messages.findLastIndex((m: { content: unknown }) =>
            String(m.content).includes("YANLAN_WAKEUP_TRIGGER_V1"),
          );
          const wake = wakeIndex > wire.messages.findLastIndex((m: { role: string }) => m.role === "user");
          let delta: unknown = { content: "虚构正常回复" },
            finish = "stop";
          const hasToolResult = wire.messages.slice(wakeIndex + 1).some(
            (m: { role: string }) => m.role === "tool",
          );
          if (!hasToolResult && ((wake && mode === "toolerror") || (!wake && mode === "ordinary-decision"))) {
            delta = {
              tool_calls: [{
                index: 0,
                id: "fictional-tool",
                type: "function",
                function: {
                  name: wake ? "fictional_missing_tool" : "wakeup_decide",
                  arguments: "{}",
                },
              }],
            };
            finish = "tool_calls";
          } else if (wake) {
            if (mode === "silent") delta = { reasoning_content: "Fictional private reasoning" };
            else if (mode === "whitespace") delta = { content: " \n\t\u3000" };
            else delta = { content: "虚构主动消息" };
            if (mode === "incomplete") finish = "length";
          }
          return new Response(
            "data: " +
              JSON.stringify({
                choices: [{ delta, finish_reason: finish }],
                usage: {
                  prompt_tokens: 123,
                  completion_tokens: 17,
                  prompt_tokens_details: { cached_tokens: 50 },
                },
              }) +
              "\n\ndata: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }),
  );
  app = buildApp({
    db: t.db,
    logger: false,
    secretStore: secret,
    runtimeRegistry: registry,
    androidPushSender:{available:true,send:async p=>{if(pushFailure)throw pushFailure;pushDeliveries.push(p);return "fictional-fcm-id";}},
    config: loadConfig({
      NODE_ENV: "test",
      ANDROID_PUSH_ENABLED:"true",
      LOG_LEVEL: "silent",
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + "/avatars",
    }),
  });
});
async function call(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  payload?: unknown,
) {
  const r = await app.inject({
    method,
    url: "/api/v1" + path,
    headers: { cookie },
    payload,
  });
  expect(r.statusCode, r.body).toBeLessThan(400);
  return r.json();
}
async function plan(patch: Record<string, unknown> = {}): Promise<WakePlan> {
  return (
    await call("POST", "/agents/" + agent + "/wakeups", {
      config: {
        ...structuredClone(DEFAULT_CONFIG),
        conversation_id: cid,
        enabled: true,
        ...patch,
      },
    })
  ).plan;
}
async function test(p: WakePlan, key = "fixture-unique-test-0001") {
  return (
    await call("POST", `/agents/${agent}/wakeups/${p.id}/test`, {
      confirm_usage: true,
      request_key: key,
    })
  ).run;
}
async function run(p: WakePlan) {
  const r = await test(p);
  await getWakeupRunner(app)!.tick();
  return s.run(agent, r.id);
}
async function chat(text: string) {
  const m = (
      await call("POST", `/conversations/${cid}/messages`, { content: text })
    ).message,
    g = (
      await call("POST", `/conversations/${cid}/generations`, {
        message_ids: [m.id],
      })
    ).generation.generation_id;
  await vi.waitFor(
    async () =>
      expect((await new GenerationRepository(t.db).findById(g))?.status).toBe(
        "completed",
      ),
    { timeout: 10000 },
  );
  await t.db.execute(
    sql`UPDATE wakeup_conversation_v1 SET pause_until=NULL WHERE conversation_id=${cid}`,
  );
  return g;
}
it("authenticates CRUD, preserves revisions and immutable execution name after rename/delete", async () => {
  expect((await app.inject({ method: "POST", url: `/api/v1/conversations/${cid}/messages`, payload: { content: "unauthenticated fixture" } })).statusCode).toBe(401);
  expect((await t.db.execute(sql`SELECT * FROM wakeup_conversation_v1 WHERE conversation_id=${cid}`)).rows).toHaveLength(0);
  const p = await plan(),
    r = await run(p);
  expect(r.status).toBe("sent");
  const next = await call("PUT", `/agents/${agent}/wakeups/${p.id}`, {
    expected_version: p.version,
    config: { ...p.config, name: "虚构新名字" },
  });
  expect(next.plan.version).toBe(2);
  expect((await s.details(agent, r.id)).run.name).toBe(p.config.name);
  await call("DELETE", `/agents/${agent}/wakeups/${p.id}`);
  expect((await s.details(agent, r.id)).run.status).toBe("sent");
  expect(
    (
      await t.db.execute(
        sql`SELECT version FROM wakeup_revision_v1 WHERE plan_id=${p.id}`,
      )
    ).rows,
  ).toHaveLength(2);
  expect(
    (await app.inject({ url: `/api/v1/agents/${agent}/wakeups` })).statusCode,
  ).toBe(401);
});
it("updates a saved legacy default at read and execution while preserving custom plan text", async () => {
  const legacy = "这是檐岚后台的空闲唤醒，不代表猫猫刚刚发言或正在等待回复。请保持自己的身份，回顾当前有效对话，自行决定是否主动说些什么、使用已授权工具，或选择沉默；不要编造猫猫此刻的状态。请通过 wakeup_decide 明确选择 send 或 silent，内部控制信息不要写进聊天正文。";
  const p = await plan();
  const customText = "自定义测试提示。";
  const custom = await plan({ prompt: customText });
  await t.pool.query(
    "UPDATE wakeup_plan_v1 SET config=jsonb_set(config, '{prompt}', to_jsonb($2::text)) WHERE id=$1",
    [p.id, legacy],
  );
  const settings = await s.settings(agent, uid);
  expect(settings.plans.find((v) => v.id === p.id)?.config.prompt).toBe(DEFAULT_PROMPTS.idle);
  expect(settings.plans.find((v) => v.id === custom.id)?.config.prompt).toBe(customText);
  expect((await run(p)).status).toBe("sent");
  const wire = JSON.stringify(wires.at(-1));
  expect(wire).toContain(DEFAULT_PROMPTS.idle);
  expect(wire).not.toContain("wakeup_decide");
  expect((await s.plan(agent, p.id)).config.prompt).toBe(legacy);
});
it("creates no fake user messages and replays actual wakeup history in the next normal request", async () => {
  await chat("虚构第一轮");
  const p = await plan(),
    r = await run(p);
  expect(r.status).toBe("sent");
  expect(
    (await new MessageRepository(t.db).listByConversation(cid)).items.filter(
      (m) => m.authorKind === "user",
    ),
  ).toHaveLength(1);
  const detail = await s.details(agent, r.id);
  expect(detail.tools).toHaveLength(0);
  expect(detail.messages).toHaveLength(1);
  expect(detail.usage?.cache_read_tokens).toBe(50);
  await chat("虚构后续轮次");
  const last = wires.at(-1)!;
  expect(
    last.messages.some(
      (m) =>
        m.role === "system" && m.content.includes("YANLAN_WAKEUP_TRIGGER_V1"),
    ),
  ).toBe(true);
  expect(JSON.stringify(last)).toContain("虚构主动消息");
  expect(JSON.stringify(last)).not.toContain("wakeup_decide");
  expect(
    last.messages.filter(
      (m) =>
        m.role === "user" && m.content.includes("YANLAN_WAKEUP_TRIGGER_V1"),
    ),
  ).toHaveLength(0);
});
it("a text-only model can send a wakeup", async () => {
  await t.pool.query(
    "UPDATE runtime_config SET capabilities=jsonb_set(capabilities, '{tools}', 'false') WHERE agent_id=$1",
    [agent],
  );
  const r = await run(await plan());
  expect(r).toMatchObject({ status: "sent", decision: "send" });
  expect(wires.at(-1)?.tools ?? []).toEqual([]);
});
it("reasoning without a final reply is silent and creates no visible placeholder", async () => {
  mode = "silent";
  const p = await plan(),
    r = await run(p);
  expect(r.status).toBe("silent");
  expect(
    (await call("GET", `/conversations/${cid}/messages`)).messages,
  ).toHaveLength(0);
  expect(
    (await call("GET", `/conversations/${cid}/generation-state`))
      .active_generation,
  ).toBeNull();
  expect((await s.details(agent, r.id)).messages).toHaveLength(0);
});
it("whitespace output stays silent and does not create a visible reply", async () => {
  mode = "whitespace";
  const r = await run(await plan());
  expect(r.status).toBe("silent");
  mode = "send";
  await chat("虚构后续用户消息");
  const wire = JSON.stringify(wires.at(-1));
  expect((await s.details(agent, r.id)).messages).toHaveLength(0);
  expect(wire).not.toContain("wakeup_decide");
  expect(wire).not.toContain("YANLAN_WAKEUP_TRIGGER_V1");
});
it("an incomplete reply remains hidden when the model reaches its output limit", async () => {
  mode = "incomplete";
  const r = await run(await plan());
  expect(r.status).toBe("failed");
  expect(r.reason).toBe("model_output_exhausted");
  expect(
    (await call("GET", `/conversations/${cid}/messages`)).messages,
  ).toHaveLength(0);
  mode = "send";
  await chat("虚构失败后的用户消息");
  const wire = JSON.stringify(wires.at(-1));
  expect(wire).not.toContain("虚构主动消息");
  expect(wire).not.toContain("YANLAN_WAKEUP_TRIGGER_V1");
});
it("test confirmation and keys prevent accidental/duplicate paid dispatch and do not change idle sampling", async () => {
  const p = await plan(),
    bad = await app.inject({
      method: "POST",
      url: `/api/v1/agents/${agent}/wakeups/${p.id}/test`,
      headers: { cookie },
      payload: { request_key: "fixture-key-long-enough" },
    });
  expect(bad.statusCode).toBe(400);
  const a = await test(p),
    b = await test(p);
  expect(a.id).toBe(b.id);
  await getWakeupRunner(app)!.tick();
  expect((await s.plan(agent, p.id)).next_at?.toISOString()).toBe(
    new Date(p.next_at!).toISOString(),
  );
  const count = calls;
  await getWakeupRunner(app)!.tick();
  expect(calls).toBe(count);
});
it("restarting the service does not re-sample the idle deadline", async () => {
  const p = await plan();
  await s.scan();
  const a = await s.plan(agent, p.id);
  const otherService = new WakeupService(t.db);
  await otherService.scan();
  expect((await otherService.plan(agent, p.id)).next_at?.getTime()).toBe(
    a.next_at?.getTime(),
  );
});
it("new user activity invalidates an old idle occurrence and re-anchors after the ordinary reply", async () => {
  const p = await plan();
  await t.db.execute(
    sql`UPDATE wakeup_plan_v1 SET next_at=now()-interval '1 second' WHERE id=${p.id}`,
  );
  await s.scan();
  await chat("虚构用户重新发言");
  await s.scan();
  const rows = (
    await t.db.execute(
      sql`SELECT status,reason FROM wakeup_run_v1 WHERE plan_id=${p.id}`,
    )
  ).rows;
  expect(rows.every((r) => r.status === "cancelled")).toBe(true);
  const updated = await s.plan(agent, p.id);
  expect(updated.idle_user_seq).toBeGreaterThan(0);
  expect(updated.next_at!.getTime()).toBeGreaterThan(Date.now() + 39 * 60000);
});
it("rotation wins, then actual epoch/session is chosen only after the wait", async () => {
  const p = await plan();
  const run = await test(p);
  await t.db.execute(
    sql`INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot,events) VALUES('01K00000000000000000000199',${agent},${cid},'auto','queued','queued','fixture-rotation-key','{}','[]')`,
  );
  await getWakeupRunner(app)!.tick();
  expect((await s.run(agent, run.id)).status).toBe("waiting");
  expect(calls).toBe(0);
});
it("two simultaneous plans share cooldown and do not both generate messages", async () => {
  const a = await plan(),
    b = await plan({ name: "虚构第二计划" });
  await test(a);
  await test(b, "fixture-unique-test-0002");
  await getWakeupRunner(app)!.tick();
  await getWakeupRunner(app)!.tick();
  const rows = (
    await t.db.execute(
      sql`SELECT status FROM wakeup_run_v1 ORDER BY created_at`,
    )
  ).rows;
  expect(rows.filter((r) => r.status === "sent")).toHaveLength(1);
  expect(rows.filter((r) => r.status === "waiting")).toHaveLength(1);
});
it("stale in-flight tasks are failed conservatively, never automatically paid-retried", async () => {
  const p = await plan(),
    r = await test(p);
  await t.db.execute(
    sql`UPDATE wakeup_run_v1 SET status='running',lease_until=now()-interval '1 second',outbound_started_at=now()-interval '2 minutes' WHERE id=${r.id}`,
  );
  await getWakeupRunner(app)!.recover();
  expect((await s.run(agent, r.id)).reason).toBe(
    "execution_uncertain_no_retry",
  );
  expect(calls).toBe(0);
});
it("binding always uses immutable conversation ID, even when titles are equal", async () => {
  await t.db.execute(
    sql`UPDATE conversation SET title='同名' WHERE id IN(${cid},${other})`,
  );
  const p = await plan({ conversation_id: other }),
    r = await run(p);
  expect(r.conversation_id).toBe(other);
  expect(
    (await new MessageRepository(t.db).listByConversation(cid)).items,
  ).toHaveLength(0);
  expect(
    (await new MessageRepository(t.db).listByConversation(other)).items,
  ).toHaveLength(1);
});
it("scheduled continuous idle wake measures its next interval from successful publication", async () => {
  const p = await plan();
  await t.db.execute(
    sql`UPDATE wakeup_plan_v1 SET next_at=now()-interval '1 second' WHERE id=${p.id}`,
  );
  await getWakeupRunner(app)!.tick();
  const rows = (
    await t.db.execute(sql`SELECT * FROM wakeup_run_v1 WHERE plan_id=${p.id}`)
  ).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]!.status).toBe("sent");
  const after = await s.plan(agent, p.id);
  const at = new Date(rows[0]!.finished_at as string);
  expect(after.idle_anchor?.getTime()).toBe(at.getTime());
  expect(at.getTime()).toBeGreaterThan(new Date(rows[0]!.outbound_started_at as string).getTime());
  expect(after.next_at!.getTime() - at.getTime()).toBeGreaterThanOrEqual(
    40 * 60000,
  );
  expect(after.next_at!.getTime() - at.getTime()).toBeLessThanOrEqual(
    60 * 60000,
  );
  expect(
    (await new MessageRepository(t.db).listByConversation(cid)).items,
  ).toHaveLength(1);
});
it("scheduled idle silence stops even a continuous plan until real user activity", async () => {
  mode = "silent";
  const p = await plan();
  await t.db.execute(
    sql`UPDATE wakeup_plan_v1 SET next_at=now()-interval '1 second' WHERE id=${p.id}`,
  );
  await getWakeupRunner(app)!.tick();
  await s.scan();
  const after = await s.plan(agent, p.id);
  expect(after.next_at).toBeNull();
  expect(after.idle_stopped).toBe(true);
});
it("quiet hours defer until maximum delay then skip without a model call", async () => {
  const p = await plan({
      quiet: { enabled: true, start: "00:00", end: "00:00" },
    }),
    r = await test(p);
  await getWakeupRunner(app)!.tick();
  expect((await s.run(agent, r.id)).status).toBe("waiting");
  await t.db.execute(
    sql`UPDATE wakeup_run_v1 SET deadline=now()-interval '1 minute',available_at=now()-interval '1 second' WHERE id=${r.id}`,
  );
  await getWakeupRunner(app)!.tick();
  expect((await s.run(agent, r.id)).status).toBe("skipped");
  expect(calls).toBe(0);
});
it("daily limits count actual dispatches and do not retry fees", async () => {
  const p = await plan({ daily_limit: 1 });
  await run(p);
  const r = await test(p, "fixture-second-daily-limit");
  await getWakeupRunner(app)!.tick();
  expect((await s.run(agent, r.id)).reason).toBe("daily_limit");
  expect(calls).toBe(1);
});
it("disable/delete cancel pending occurrences while preserving audited rows", async () => {
  const p = await plan(),
    r = await test(p);
  await call("PUT", `/agents/${agent}/wakeups/${p.id}`, {
    expected_version: p.version,
    config: { ...p.config, enabled: false },
  });
  expect((await s.run(agent, r.id)).status).toBe("cancelled");
  await call("DELETE", `/agents/${agent}/wakeups/${p.id}`);
  await getWakeupRunner(app)!.tick();
  expect(calls).toBe(0);
  expect((await s.run(agent, r.id)).id).toBe(r.id);
});
it("a deleted conversation disables its schedule and skips pending work", async () => {
  const p = await plan(),
    r = await test(p);
  await t.db.execute(
    sql`UPDATE conversation SET deleted_at=now() WHERE id=${cid}`,
  );
  await getWakeupRunner(app)!.tick();
  expect((await s.run(agent, r.id)).reason).toBe("target_unavailable");
  expect((await s.plan(agent, p.id)).enabled).toBe(false);
  expect(calls).toBe(0);
});
it("a failed tool is audited and a completed wake reply is published and enqueued", async () => {
  await registerPush();
  mode = "toolerror";
  const p = await plan();
  await t.db.execute(sql`UPDATE wakeup_plan_v1 SET next_at=now()-interval '1 second' WHERE id=${p.id}`);
  await getWakeupRunner(app)!.tick();
  const r = (await s.histories(agent, p.id)).runs[0]!;
  expect(r).toMatchObject({ status: "sent", decision: "send", reason: null });
  const detail = await s.details(agent, r.id);
  expect(detail.tools).toContainEqual(expect.objectContaining({tool_name: "fictional_missing_tool", status: "failed"}));
  expect(detail.messages).toHaveLength(1);
  expect((await call("GET", `/conversations/${cid}/messages`)).messages).toHaveLength(1);
  expect((await s.plan(agent, p.id)).next_at).not.toBeNull();
  expect((await t.pool.query("SELECT id FROM android_notification_v1 WHERE wakeup_run_id=$1", [r.id])).rows).toHaveLength(1);
});
it("five-turn normal history keeps the actual wake between its causal neighbours", async () => {
  await chat("虚构第一轮");
  await chat("虚构第二轮");
  await run(await plan());
  await chat("虚构第三轮");
  await chat("虚构第四轮");
  await chat("虚构第五轮");
  const wire = JSON.stringify(wires.at(-1));
  for (const word of [
    "虚构第一轮",
    "虚构第二轮",
    "虚构主动消息",
    "虚构第三轮",
    "虚构第四轮",
    "虚构第五轮",
  ])
    expect(wire).toContain(word);
  expect(wire.indexOf("虚构第二轮")).toBeLessThan(
    wire.indexOf("YANLAN_WAKEUP_TRIGGER_V1"),
  );
  expect(wire.indexOf("YANLAN_WAKEUP_TRIGGER_V1")).toBeLessThan(
    wire.indexOf("虚构第三轮"),
  );
});
it("unknown identities and other partners cannot access a wakeup record", async () => {
  const p = await plan(),
    r = await run(p);
  await expect(
    s.authorize(agent, "01K00000000000000000000111"),
  ).rejects.toMatchObject({ code: "not_found" });
  await expect(s.run("01K00000000000000000000112", r.id)).rejects.toMatchObject(
    { code: "not_found" },
  );
  expect((await s.plan(agent, p.id)).enabled).toBe(true);
});
it("historical user edit is rejected after an autonomous reply to preserve causal order", async () => {
  await chat("虚构用户原消息");
  await run(await plan());
  const last = (
    await call("GET", `/conversations/${cid}/messages`)
  ).messages.find((m: { role: string }) => m.role === "user");
  const { assertNoLaterWakeup } = await import("../src/wakeup/trigger.js");
  await expect(assertNoLaterWakeup(t.db, cid, last.id)).rejects.toMatchObject({
    code: "invalid_state",
  });
});

it("foreground user message cancels a real in-flight simulated wake, then generates normally", async () => {
  const p = await plan(),
    r = await test(p);
  mode = "hold";
  const running = getWakeupRunner(app)!.tick();
  await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5000 });
  mode = "send";
  await chat("虚构用户优先发言");
  await running;
  expect((await s.run(agent, r.id)).status).toBe("cancelled");
  expect(
    (await call("GET", `/conversations/${cid}/messages`)).messages.some(
      (m: { source_event?: unknown }) => !!m.source_event,
    ),
  ).toBe(false);
});
it("concurrent scheduler scans persist a due occurrence exactly once", async () => {
  const p = await plan();
  await t.db.execute(
    sql`UPDATE wakeup_plan_v1 SET next_at=now()-interval '1 second' WHERE id=${p.id}`,
  );
  await Promise.all([s.scan(), new WakeupService(t.db).scan()]);
  expect(
    (
      await t.db.execute(
        sql`SELECT id FROM wakeup_run_v1 WHERE plan_id=${p.id}`,
      )
    ).rows,
  ).toHaveLength(1);
});
it("feature-aware read-only downgrade preserves sent and silent audit records, then permits re-upgrade", async () => {
  const p = await plan(),
    r = await run(p);
  await app.close();
  app = buildApp({
    db: t.db,
    logger: false,
    config: {
      ...loadConfig({
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        YANLAN_ATTACHMENT_DIR: dir,
        AVATAR_DATA_DIR: dir + "/avatars",
      }),
      readOnlyMode: true,
    },
  });
  expect(
    (await call("GET", `/conversations/${cid}/messages`)).messages,
  ).toHaveLength(1);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/api/v1/agents/${agent}/wakeups`,
        headers: { cookie },
        payload: { config: p.config },
      })
    ).statusCode,
  ).toBe(503);
  expect((await s.run(agent, r.id)).status).toBe("sent");
  await app.close();
  app = buildApp({
    db: t.db,
    logger: false,
    config: loadConfig({
      NODE_ENV: "test",
      ANDROID_PUSH_ENABLED:"true",
      LOG_LEVEL: "silent",
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + "/avatars",
    }),
  });
  expect(
    (await call("GET", `/conversations/${cid}/messages`)).messages,
  ).toHaveLength(1);
  expect((await s.plan(agent, p.id)).id).toBe(p.id);
});

it("a quick ordinary retry resets the idle anchor even though the user message sequence is unchanged", async () => {
  const original = await chat("虚构重新生成前的用户消息"),
    p = await plan();
  const retry = (await call("POST", `/generations/${original}/retry`, {}))
    .generation.generation_id;
  await vi.waitFor(
    async () =>
      expect(
        (await new GenerationRepository(t.db).findById(retry))?.status,
      ).toBe("completed"),
    { timeout: 5000 },
  );
  await s.scan();
  const updated = await s.plan(agent, p.id),
    activity = await s.activity(cid);
  expect(updated.idle_user_seq).toBe(p.idle_user_seq);
  expect(updated.idle_anchor!.getTime()).toBe(activity.anchor!.getTime());
  expect(updated.idle_anchor!.getTime()).toBeGreaterThan(
    new Date(p.idle_anchor!).getTime(),
  );
  expect(updated.next_at!.getTime()).toBeGreaterThanOrEqual(
    activity.anchor!.getTime() + 40 * 60000,
  );
});

it("a fixed occurrence deferred by normal activity takes the latest history at dispatch", async () => {
  const p = await plan({ mode: "fixed" }),
    r = await s.enqueue(p, "scheduled", new Date());
  await chat("虚构排队期间新发生的对话");
  await getWakeupRunner(app)!.tick();
  const done = await s.run(agent, r!.id);
  expect(done.status, done.reason ?? "").toBe("sent");
  expect(done.anchor_user_seq).toBeGreaterThan(r!.anchor_user_seq);
  const gen = await new GenerationRepository(t.db).findById(
    done.generation_id!,
  );
  expect(JSON.stringify(gen!.runtimeSnapshot)).toContain(
    "虚构排队期间新发生的对话",
  );
});

it("rotation starting at final preflight defers an uncharged attempt and rebuilds only after the rotation finishes", async () => {
  const p = await plan(),
    r = await test(p),
    runner = getWakeupRunner(app)!;
  const original = runner.beforeExecute.bind(runner);
  let injected = false;
  const spy = vi
    .spyOn(runner, "beforeExecute")
    .mockImplementation(async (id) => {
      if (!injected) {
        injected = true;
        await t.db.execute(
          sql`INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot,events) VALUES('01K00000000000000000000299',${agent},${cid},'auto','queued','queued','fictional-preflight-rotation','{}','[]')`,
        );
      }
      return original(id);
    });
  await runner.tick();
  spy.mockRestore();
  expect((await s.run(agent, r.id)).status).toBe("waiting");
  expect(calls).toBe(0);
  await t.db.execute(
    sql`UPDATE rotation_task_v1 SET status='completed',stage='rotated' WHERE id='01K00000000000000000000299'`,
  );
  await t.db.execute(
    sql`UPDATE wakeup_run_v1 SET available_at=now()-interval '1 second' WHERE id=${r.id}`,
  );
  await runner.tick();
  expect((await s.run(agent, r.id)).status).toBe("sent");
  expect(
    (
      await t.db.execute(
        sql`SELECT status FROM generation WHERE runtime_snapshot->'wakeup'->>'runId'=${r.id} ORDER BY created_at`,
      )
    ).rows.map((g) => g.status),
  ).toEqual(["failed", "completed"]);
  expect(calls).toBe(1);
});

it("more than 20 partner dispatches do not block another plan; per-plan limit remains", async () => {
  const historical = await plan({ daily_limit:24 });
  const base = await test(historical);
  await t.pool.query("UPDATE wakeup_run_v1 SET status='silent',outbound_started_at=now()-interval '3 hours' WHERE id=$1", [base.id]);
  await t.pool.query(`INSERT INTO wakeup_run_v1(id,plan_id,plan_version,owner_id,agent_id,conversation_id,source,scheduled_at,available_at,deadline,config,status,outbound_started_at)
    SELECT '01K1111111111111111111'||lpad(n::text,5,'0'),plan_id,plan_version,owner_id,agent_id,conversation_id,source,scheduled_at-n*interval '1 minute',available_at,deadline,config,'silent',now()-interval '3 hours'
    FROM wakeup_run_v1 CROSS JOIN generate_series(1,20) n WHERE id=$1`, [base.id]);
  const done = await run(await plan());
  expect(done.status).toBe("sent");
  expect((await s.settings(agent,uid)).limits.agent_daily).toBeNull();
});

async function registerPush(privacy='hidden') {
  return call('PUT','/android-push/devices',{installation_id:'fictional-installation-00001',app_id:'im.maomao.yanlan.preview',token:'fictional-fcm-token-never-log',enabled:true,privacy});
}
it('FCM outbox is created only after the wake reply and tools are fully persisted, and one event covers the run',async()=>{
  const reg=await registerPush();
  await chat('虚构正常聊天');
  expect((await t.pool.query("SELECT count(*)::int n FROM android_notification_v1 WHERE source='generation'")).rows[0].n).toBe(1);
  const seq=(await t.pool.query("SELECT max(conversation_seq)::int seq FROM message WHERE conversation_id=$1 AND author_kind='ai'",[cid])).rows[0].seq;await call('PUT','/android-push/read/'+cid,{seq});
  const done=await run(await plan());
  const ps=getAndroidPush(app)!.service;
  expect(done.status).toBe('sent');
  expect(pushDeliveries).toHaveLength(0);
  const rows=(await t.pool.query("SELECT e.*,o.status FROM android_notification_v1 e JOIN android_push_outbox_v1 o ON o.event_id=e.id WHERE e.source='wakeup'")).rows;
  expect(rows).toHaveLength(1);expect(rows[0].generation_id).toBe(done.generation_id);expect(rows[0].status).toBe('pending');
  await ps.enqueueWake(t.db,done.id);expect((await t.pool.query("SELECT count(*)::int n FROM android_push_outbox_v1 o JOIN android_notification_v1 e ON e.id=o.event_id WHERE e.source='wakeup'")).rows[0].n).toBe(1);
  await Promise.all([ps.tick(new Date(Date.now()+3000)),ps.tick(new Date(Date.now()+3000))]);
  expect(pushDeliveries).toHaveLength(1);expect(pushDeliveries[0].body).not.toContain('虚构主动消息');
  const event=await call('GET','/android-push/events/'+rows[0].id);expect(event.event.conversation_id).toBe(cid);
  const stored=(await t.pool.query('SELECT token_ciphertext,refresh_hash FROM android_push_device_v1')).rows[0];expect(JSON.stringify(stored)).not.toContain('fictional-fcm-token');expect(JSON.stringify(stored)).not.toContain(reg.refresh_secret);
  const out=(await t.pool.query("SELECT o.* FROM android_push_outbox_v1 o JOIN android_notification_v1 e ON e.id=o.event_id WHERE e.source='wakeup'")).rows[0];expect(out.status).toBe('accepted');expect(out.displayed_at).toBeNull();
  await call('POST','/android-push/events/'+rows[0].id+'/receipt',{device_id:reg.device.id,state:'displayed'});
  expect((await t.pool.query("SELECT o.displayed_at FROM android_push_outbox_v1 o JOIN android_notification_v1 e ON e.id=o.event_id WHERE e.source='wakeup'")).rows[0].displayed_at).toBeTruthy();
});
it('silent and failed wakes never create successful notifications',async()=>{
 await registerPush();mode='silent';await run(await plan());mode='incomplete';await run(await plan());
 expect((await t.pool.query('SELECT count(*)::int n FROM android_notification_v1')).rows[0].n).toBe(0);expect(pushDeliveries).toHaveLength(0);
});
it('FCM failure retries notification only, not Generation, and restart lease dedup remains device-event scoped',async()=>{
 const reg=await registerPush();const event=await call('POST','/android-push/devices/'+reg.device.id+'/test');const ps=getAndroidPush(app)!.service;
 pushFailure=Error('fictional failure must not be logged');await ps.tick(new Date(Date.now()+3000));
 // Unknown internal errors stop; transport errors have a bounded retry category.
 expect((await t.pool.query('SELECT status,error_code FROM android_push_outbox_v1')).rows[0]).toMatchObject({status:'failed',error_code:'push_internal_error'});
 await t.pool.query("UPDATE android_push_outbox_v1 SET status='leased',lease_until=now()-interval '1 minute',available_at=now()-interval '1 minute',attempts=1 WHERE event_id=$1",[event.event_id]);pushFailure=undefined;
 await ps.tick(new Date(Date.now()+3000));expect(pushDeliveries).toHaveLength(1);expect(calls).toBe(0);
 await ps.tick(new Date(Date.now()+3000));expect(pushDeliveries).toHaveLength(1);
});
it('push token rotation is narrow authenticated, DTO is redacted, logout prevents queued delivery',async()=>{
 const reg=await registerPush();const dto=await call('GET','/android-push/status');expect(JSON.stringify(dto)).not.toContain('fictional-fcm-token');expect(JSON.stringify(dto)).not.toContain(reg.refresh_secret);
 const denied=await app.inject({method:'POST',url:'/api/v1/android-push/refresh',payload:{device_id:reg.device.id,token:'fictional-new-token-000'}});expect(denied.statusCode).toBe(401);
 const ok=await app.inject({method:'POST',url:'/api/v1/android-push/refresh',headers:{authorization:'Bearer '+reg.refresh_secret},payload:{device_id:reg.device.id,token:'fictional-new-token-000'}});expect(ok.statusCode,ok.body).toBe(200);
 await call('POST','/android-push/devices/'+reg.device.id+'/test');await call('POST','/auth/logout');await getAndroidPush(app)!.service.tick(new Date(Date.now()+3000));expect(pushDeliveries).toHaveLength(0);
 const revoked=await app.inject({method:'POST',url:'/api/v1/android-push/refresh',headers:{authorization:'Bearer '+reg.refresh_secret},payload:{device_id:reg.device.id,token:'fictional-new-token-111'}});expect(revoked.statusCode).toBe(401);
});
it('explicit notification privacy modes control previews and unregistered tokens disable only their current revision',async()=>{
 const reg=await registerPush('preview');const done=await run(await plan());await getAndroidPush(app)!.service.tick(new Date(Date.now()+3000));expect(pushDeliveries[0].body).toContain('虚构主动消息');
 const details=await s.details(agent,done.id);expect(details.run.status).toBe('sent');
 const {PushSendError}=await import('../src/android-push/fcm.js');pushFailure=new PushSendError('token_unregistered',true,true);
 await call('POST','/android-push/devices/'+reg.device.id+'/test');await getAndroidPush(app)!.service.tick(new Date(Date.now()+3000));
 expect((await t.pool.query('SELECT enabled,invalidated_at FROM android_push_device_v1')).rows[0]).toMatchObject({enabled:false,invalidated_at:expect.any(Date)});
});

it('transient notification retries are bounded; test cooldown and renewal credential cannot authorize chats',async()=>{
 const reg=await registerPush();await call('POST','/android-push/devices/'+reg.device.id+'/test');
 const again=await app.inject({method:'POST',url:'/api/v1/android-push/devices/'+reg.device.id+'/test',headers:{cookie},payload:{}});expect(again.statusCode).toBeGreaterThanOrEqual(400);
 const forbidden=await app.inject({method:'GET',url:'/api/v1/conversations',headers:{authorization:'Bearer '+reg.refresh_secret}});expect(forbidden.statusCode).toBe(401);
 const {PushSendError}=await import('../src/android-push/fcm.js');pushFailure=new PushSendError('fcm_unavailable');const ps=getAndroidPush(app)!.service;
 for(let i=0;i<5;i++){await ps.tick(new Date(Date.now()+3000));await t.pool.query("UPDATE android_push_outbox_v1 SET available_at=now()-interval '1 minute' WHERE status='pending'");}
 expect((await t.pool.query('SELECT status,attempts FROM android_push_outbox_v1')).rows[0]).toMatchObject({status:'failed',attempts:5});expect(calls).toBe(0);
});

it('ordinary completed replies enqueue once; observed read suppresses delivery across devices without deleting messages',async()=>{
 await registerPush();await chat('FICTIONAL ordinary input');
 const events=(await t.pool.query("SELECT * FROM android_notification_v1 WHERE source='generation'")).rows;expect(events).toHaveLength(1);const event=events[0];
 const unread=await call('GET','/android-push/unread');expect(unread.conversations.find((v:{conversation_id:string})=>v.conversation_id===cid).unread).toBe(1);
 const forged=await app.inject({method:'PUT',url:'/api/v1/android-push/read/'+cid,headers:{cookie},payload:{seq:999999}});expect(forged.statusCode).toBe(404);
 await call('PUT','/android-push/read/'+cid,{seq:event.last_message_seq});await call('PUT','/android-push/read/'+cid,{seq:0});
 expect((await t.pool.query('SELECT read_seq FROM conversation_read_v1')).rows[0].read_seq).toBe(event.last_message_seq);
 const ps=getAndroidPush(app)!.service;await ps.enqueueGeneration(t.db,event.generation_id);await ps.tick(new Date(Date.now()+3000));expect(pushDeliveries).toHaveLength(0);
 expect((await call('GET','/android-push/events/'+event.id)).event.already_read).toBe(true);expect((await call('GET','/android-push/unread')).conversations).toHaveLength(0);
 expect((await t.pool.query('SELECT count(*)::int n FROM message WHERE conversation_id=$1',[cid])).rows[0].n).toBe(2);
});
it('unseen ordinary reply uses same outbox, default hidden content and no replay or paid retry',async()=>{
 await registerPush();await chat('FICTIONAL unseen request');const ps=getAndroidPush(app)!.service;const before=calls;await ps.tick(new Date(Date.now()+3000));await ps.tick(new Date(Date.now()+3000));expect(pushDeliveries).toHaveLength(1);expect(pushDeliveries[0].body).not.toContain('虚构正常回复');expect(calls).toBe(before);
 await call('GET','/conversations/'+cid);await call('GET','/android-push/unread');expect((await t.pool.query('SELECT count(*)::int n FROM android_notification_v1')).rows[0].n).toBe(1);
});

it('wakeups and ordinary chat keep compatible tool declarations without a wakeup control tool',async()=>{
 const controls=()=>wires.at(-1)!.tools;
 await chat('FICTIONAL no plan');expect(JSON.stringify(controls())).not.toContain('wakeup_decide');
 const other=(await new ConversationRepository(t.db).create({agentId:agent,title:'Fictional other chat'})).id;
 const foreign=await plan({conversation_id:other});
 await chat('FICTIONAL plan belongs to other conversation');expect(JSON.stringify(controls())).not.toContain('wakeup_decide');
 const p=await plan();await chat('FICTIONAL enabled plan');const normal=controls();expect(JSON.stringify(normal)).not.toContain('wakeup_decide');
 const r=await run(p);expect(r.status).toBe('sent');expect(controls()).toEqual(normal);
 await call('PUT',`/agents/${agent}/wakeups/${p.id}`,{expected_version:p.version,config:{...p.config,enabled:false}});
 await chat('FICTIONAL disabled plan');expect(JSON.stringify(controls())).not.toContain('wakeup_decide');
 const enabled=await plan();await call('DELETE',`/agents/${agent}/wakeups/${enabled.id}`);
 await chat('FICTIONAL deleted plan');expect(JSON.stringify(controls())).not.toContain('wakeup_decide');
 expect((await s.plan(agent,foreign.id)).enabled).toBe(true);
});

it('an attempted call of the removed tool in ordinary chat cannot create a wakeup',async()=>{
 await plan();mode='ordinary-decision';const generation=await chat('FICTIONAL ordinary conversation');
 expect((await new GenerationRepository(t.db).findById(generation))?.runtimeSnapshot).not.toHaveProperty('wakeup');
 const rows=(await t.pool.query("SELECT status,error_code FROM tool_call WHERE generation_id=$1 AND tool_name='wakeup_decide'",[generation])).rows;
 expect(rows).toEqual([{status:'failed',error_code:'tool_error'}]);
 expect((await t.pool.query('SELECT count(*)::int n FROM wakeup_run_v1')).rows[0].n).toBe(0);
});

it('saved cancellation and superseded network failures do not block wakeups, but a genuinely pending latest send does',async()=>{
 const p=await plan();
 const pending=(await call('POST','/conversations/'+cid+'/messages',{content:'虚构取消前的消息'})).message;
 const r=await test(p);
 await getWakeupRunner(app)!.tick();expect((await s.run(agent,r.id)).reason).toBe('chat_busy');
 await call('POST','/conversations/'+cid+'/messages/'+pending.id+'/cancel-send',{});
 // The normal ten-second foreground cooldown remains valid; cancellation must
 // remove the indefinite chat_busy guard, not bypass that separate protection.
 expect(await s.eligibility(await s.run(agent,r.id),t.db)).toBe('foreground_priority');
 await t.pool.query('UPDATE wakeup_conversation_v1 SET pause_until=NULL WHERE conversation_id=$1',[cid]);
 await t.pool.query("UPDATE wakeup_run_v1 SET available_at=now()-interval '1 second' WHERE id=$1",[r.id]);
 await getWakeupRunner(app)!.tick();const afterCancel=await s.run(agent,r.id);expect(afterCancel.status,JSON.stringify({reason:afterCancel.reason})).toBe('sent');
 const orphan=(await call('POST','/conversations/'+cid+'/messages',{content:'虚构网络失败的旧消息'})).message;
 await chat('虚构已经继续的新消息');
 const {hasPendingUserSend}=await import('../src/chat/pending-send.js');expect(await hasPendingUserSend(t.db,cid)).toBe(false);
 expect((await new MessageRepository(t.db).findById(orphan.id))?.deletedAt).toBeNull();
});

it('repeated real wakeup generations do not append the same retained RECALL again',async()=>{
 const memory=new ManagedMemoryService(t.db);await memory.saveSettings(agent,{memory:'managed',tools:{}});
 await memory.mutate(agent,'create',{section:'DAILY',title:'fictional wakeup recall',content:'fictional-wakeup-dedup-payload',read_policy:'RECALL',keywords:['pebble']},'user:fixture');
 const a=await plan({prompt:'pebble'}),b=await plan({prompt:'pebble'});
 const first=await run(a);expect(first.status).toBe('sent');
 await t.pool.query("UPDATE wakeup_run_v1 SET outbound_started_at=now()-interval '10 minutes' WHERE id=$1",[first.id]);
 await t.pool.query("UPDATE wakeup_conversation_v1 SET last_started_at=now()-interval '1 hour',pause_until=NULL WHERE conversation_id=$1",[cid]);
 const pending=await test(b,'fictional-second-wakeup-dedup');await getWakeupRunner(app)!.tick();const second=await s.run(agent,pending.id);expect(second.status,second.reason??'').toBe('sent');
 const g=await new GenerationRepository(t.db).findById(second.generation_id!);const snapshot=g!.runtimeSnapshot as import('../src/chat/types.js').RuntimeSnapshot;
 expect(snapshot.memory_recall!.deduplicatedCount).toBe(1);expect(snapshot.memory_recall!.items.filter(i=>i.policy==='RECALL')).toHaveLength(0);
 const trigger=snapshot.context_messages!.find(m=>m.messageId==='wakeup:'+second.id)!;expect(trigger.content).not.toContain('fictional-wakeup-dedup-payload');
 expect(JSON.stringify(wires.at(-1)).split('fictional-wakeup-dedup-payload')).toHaveLength(2);
});
