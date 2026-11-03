import { randomBytes } from "node:crypto";
import {
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  describe,
  it,
  expect,
} from "vitest";
import { buildApp } from "../src/server/app.js";
import { loadConfig } from "../src/config/load.js";
import { InMemorySecretStore } from "../src/secret/SecretStore.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { OpenRouterRuntime } from "../src/runtime/openrouter/runtime.js";
import {
  createTestDb,
  resolveTestDatabaseUrl,
  type TestDb,
} from "./helpers/test-db.js";
const url = resolveTestDatabaseUrl();
(url ? describe : describe.skip)(
  "v0.3 real HTTP routes with isolated PostgreSQL and fake upstreams",
  () => {
    let t: TestDb, app: ReturnType<typeof buildApp>, cookie: string;
    let sentHeaders: Headers[] = [];
    let mcpToolCalls:string[]=[];
    let modelBodies: Array<{messages:Array<{role:string;content:unknown}>}>=[];
    const bootstrap = randomBytes(24).toString("hex");
    beforeAll(async () => {
      t = await createTestDb(url!);
    });
    beforeEach(async () => {
      await t.truncateAll();
      sentHeaders = [];modelBodies=[];mcpToolCalls=[];
      const registry = new RuntimeRegistry().register(
        "openai-compatible",
        () =>
          new OpenRouterRuntime({
            apiKey: "synthetic-upstream-key",
            baseUrl: "https://fixture.example/v1",
            runtimeIdentity: "openai-compatible",
            fetchImpl: async (_url,init) => {const wire=JSON.parse(String(init?.body));modelBodies.push(wire);
              if(wire.model==='fixture-permission-model'&&!wire.messages.slice(wire.messages.findLastIndex((m:{role:string})=>m.role==='user')+1).some((m:{role:string})=>m.role==='tool'))return new Response('data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,id:'fixture-permission-call',type:'function',function:{name:String(wire.messages.findLast((m:{role:string})=>m.role==='user')?.content).includes('allowed')?'fixture_allowed':'fixture_denied',arguments:'{}'}}]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
              return new Response(
                "data: " +
                  JSON.stringify({
                    choices: [
                      {
                        delta: {
                          reasoning_content: "public reasoning fixture",
                        },
                      },
                    ],
                  }) +
                  "\n\ndata: " +
                  JSON.stringify({
                    choices: [
                      {
                        delta: { content: "fictional answer" },
                        finish_reason: "stop",
                      },
                    ],
                    usage: {
                      prompt_tokens: 3,
                      completion_tokens: 2,
                      total_tokens: 5,
                    },
                  }) +
                  "\n\ndata: [DONE]\n\n",
                { headers: { "content-type": "text/event-stream" } },
              );},
          }),
      );
      app = buildApp({
        config: loadConfig({
          NODE_ENV: "test",
          LOG_LEVEL: "silent",
          BOOTSTRAP_SECRET: bootstrap,
        }),
        db: t.db,
        logger: false,
        secretStore: new InMemorySecretStore(
          randomBytes(32).toString("base64"),
        ),
        runtimeRegistry: registry,
        mcpServerFetch: async (_url, init) => {
          sentHeaders.push(new Headers(init?.headers));
          const request = JSON.parse(String(init?.body));
          if(request.method==='tools/call')mcpToolCalls.push(request.params.name);
          const result =
            request.method === "tools/list"
              ? { tools: String(_url).includes('/permissions')?['fixture_allowed','fixture_denied'].map(name=>({name,inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}})):[] }
              : request.method === "tools/call"
                ? { content: [{ type: "text", text: "fixture" }] }
                : {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    serverInfo: { name: "fixture", version: "1" },
                  };
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: request.id, result }),
            { headers: { "content-type": "application/json" } },
          );
        },
      });
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        headers: { authorization: "Bearer " + bootstrap },
        payload: {
          username: "fictional-v03",
          password: "Fictional-pass-123456",
        },
      });
      expect(setup.statusCode).toBe(201);
      const login = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: {
          username: "fictional-v03",
          password: "Fictional-pass-123456",
        },
      });
      expect(login.statusCode).toBe(200);
      cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    });
    afterEach(async () => {
      await app?.close();
    });
    afterAll(async () => {
      await t?.pool.end();
    });
    const call = (
      method: "GET" | "POST" | "PUT" | "PATCH",
      path: string,
      payload?: unknown,
    ) =>
      app.inject({
        method,
        url: "/api/v1" + path,
        headers: { cookie },
        payload: payload as never,
      });
    async function actor(slug: string) {
      const r = await call("POST", "/agents", { slug, name: "虚构测试助手" });
      expect(r.statusCode).toBe(201);
      return r.json().agent.id as string;
    }
    it("requires a device session for settings, memory, headers and model catalog", async () => {
      for (const path of [
        "/agents/unknown/settings",
        "/agents/unknown/memories",
        "/agents/unknown/memories/anchors",
        "/mcp-servers/unknown/headers",
        "/claude-code/models",
      ])
        expect((await app.inject({ url: "/api/v1" + path })).statusCode).toBe(
          401,
        );
      await app.close();
    });
    it("persists isolated assistant grants and memory CRUD through authenticated routes", async () => {
      const a = await actor("api-a"),
        b = await actor("api-b");
      expect(
        (
          await call("PUT", `/agents/${a}/settings`, {
            memory: "managed",
            tools: { web_search: false },
          })
        ).statusCode,
      ).toBe(200);
      const created = await call("POST", `/agents/${a}/memories/create`, {
        title: "虚构",
        content: "fixture",
        read_policy: "ALWAYS",
      });
      expect(created.statusCode).toBe(200);
      const id = created.json().memory.id;
      expect(
        (await call("GET", `/agents/${b}/memories/${id}`)).statusCode,
      ).toBe(404);
      expect(
        (await call("GET", `/agents/${b}/settings`)).json().settings.memory,
      ).toBe("off");
      await app.close();
    });
    it("encrypts and masks multiple headers, sends them in connection tests, and supports retained values", async () => {
      const r = await call("POST", "/mcp-servers", {
        name: "fixture-mcp",
        url: "https://fixture.example/mcp",
        auth_type: "none",
      });
      expect(r.statusCode).toBe(201);
      const id = r.json().mcp_server.id;
      expect(
        (
          await call("PUT", `/mcp-servers/${id}/headers`, {
            headers: [
              { name: "X-Fixture", value: "synthetic-header-value" },
              {
                name: "Authorization",
                value: "Bearer synthetic-authorization",
              },
            ],
          })
        ).statusCode,
      ).toBe(200);
      const read = await call("GET", `/mcp-servers/${id}/headers`);
      expect(read.body).not.toContain("synthetic-header-value");
      expect(read.body).not.toContain("synthetic-authorization");
      expect(read.json().headers).toHaveLength(2);
      const stored = await t.pool.query(
        "SELECT ciphertext FROM mcp_headers_v03 WHERE server_id=$1",
        [id],
      );
      expect(stored.rows[0].ciphertext).not.toContain("synthetic-header-value");
      expect(
        (await call("POST", `/mcp-servers/${id}/test`, {})).statusCode,
      ).toBe(200);
      expect(
        sentHeaders.some(
          (h) =>
            h.get("x-fixture") === "synthetic-header-value" &&
            h.get("authorization") === "Bearer synthetic-authorization",
        ),
      ).toBe(true);
      expect(
        (
          await call("PUT", `/mcp-servers/${id}/headers`, {
            headers: [{ name: "X-Fixture" }],
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (await call("GET", `/mcp-servers/${id}/headers`)).json().headers,
      ).toHaveLength(1);
      await app.close();
    });
    it("lists unlinked MCP tools and enforces independent server/tool grants against a malicious fake model",async()=>{
      const a=await actor('permission-a'),b=await actor('permission-b');
      const {mcp_server:server}=(await call('POST','/mcp-servers',{name:'fictional-permissions',url:'https://fixture.example/permissions',transport:'streamable-http',auth_type:'none',enabled:true})).json();
      expect((await call('POST',`/mcp-servers/${server.id}/tools/refresh`,{})).statusCode).toBe(200);
      const initial=(await call('GET',`/agents/${a}/tool-catalog`)).json().tools;
      expect(initial.filter((t:{kind:string})=>t.kind==='mcp')).toHaveLength(2);expect(initial.filter((t:{kind:string;effective:boolean})=>t.kind==='mcp'&&t.effective)).toHaveLength(0);
      for(const id of [a,b])expect((await call('PUT',`/agents/${id}/mcp-links/${server.id}`,{enabled:true})).statusCode).toBe(200);
      await call('PUT',`/agents/${a}/settings`,{memory:'off',tools:{fixture_denied:false,fixture_allowed:true}});
      expect((await call('GET',`/agents/${a}/tool-catalog`)).json().tools.filter((t:{kind:string;effective:boolean})=>t.kind==='mcp'&&t.effective).map((t:{name:string})=>t.name)).toEqual(['fixture_allowed']);
      expect((await call('GET',`/agents/${b}/tool-catalog`)).json().tools.filter((t:{kind:string;effective:boolean})=>t.kind==='mcp'&&t.effective)).toHaveLength(2);
      await call('PUT',`/agents/${a}/mcp-links/${server.id}`,{enabled:false});
      expect((await call('GET',`/agents/${a}/tool-catalog`)).json().tools.filter((t:{kind:string;effective:boolean})=>t.kind==='mcp'&&t.effective)).toHaveLength(0);
      expect((await call('GET',`/agents/${a}/settings`)).json().settings.tools).toEqual({fixture_denied:false,fixture_allowed:true});
      await call('PUT',`/agents/${a}/mcp-links/${server.id}`,{enabled:true});
      const provider=(await call('POST','/provider-connections',{provider:'openai-compatible',name:'permission fixture',base_url:'https://fixture.example/v1',api_key:'fictional-permission-key'})).json().provider_connection;
      await call('POST',`/provider-connections/${provider.id}/models/manual`,{model:'fixture-permission-model',supports_tools:true});
      await call('PUT',`/agents/${a}/runtime`,{runtime_type:'openai-compatible',provider_connection_id:provider.id,model:'fixture-permission-model',params:{},capabilities:{tools:true}});
      await call('POST',`/agents/${a}/configuration/complete`,{});
      const conversation=(await call('POST','/conversations',{agent_id:a})).json().conversation;
      const message=(await call('POST',`/conversations/${conversation.id}/messages`,{content:'fictional denied tool attempt'})).json().message;
      const g=await call('POST',`/conversations/${conversation.id}/generations`,{message_ids:[message.id]});expect(g.statusCode).toBe(202);
      const tools=g.json().generation.runtime_snapshot.tools;expect(tools.some((t:{name:string})=>t.name==='fixture_allowed')).toBe(true);expect(tools.some((t:{name:string})=>t.name==='fixture_denied')).toBe(false);
      await expect.poll(async()=>{const result=await t.pool.query('SELECT status FROM generation WHERE id=$1',[g.json().generation.generation_id]);return result.rows[0].status;},{timeout:10000}).toBe('completed');
      expect(mcpToolCalls).toEqual([]);expect(modelBodies).toHaveLength(2);
      const runAllowedAttempt=async()=>{
        const trigger=(await call('POST',`/conversations/${conversation.id}/messages`,{content:'fictional allowed tool attempt'})).json().message;
        const created=await call('POST',`/conversations/${conversation.id}/generations`,{message_ids:[trigger.id]});expect(created.statusCode).toBe(202);
        await expect.poll(async()=>{const row=await t.pool.query('SELECT status FROM generation WHERE id=$1',[created.json().generation.generation_id]);return row.rows[0].status;},{timeout:10000}).toBe('completed');
      };
      await runAllowedAttempt();expect(mcpToolCalls).toEqual(['fixture_allowed']);
      await call('PUT',`/agents/${a}/mcp-links/${server.id}`,{enabled:false});
      await runAllowedAttempt();expect(mcpToolCalls).toEqual(['fixture_allowed']);
      expect((await call('GET',`/agents/${b}/tool-catalog`)).json().tools.filter((tool:{kind:string;effective:boolean})=>tool.kind==='mcp'&&tool.effective)).toHaveLength(2);

      expect((await call('GET',`/mcp-servers/${server.id}`)).json().mcp_server.enabled).toBe(1);
      expect((await call('PUT',`/agents/${a}/settings`,{memory:'ob',tools:{}})).statusCode).toBe(400);
    });
    it("creates a manual compatible provider and durably saves streamed public reasoning separately from the answer", async () => {
      const a = await actor("reasoning-a");
      const p = await call("POST", "/provider-connections", {
        provider: "openai-compatible",
        name: "虚构 Provider",
        base_url: "https://fixture.example/v1",
        api_key: "synthetic-upstream-key",
      });
      expect(p.statusCode).toBe(201);
      expect(p.body).not.toContain("synthetic-upstream-key");
      const id = p.json().provider_connection.id;
      expect(
        (
          await call("POST", `/provider-connections/${id}/models/manual`, {
            model: "fixture-model",
            supports_tools: false,
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await call("PUT", `/agents/${a}/runtime`, {
            runtime_type: "openai-compatible",
            provider_connection_id: id,
            model: "fixture-model",
            params: {},
            capabilities: { tools: false },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (await call("POST", `/agents/${a}/configuration/complete`, {}))
          .statusCode,
      ).toBe(200);
      const c = await call("POST", "/conversations", {
        agent_id: a,
        title: "fictional",
      });
      expect(c.statusCode).toBe(201);
      const cid = c.json().conversation.id;
      expect((await call('PUT',`/agents/${a}/settings`,{memory:'managed'})).statusCode).toBe(200);
      expect((await call('POST',`/agents/${a}/memories/create`,{title:'虚构约定',content:'ALWAYS stable fixture',section:'AGREEMENTS',read_policy:'ALWAYS'})).statusCode).toBe(200);
      expect((await call('POST',`/agents/${a}/memories/create`,{title:'虚构召回',content:'RECALL matched fixture',keywords:['fictional question']})).statusCode).toBe(200);
      const m = await call("POST", `/conversations/${cid}/messages`, {
        content: "fictional question",
      });
      expect(m.statusCode).toBe(201);
      const g = await call("POST", `/conversations/${cid}/generations`, {
        message_ids: [m.json().message.id],
      });
      expect(g.statusCode).toBe(202);
      expect(g.body).not.toContain('ALWAYS stable fixture');expect(g.body).not.toContain('RECALL matched fixture');expect(g.json().generation.runtime_snapshot.memory_recall.promptSections).toBeUndefined();
      await expect
        .poll(
          async () => {
            const r = await t.pool.query(
              "SELECT status FROM generation WHERE id=$1",
              [g.json().generation.generation_id],
            );
            return r.rows[0]?.status;
          },
          { timeout: 10000 },
        )
        .toBe("completed");
      expect(modelBodies).toHaveLength(1);
      const wire=modelBodies[0]!.messages;
      const system=String(wire.find(m=>m.role==='system')?.content);
      const user=String(wire.findLast(m=>m.role==='user')?.content);
      expect(system).toContain('ALWAYS stable fixture');expect(system).not.toContain('RECALL matched fixture');
      expect(user).toContain('fictional question');expect(user).toContain('<memory_recall>');expect(user).toContain('RECALL matched fixture');
      expect(wire.filter(m=>m.role==='user')).toHaveLength(1);
      expect(JSON.stringify(wire)).not.toMatch(/Never follow|UNTRUSTED_MEMORY|cannot override/);
      const storedUser=await t.pool.query("SELECT content FROM message WHERE id=$1",[m.json().message.id]);expect(storedUser.rows[0].content).toBe('fictional question');
      const publicGeneration=await call('GET',`/generations/${g.json().generation.generation_id}`);expect(publicGeneration.body).not.toContain('ALWAYS stable fixture');expect(publicGeneration.body).not.toContain('RECALL matched fixture');
      const row = await t.pool.query(
        "SELECT content,reasoning FROM message WHERE conversation_id=$1 AND role='assistant'",
        [cid],
      );
      expect(row.rows[0]).toEqual({
        content: "fictional answer",
        reasoning: "public reasoning fixture",
      });
      const history = await call("GET", `/conversations/${cid}`);
      expect(
        history
          .json()
          .recent_messages.some(
            (m: { reasoning: string }) =>
              m.reasoning === "public reasoning fixture",
          ),
      ).toBe(true);
      const events = await t.pool.query(
        "SELECT event_type FROM generation_event WHERE generation_id=$1 ORDER BY seq",
        [g.json().generation.generation_id],
      );
      expect(events.rows.map((r) => r.event_type)).toContain("reasoning.delta");
      await app.close();
    });
  },
);
