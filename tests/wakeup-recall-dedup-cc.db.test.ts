import { it, expect, vi } from "vitest";
import { sql } from "drizzle-orm";
import { mkdtemp, rm } from "node:fs/promises";
import { createTestDb, resolveTestDatabaseUrl } from "./helpers/test-db.js";
import { buildApp, getWakeupRunner } from "../src/server/app.js";
import { loadConfig } from "../src/config/load.js";
import {
  UserAccountRepository,
  DeviceSessionRepository,
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  RuntimeConfigRepository,
  CcSessionBindingRepository,
  GenerationRepository,
} from "../src/repository/index.js";
import { DeviceSessionService } from "../src/auth/device-session.js";
import { ManagedMemoryService } from "../src/managed-memory/service.js";
import {
  selectCcPromptMessages,
  serializeCcContext,
} from "../src/cc-worker/server.js";
import { BridgeGenerationRegistry } from "../src/mcp-bridge/generation-registry.js";
import { PrivateToolRuntimeService } from "../src/mcp-bridge/service.js";
import { InMemorySecretStore } from "../src/secret/SecretStore.js";
import { DEFAULT_CONFIG } from "../src/wakeup/schedule.js";
import { WakeupService } from "../src/wakeup/service.js";
import type { ExternalGenerateRequest } from "../src/external/protocol.js";
import type { FrozenCcSessionPlan } from "../src/cc-worker/session-coordinator.js";
it("native wakeups deduplicate retained recall and restore it after Epoch omission", async () => {
  const t = await createTestDb(resolveTestDatabaseUrl()!);
  await t.truncateAll();
  const dir = await mkdtemp("/tmp/yanlan-wakeup-cc-");
  const owner = await new UserAccountRepository(t.db).create({
      username: "fictional-wakeup-cc",
      passwordHash: "unused",
    }),
    cookie =
      "yanlan_session=" +
      (
        await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(
          owner.id,
          {},
        )
      ).token;
  const agent = (
    await new ActorRepository(t.db).create({
      slug: "fictional-wakeup-cc",
      name: "虚构Claude伙伴",
    })
  ).id;
  await new AgentProfileRepository(t.db).upsert({
    agentId: agent,
    systemPrompt: "Fictional stable persona.",
    userManaged: { configuration_state: "ready" },
  });
  const ext = await new ExternalRuntimeConfigRepository(t.db).create({
    name: "fictional-worker",
    baseUrl: "http://127.0.0.1:9",
    authTokenRef: "fixture",
  });
  await new RuntimeConfigRepository(t.db).create({
    agentId: agent,
    runtimeType: "external",
    externalRuntimeConfigId: ext.id,
    model: "claude-opus-5-5",
    params: { adapter: "claude-code" },
    capabilities: { tools: true },
  });
  await new ManagedMemoryService(t.db).saveSettings(agent, {
    memory: "managed",
    tools: {},
  });
  const cid = (
    await new ConversationRepository(t.db).create({ agentId: agent })
  ).id;
  const bridge = new BridgeGenerationRegistry(),
    privateTools = new PrivateToolRuntimeService({ registry: bridge }),
    wires: Array<
      ExternalGenerateRequest & { params: { cc_session: FrozenCcSessionPlan } }
    > = [];
  const abortAck = "running", holdWake = false;
  let nativeSession = "fixture-session", abortCalls = 0, releaseWake = () => {};
  // Exercise the production snapshot registry and its real Session control callbacks.
  const mockFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/abort")) {
      abortCalls++;
      return Response.json({
        generation_id: JSON.parse(String(init?.body)).generation_id,
        status: abortAck,
      });
    }
    if (String(url).endsWith("/tool-results"))
      return Response.json({ ok: true });
    const w = JSON.parse(String(init?.body));
    wires.push(w);
    if (["new", "fork"].includes(w.params.cc_session.mode))
      nativeSession = "fixture-session-" + wires.length;
    else
      nativeSession = w.params.cc_session.requestedSessionId ?? nativeSession;
    const f = (type: string, data: unknown) =>
      `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    let out = f("started", { cc_session_id: nativeSession });
    if (
      w.messages.some(
        (m: { message_id: string; is_trigger?: boolean }) =>
          m.is_trigger === true && m.message_id.startsWith("wakeup:"),
      )
    ) {
      const result = await privateTools.call({
        generationId: w.generation_id,
        agentId: agent,
        externalToolCallId: "fixture-wakeup-decision",
        toolName: "wakeup_decide",
        arguments: { action: "send" },
      });
      expect(result.status).toBe("completed");
    }
    out +=
      f("message.started", {
        external_message_id: "fictional-" + wires.length,
        seq_in_generation: 1,
      }) +
      f("text.delta", {
        external_message_id: "fictional-" + wires.length,
        delta: "虚构Claude回复",
      }) +
      f("message.completed", {
        external_message_id: "fictional-" + wires.length,
        content: "虚构Claude回复",
        role: "assistant",
        seq: 1,
      }) +
      f("done", {
        external_message_ids: ["fictional-" + wires.length],
        usage: {
          input_tokens: 123,
          output_tokens: 17,
          cache_read_tokens: 80,
          accuracy: "official",
        },
      });
    if (holdWake && w.messages.some((m: {message_id:string}) => m.message_id.startsWith("wakeup:"))) await new Promise<void>((resolve) => { releaseWake = resolve; });
    return new Response(out, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  vi.stubGlobal("fetch", mockFetch);
  const secrets = new InMemorySecretStore(
    Buffer.alloc(32, 4).toString("base64"),
  );
  await secrets.set("fixture", "fixture");
  const app = buildApp({
    db: t.db,
    logger: false,
    bridgeRegistry: bridge,
    secretStore: secrets,
    config: loadConfig({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + "/avatars",
    }),
  });
  const call = async (
    method: "GET" | "POST",
    path: string,
    payload?: unknown,
  ) => {
    const r = await app.inject({
      method,
      url: "/api/v1" + path,
      headers: { cookie },
      payload: payload as never,
    });
    expect(r.statusCode, r.body).toBeLessThan(400);
    return r.json();
  };
  try {
    const chat = async (text: string, conversation = cid) => {
      const m = (
          await call("POST", `/conversations/${conversation}/messages`, {
            content: text,
          })
        ).message,
        g = (
          await call("POST", `/conversations/${conversation}/generations`, {
            message_ids: [m.id],
          })
        ).generation.generation_id;
      await vi.waitFor(
        async () => {
          const row = await new GenerationRepository(t.db).findById(g);
          if (row?.status === "failed") {
            const events = (
              await t.pool.query(
                "SELECT payload FROM generation_event WHERE generation_id=$1 AND event_type='generation.error'",
                [g],
              )
            ).rows;
            throw Error("fictional failure " + JSON.stringify(events));
          }
          expect(row?.status).toBe("completed");
        },
        { timeout: 5000 },
      );
      await vi.waitFor(async () =>
        expect(
          (
            await new CcSessionBindingRepository(t.db).findByConversation(
              conversation,
            )
          )?.status,
        ).toBe("idle"),
      );
      await t.db.execute(
        sql`UPDATE wakeup_conversation_v1 SET pause_until=NULL`,
      );
      return { g, m };
    };
    const memory = new ManagedMemoryService(t.db);
    await memory.mutate(agent,'create',{section:'DAILY',title:'fictional native wake recall',content:'fictional-native-wake-recall-payload',keywords:['wakeFixture'],read_policy:'RECALL'},'user:fixture');
    await chat('fictional normal context');
    const plan=(await call('POST',`/agents/${agent}/wakeups`,{config:{...structuredClone(DEFAULT_CONFIG),conversation_id:cid,enabled:true,prompt:'wakeFixture'}})).plan;
    const service=new WakeupService(t.db);
    const wake=async(key:string)=>{await t.pool.query("UPDATE wakeup_run_v1 SET outbound_started_at=now()-interval '10 minutes'");await t.pool.query('UPDATE wakeup_conversation_v1 SET pause_until=NULL');const r=(await call('POST',`/agents/${agent}/wakeups/${plan.id}/test`,{confirm_usage:true,request_key:key})).run;await getWakeupRunner(app)!.tick();const done=await service.run(agent,r.id);expect(done.status,done.reason??'').toBe('sent');return done;};
    const first=await wake('fictional-native-recall-first');
    const second=await wake('fictional-native-recall-second');
    expect(wires.at(-1)!.params.cc_session.mode).toBe('resume');
    let snap=(await new GenerationRepository(t.db).findById(second.generation_id!))!.runtimeSnapshot as import('../src/chat/types.js').RuntimeSnapshot;
    expect(snap.memory_recall!.deduplicatedCount).toBe(1);
    expect(JSON.stringify(selectCcPromptMessages(wires.at(-1)!.messages,{mode:'resume',sessionId:'fixture'}))).not.toContain('fictional-native-wake-recall-payload');
    const after=await chat('fictional new epoch boundary');
    await t.db.execute(sql`INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot) VALUES('01K00000000000000000000990',${agent},${cid},'auto','completed','rotated','fictional-epoch','{}')`);
    await t.db.execute(sql`INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES('01K00000000000000000000991',${cid},1,${after.m.conversation_seq},'[]','[]','01K00000000000000000000990')`);
    await t.db.execute(sql`UPDATE conversation SET current_epoch_id='01K00000000000000000000991' WHERE id=${cid}`);
    const third=await wake('fictional-native-recall-omitted');
    expect(wires.at(-1)!.params.cc_session.mode).toBe('new');
    snap=(await new GenerationRepository(t.db).findById(third.generation_id!))!.runtimeSnapshot as import('../src/chat/types.js').RuntimeSnapshot;
    expect(snap.memory_recall!.items.some(i=>i.content==='fictional-native-wake-recall-payload')).toBe(true);
    expect(serializeCcContext(selectCcPromptMessages(wires.at(-1)!.messages,{mode:'new'})).split('fictional-native-wake-recall-payload')).toHaveLength(2);
    expect(((await new GenerationRepository(t.db).findById(first.generation_id!))!.runtimeSnapshot as import('../src/chat/types.js').RuntimeSnapshot).memory_recall!.renderedReference).toContain('fictional-native-wake-recall-payload');
    expect(abortCalls).toBe(0);
  } finally {releaseWake();await app.close();vi.unstubAllGlobals();await t.pool.end();await rm(dir,{recursive:true,force:true});}
},60000);
