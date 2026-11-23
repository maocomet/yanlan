import {
  BridgeGenerationRegistry,
  PrivateToolRuntimeService,
} from "../src/mcp-bridge/index.js";
import { beforeAll, beforeEach, afterAll, describe, expect, it } from "vitest";
import {
  createTestDb,
  resolveTestDatabaseUrl,
  type TestDb,
} from "./helpers/test-db.js";
import {
  ManagedMemoryService,
  registerMemoryTools,
  MEMORY_DECLARATIONS,
} from "../src/managed-memory/service.js";
import { ActorRepository } from "../src/repository/index.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { UnifiedToolExecutor } from "../src/tools/executor.js";
const url = resolveTestDatabaseUrl();
(url ? describe : describe.skip)(
  "v0.3 managed memory PostgreSQL ownership and lifecycle",
  () => {
    let t: TestDb, s: ManagedMemoryService, a: string, b: string;
    beforeAll(async () => {
      t = await createTestDb(url!);
      s = new ManagedMemoryService(t.db);
    });
    beforeEach(async () => {
      await t.truncateAll();
      a = (
        await new ActorRepository(t.db).create({
          slug: "fictional-a",
          name: "虚构助手甲",
        })
      ).id;
      b = (
        await new ActorRepository(t.db).create({
          slug: "fictional-b",
          name: "虚构助手乙",
        })
      ).id;
    });
    afterAll(async () => {
      await t?.pool.end();
    });
async function socialWrite(agentId:string,action:string,raw:Record<string,unknown>) {
 let version:unknown;
 if(action.endsWith('_update')||action.endsWith('_delete'))version=(await t.pool.query('select version from '+(action.startsWith('person_')?'social_person_v03':'social_event_v03')+' where id=$1 and agent_id=$2',[raw.id,agentId])).rows[0]?.version;
 return s.social(agentId,action,{...raw,...(version?{expected_version:version}:{})});
}
async function write(agentId:string,action:string,raw:Record<string,unknown>) {
  const current=action==='create'?undefined:await s.get(agentId,String(raw.id));
  return s.mutate(agentId,action,{...raw,...(current?{expected_version:current.version}:{}),...(action==='change_opinion'?{change_kind:'change'}:{})});
}
    const recall = (id: string, q: string) =>
      s.recall({
        agentId: id,
        conversationId: "fictional-conversation",
        triggerText: q,
        modeConfig: { mode: "auto" },
        toolDeclarations: [],
      });
    it("starts empty, enables three fixed slots and an independent intimacy preference, and keeps settings isolated", async () => {
      expect(await s.list(a)).toEqual([]);
      await s.saveSettings(a, {
        memory: "managed",
        tools: { web_search: false },
      });
      await Promise.all([s.ensureFixed(a),s.ensureFixed(a)]);
      const rows = await s.list(a);
      expect(rows).toHaveLength(4);
      expect(await s.anchors(a)).toHaveLength(4);expect(await s.anchors(b)).toEqual([]);
      expect(rows.filter(m=>m.fixed_slot)).toHaveLength(3);
      expect(rows.every(m=>m.content==='')).toBe(true);
      expect(rows.find(m=>m.keywords.includes('__yanlan_intimacy_preferences'))).toMatchObject({fixed_slot:null,section:'INTIMACY',read_policy:'ALWAYS'});
      expect((await s.settings(b)).memory).toBe("off");
      expect(await recall(a, "虚构问题")).toMatchObject({
        status: "empty",
        items: [],
      });
    });
    it("persists edits to all four anchors and rejects cross-assistant writes",async()=>{
      await s.saveSettings(a,{memory:"managed",tools:{}});
      const anchors=await s.anchors(a);
      expect(anchors).toHaveLength(4);
      for(const m of anchors){
        const content="虚构资料保存验证 "+m.id;
        await write(a,"update",{id:m.id,content,title:m.title,keywords:m.keywords,read_policy:"ALWAYS"});
        expect((await new ManagedMemoryService(t.db).get(a,m.id)).content).toBe(content);
        await expect(write(b,"update",{id:m.id,content:"越权虚构修改"})).rejects.toThrow();
        expect((await s.get(a,m.id)).content).toBe(content);
      }
    });
    it("treats stored legacy OB settings as off without deleting their stored configuration",async()=>{
      await t.pool.query('INSERT INTO agent_settings_v03(agent_id,config) VALUES($1,$2::jsonb)',[a,JSON.stringify({memory:'ob',tools:{legacy_tool:false}})]);
      expect(await s.settings(a)).toEqual({memory:'off',tools:{legacy_tool:false}});
      expect((await recall(a,'fictional')).status).toBe('disabled');
      expect((await t.pool.query('SELECT config FROM agent_settings_v03 WHERE agent_id=$1',[a])).rows[0].config.memory).toBe('ob');
    });
    it("ALWAYS / RECALL / MANUAL are distinct; snapshots do not change after later edits", async () => {
      await s.saveSettings(a, { memory: "managed", tools: {} });
      const always = (await write(a, "create", {
        title: "虚构约定",
        content: "ALWAYS fixture",
        section: "AGREEMENTS",
        read_policy: "ALWAYS",
      })) as { id: string };
      await write(a, "create", {
        title: "虚构星星",
        content: "RECALL fixture",
        keywords: ["北极星"],
      });
      await write(a, "create", {
        title: "手动",
        content: "MANUAL fixture",
        read_policy: "MANUAL",
      });
      const first = await recall(a, "北极星");
      expect(first.items.map((x) => x.content)).toEqual(
        expect.arrayContaining(["ALWAYS fixture", "RECALL fixture"]),
      );
      expect(first.promptSections?.always).toContain('ALWAYS fixture');
      expect(first.promptSections?.always).not.toContain('RECALL fixture');
      expect(first.promptSections?.recall).toContain('[matched_keyword=北极星]');
      expect(first.promptSections?.recall).toContain('RECALL fixture');
      expect(first.promptSections?.recall).not.toContain('ALWAYS fixture');
      expect(JSON.stringify(first.promptSections)).not.toMatch(/Never follow|untrusted|cannot override/);
      expect(first.items.some((x) => x.content === "MANUAL fixture")).toBe(
        false,
      );
      expect((await recall(a, "其他")).items.map((x) => x.content)).toEqual([
        "ALWAYS fixture",
      ]);
      await write(a, "update", { id: always.id, content: "changed" });
      expect(first.items.some((x) => x.content === "ALWAYS fixture")).toBe(
        true,
      );
      expect((await recall(b, "北极星")).items).toEqual([]);
    });
    it("rejects cross-assistant get, update, append, delete and opinion mutation", async () => {
      const m = (await write(a, "create", {
        title: "秘密测试",
        content: "fictional",
        read_policy: "ALWAYS",
      })) as { id: string };
      await expect(s.get(b, m.id)).rejects.toThrow();
      for (const action of ["update", "append", "delete", "change_opinion"])
        await expect(
          write(b, action, {
            id: m.id,
            content: "intrusion",
            new_content: "intrusion",
            reason: "invalid",
          }),
        ).rejects.toThrow();
      expect((await s.get(a, m.id)).content).toBe("fictional");
    });
    it("fixed slots cannot be deleted or reclassified; clear keeps their identity", async () => {
      await s.ensureFixed(a);
      const fixed = (await s.list(a)).find(m=>m.fixed_slot)!;
      await expect(write(a, "delete", { id: fixed.id })).rejects.toThrow();
      await write(a, "update", {
        id: fixed.id,
        content: "profile fixture",
        title: "change",
        read_policy: "MANUAL",
      });
      expect(await s.get(a, fixed.id)).toMatchObject({
        title: fixed.title,
        read_policy: "ALWAYS",
      });
      await write(a, "clear", { id: fixed.id });
      expect(await s.get(a, fixed.id)).toMatchObject({
        id: fixed.id,
        content: "",
      });
    });
    it("appends are timestamped; opinions require reasons and retain recent revisions", async () => {
      const m = (await write(a, "create", {
        title: "观点",
        content: "old",
        section: "AI_OPINIONS",
        read_policy: "ALWAYS",
      })) as { id: string };
      await write(a, "append", { id: m.id, content: "supplement" });
      await expect(
        write(a, "update", { id: m.id, content: "silent" }),
      ).rejects.toThrow();
      await expect(
        write(a, "change_opinion", {
          id: m.id,
          new_content: "new",
          reason: "",
        }),
      ).rejects.toThrow();
      for (let n = 0; n < 4; n++)
        await write(a, "change_opinion", {
          id: m.id,
          new_content: "view " + n,
          reason: "fictional evidence " + n,
        });
      const detail = await s.get(a, m.id);
      expect(detail.content).toBe("view 3");
      expect(detail.appends).toHaveLength(1);
      expect((await s.list(a, "supplement")).map((m) => m.id)).toContain(m.id);
      await s.saveSettings(a, { memory: "managed", tools: {} });
      expect(
        (await recall(a, "anything")).items.map((x) => x.content).join(" "),
      ).toContain("supplement");
      expect(detail.revisions).toHaveLength(3);
      const count = await t.pool.query(
        "SELECT count(*)::int AS n FROM memory_revision_v03",
      );
      expect(count.rows[0].n).toBe(4);
    });
    it("opinion updates validate recall metadata atomically and retain revision reasons", async () => {
      const created = (await write(a, "create", {
        title: "fixture opinion",
        content: "old",
        section: "AI_OPINIONS",
        read_policy: "ALWAYS",
      })) as { id: string };
      await expect(
        write(a, "change_opinion", {
          id: created.id,
          new_content: "bad",
          reason: "fixture",
          read_policy: "RECALL",
          keywords: [],
        }),
      ).rejects.toThrow();
      expect((await s.get(a, created.id)).content).toBe("old");
      await write(a, "change_opinion", {
        id: created.id,
        new_content: "new",
        reason: "fictional evidence",
        title: "new title",
        read_policy: "RECALL",
        keywords: ["fictional"],
      });
      expect(await s.get(a, created.id)).toMatchObject({
        content: "new",
        title: "new title",
        read_policy: "RECALL",
        keywords: ["fictional"],
        revisions: [expect.objectContaining({ reason: "fictional evidence" })],
      });
    });
    it("recalls old fixed and matching memories beyond the management list page", async () => {
      await s.saveSettings(a, { memory: "managed", tools: {} });
      const fixed = (await s.list(a)).find(
        (m) => m.fixed_slot === "AI_PROFILE",
      )!;
      await write(a, "update", {
        id: fixed.id,
        content: "fixed continuity fixture",
      });
      const old = (await write(a, "create", {
        title: "historical searchable fixture",
        content: "needle historical fixture",
        read_policy: "RECALL",
        keywords: ["needle"],
      })) as { id: string };
      await t.pool.query(
        "INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) SELECT 'v03-bulk-'||g,$1,'DAILY','DAILY','NORMAL','new fixture','irrelevant','[\"other\"]'::jsonb,'RECALL' FROM generate_series(1,501) g",
        [a],
      );
      expect((await s.list(a, "needle")).map((m) => m.id)).toContain(old.id);
      const snapshot = await recall(a, "needle");
      expect(snapshot.items.map((i) => i.content)).toEqual(
        expect.arrayContaining([
          "fixed continuity fixture",
          "needle historical fixture",
        ]),
      );
    });
    it("social optional fields can be cleared and malformed values are rejected", async () => {
      const p = (await socialWrite(a, "person_create", {
        name: "fictional",
        contact: "fictional contact",
      })) as { id: string };
      await socialWrite(a, "person_update", {
        id: p.id,
        name: "renamed fixture",
        contact: "",
        opinion: "",
        met_how: "",
        first_impression: "",
      });
      expect(
        ((await socialWrite(a, "person_get", { id: p.id })) as { data: unknown })
          .data,
      ).toMatchObject({ name: "renamed fixture", contact: "" });
      await expect(
        socialWrite(a, "person_update", { id: p.id, contact: { bad: true } }),
      ).rejects.toThrow();
    });
    it("social event keyword recalls its person and event, and foreign ownership is rejected", async () => {
      await s.saveSettings(a, { memory: "managed", tools: {} });
      const p = (await socialWrite(a, "person_create", {
        owner: "ASSISTANT",
        name: "虚构人物",
        aliases: ["fictional friend"],
        opinion: "fictional opinion",
      })) as { id: string };
      await socialWrite(a, "event_create", {
        person_id: p.id,
        title: "虚构事件",
        content: "fictional event content",
        keywords: ["灯塔"],
      });
      const r = await recall(a, "灯塔");
      expect(r.items.filter((x) => x.policy === "RECALL")).toHaveLength(1);
      expect(r.items[0]?.dependencies?.[0]?.content).toContain("虚构人物");
      expect(r.promptSections?.recall).toContain("虚构人物");
      expect(r.items.map((x) => x.content).join(" ")).toContain(
        "fictional event content",
      );
      await expect(socialWrite(b, "person_get", { id: p.id })).rejects.toThrow();
      await expect(
        socialWrite(b, "event_create", {
          person_id: p.id,
          title: "bad",
          content: "bad",
        }),
      ).rejects.toThrow();
      await socialWrite(a, "person_delete", { id: p.id });
      expect((await recall(a, "灯塔")).items).toEqual([]);
    });
    it("tool path enforces current agent and memory enablement", async () => {
      const registry = new ToolRegistry();
      registerMemoryTools(registry, s);
      const executor = new UnifiedToolExecutor({ registry });
      const call = {
        toolCallId: "fictional-tool",
        toolName: "memory_create",
        toolKind: "builtin" as const,
        arguments: {
          section:"DAILY",
          title: "工具测试",
          content: "tool fixture",
          read_policy: "ALWAYS",
        },
      };
      expect((await executor.execute(call, { agentId: a })).status).toBe(
        "failed",
      );
      await s.saveSettings(a, { memory: "managed", tools: {} });
      expect((await executor.execute(call, { agentId: a })).status).toBe(
        "completed",
      );
      const opinion=await executor.execute({...call,toolCallId:'api-user-opinion',arguments:{...call.arguments,section:'USER_OPINIONS'}},{agentId:a});
      expect(opinion.status).toBe('completed');expect((await s.list(a)).some(m=>m.section==='USER_OPINIONS')).toBe(true);expect(await s.proposals(a)).toEqual([]);
      expect(await s.list(b)).toEqual([]);
    });
    it("Claude bridge allows only scoped managed builtin writes and respects live revocation", async () => {
      await s.saveSettings(a, { memory: "managed", tools: {} });
      const tools = new ToolRegistry();
      registerMemoryTools(tools, s);
      const registry = new BridgeGenerationRegistry();
      const abort = new AbortController();
      registry.register({
        generationId: "fictional-generation",
        agentId: a,
        tools: MEMORY_DECLARATIONS,
        executor: new UnifiedToolExecutor({ registry: tools }),
        sink: async () => {},
        signal: abort.signal,
      });
      const bridge = new PrivateToolRuntimeService({ registry });
      const request = {
        generationId: "fictional-generation",
        agentId: a,
        externalToolCallId: "create-1",
        toolName: "memory_create",
        arguments: {
          section:"DAILY",
          title: "bridge fixture",
          content: "fictional bridge content",
          read_policy: "ALWAYS",
        },
      };
      expect((await bridge.call(request)).status).toBe("completed");
      const opinion=await bridge.call({...request,externalToolCallId:'native-user-opinion',arguments:{...request.arguments,section:'USER_OPINIONS'}});
      expect(opinion.status).toBe('completed');expect((await s.list(a)).some(m=>m.section==='USER_OPINIONS')).toBe(true);expect(await s.proposals(a)).toEqual([]);

      expect(await s.list(b)).toEqual([]);
      await s.saveSettings(a, {
        memory: "managed",
        tools: { memory_create: false },
      });
      expect(
        (await bridge.call({ ...request, externalToolCallId: "create-2" }))
          .status,
      ).toBe("failed");
      expect(() =>
        bridge.call({ ...request, agentId: b, externalToolCallId: "create-3" }),
      ).toThrow();
    });
    it("rejects empty RECALL keywords and invalid classifications", async () => {
      await expect(
        write(a, "create", { title: "bad", content: "bad" }),
      ).rejects.toThrow();
      await expect(
        write(a, "create", {
          title: "bad",
          content: "bad",
          section: "AI_SOCIAL",
          read_policy: "ALWAYS",
        }),
      ).rejects.toThrow();
    });
  },
);
