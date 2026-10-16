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
    const bootstrap = randomBytes(24).toString("hex");
    beforeAll(async () => {
      t = await createTestDb(url!);
    });
    beforeEach(async () => {
      await t.truncateAll();
      sentHeaders = [];
      const registry = new RuntimeRegistry().register(
        "openai-compatible",
        () =>
          new OpenRouterRuntime({
            apiKey: "synthetic-upstream-key",
            baseUrl: "https://fixture.example/v1",
            runtimeIdentity: "openai-compatible",
            fetchImpl: async () =>
              new Response(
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
              ),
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
          const result =
            request.method === "tools/list"
              ? { tools: [] }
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
      const m = await call("POST", `/conversations/${cid}/messages`, {
        content: "fictional question",
      });
      expect(m.statusCode).toBe(201);
      const g = await call("POST", `/conversations/${cid}/generations`, {
        message_ids: [m.json().message.id],
      });
      expect(g.statusCode).toBe(202);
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
