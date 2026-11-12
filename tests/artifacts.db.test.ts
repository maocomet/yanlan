import { beforeAll, beforeEach, afterAll, it, expect, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import {
  createTestDb,
  resolveTestDatabaseUrl,
  type TestDb,
} from "./helpers/test-db.js";
import {
  ArtifactService,
  linkFinalArtifacts,
} from "../src/artifacts/service.js";
import { artifactAuditArguments } from "../src/artifacts/tools.js";
import { UnixPdfRenderer, type PdfRenderer } from "../src/artifacts/pdf.js";
import { AttachmentStorage } from "../src/attachment/storage.js";
import {
  ActorRepository,
  UserAccountRepository,
  ConversationRepository,
  GenerationRepository,
  MessageRepository,
  GenerationMessageLinkRepository,
  ToolCallRepository,
  DeviceSessionRepository,
} from "../src/repository/index.js";
import { buildApp } from "../src/server/app.js";
import { loadConfig } from "../src/config/load.js";
import { DeviceSessionService } from "../src/auth/device-session.js";
import { InMemorySecretStore } from "../src/secret/SecretStore.js";
import { RuntimeRegistry } from "../src/runtime/registry.js";
import { OpenRouterRuntime } from "../src/runtime/openrouter/runtime.js";
import {
  BridgeGenerationRegistry,
  PrivateToolRuntimeService,
} from "../src/mcp-bridge/index.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { ulid } from "../src/types/ulid.js";
let t: TestDb,
  dir: string,
  uid: string,
  aid: string,
  bid: string,
  cid: string,
  service: ArtifactService,
  storage: AttachmentStorage;
const unavailable: PdfRenderer = {
  available: async () => false,
  render: async () => {
    throw Error("no renderer");
  },
};
beforeAll(async () => {
  t = await createTestDb(resolveTestDatabaseUrl()!);
  dir = await mkdtemp("/tmp/yanlan-artifact-files-");
});
afterAll(async () => {
  await t.pool.end();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await t.truncateAll();
  uid = (
    await new UserAccountRepository(t.db).create({
      username: "fictional-file-owner",
      passwordHash: "unused",
    })
  ).id;
  aid = (
    await new ActorRepository(t.db).create({
      name: "虚构文件伙伴",
      slug: "artifact-fixture",
    })
  ).id;
  bid = (
    await new ActorRepository(t.db).create({
      name: "虚构未授权伙伴",
      slug: "artifact-other",
    })
  ).id;
  cid = (await new ConversationRepository(t.db).create({ agentId: aid })).id;
  storage = new AttachmentStorage(dir);
  service = new ArtifactService(t.db, storage, unavailable, 30 * 1024 * 1024);
});
async function session(
  s = service,
  agent = aid,
  conversation = cid,
  extra: Record<string, unknown> = {},
) {
  const g = await new GenerationRepository(t.db).create({
    agentId: agent,
    conversationId: conversation,
    status: "running",
    systemPromptSnapshot: "fictional",
    runtimeSnapshot: {
      capabilities: { tools: true },
      tools: await s.declarations(agent),
      ...extra,
    },
  });
  const m = await new MessageRepository(t.db).create({
    conversationId: conversation,
    conversationSeq: 1,
    authorKind: "user",
    role: "user",
    content: "fictional request",
  });
  await new GenerationMessageLinkRepository(t.db).create({
    generationId: g.id,
    messageId: m.id,
    direction: "input",
    isTrigger: true,
    seqInGeneration: 0,
    roleSnapshot: "user",
    contentSnapshot: m.content,
  });
  const call = async (
    name: string,
    args: unknown,
    which = agent,
    signal?: AbortSignal,
  ) => {
    const tc = await new ToolCallRepository(t.db).create({
      id: ulid(),
      generationId: g.id,
      callSeq: await new ToolCallRepository(t.db).nextCallSeq(g.id),
      toolName: name,
      toolKind: "builtin",
      arguments: artifactAuditArguments(name, args),
      status: "running",
    });
    const method = {
      artifact_begin: "begin",
      artifact_append: "append",
      artifact_finalize: "finalize",
      artifact_abort: "abort",
    }[name] as "begin";
    return s[method](
      { toolCallId: tc.id, agentId: which, signal },
      args,
    ) as Promise<Record<string, unknown>>;
  };
  return { g, call };
}
async function enable(s = service) {
  const v = await s.grant(aid);
  await s.save(uid, aid, { enabled: true, version: v.version });
}
async function draft(
  h: Awaited<ReturnType<typeof session>>,
  name = "测试.txt",
  format = "txt",
) {
  return (await h.call("artifact_begin", { format, filename: name }))
    .draft_id as string;
}
it("explicit default-off, independent partner, frozen grant version and current revocation/re-enable fail closed", async () => {
  expect(await service.grant(aid)).toEqual({ enabled: false, version: 0 });
  expect(await service.declarations(aid)).toEqual([]);
  const before = await session();
  await expect(draft(before)).rejects.toMatchObject({ code: "invalid_state" });
  await t.pool.query("UPDATE generation SET status=$1 WHERE id=$2", [
    "completed",
    before.g.id,
  ]);
  await enable();
  expect(await service.declarations(bid)).toEqual([]);
  const h = await session(
      service,
      aid,
      (await new ConversationRepository(t.db).create({ agentId: aid })).id,
    ),
    id = await draft(h);
  await expect(
    h.call(
      "artifact_append",
      { draft_id: id, sequence: 0, content: "secret" },
      bid,
    ),
  ).rejects.toMatchObject({ code: "invalid_state" });
  await service.save(uid, aid, { enabled: false, version: 1 });
  await service.save(uid, aid, { enabled: true, version: 2 });
  await expect(
    h.call("artifact_append", { draft_id: id, sequence: 0, content: "secret" }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  await expect(
    service.save("fictional-foreign", aid, { enabled: true, version: 3 }),
  ).rejects.toMatchObject({ code: "not_found" });
});
it("UTF-8 >64KiB chunks, monotonic append, duplicate hash/finalize, durable bytes and no source in tool results", async () => {
  await enable();
  const h = await session(),
    id = await draft(h, "虚构长文件.md", "md"),
    chunk = "# 猫猫的测试\n" + "中文内容\n".repeat(600);
  let text = "";
  for (let n = 0; n < 9; n++) {
    text += chunk;
    const args = { draft_id: id, sequence: n, content: chunk };
    expect(JSON.stringify(await h.call("artifact_append", args))).not.toContain(
      "中文内容",
    );
    await h.call("artifact_append", args);
  }
  expect(Buffer.byteLength(text)).toBeGreaterThan(65536);
  await expect(
    h.call("artifact_append", {
      draft_id: id,
      sequence: 8,
      content: "changed",
    }),
  ).rejects.toMatchObject({ code: "version_conflict" });
  await expect(
    h.call("artifact_append", { draft_id: id, sequence: 99, content: "gap" }),
  ).rejects.toMatchObject({ code: "validation_error" });
  const out = await h.call("artifact_finalize", { draft_id: id });
  expect(await h.call("artifact_finalize", { draft_id: id })).toEqual(out);
  expect(out.mime_type).toContain("text/markdown");
  expect(out).toMatchObject({
    attachment_id: out.id,
    filename: "虚构长文件.md",
    status: "ready",
  });
  expect(JSON.stringify(out)).not.toMatch(/storage_key|中文内容|\/tmp\//);
  const a = (
    await t.pool.query("SELECT * FROM attachment_asset WHERE id=$1", [out.id])
  ).rows[0];
  expect((await readFile(storage.resolvePath(a.storage_key))).toString()).toBe(
    text,
  );
  expect(a.size_bytes).toBe(Buffer.byteLength(text));
  const samples = await import("node:fs/promises");
  await samples.writeFile(
    "reports/artifact-creation-v1-20261111/long-file-check.json",
    JSON.stringify(
      {
        format: "md",
        size_bytes: a.size_bytes,
        sha256: a.sha256,
        segments: 9,
        reconstructed_utf8: true,
      },
      null,
      2,
    ),
  );
  expect(
    (
      await t.pool.query(
        "SELECT count(*) n FROM generation_attachment_link WHERE generation_id=$1",
        [h.g.id],
      )
    ).rows[0].n,
  ).toBe("1");
  expect(
    (
      await t.pool.query(
        "SELECT sum(octet_length(content)) n FROM artifact_chunk_v1 WHERE draft_id=$1",
        [id],
      )
    ).rows[0].n,
  ).toBe("0");
});
it("guess/replay/cross-generation, background and deleted conversation are rejected; no output on cancellation", async () => {
  await enable();
  const h = await session(),
    id = await draft(h);
  await h.call("artifact_append", {
    draft_id: id,
    sequence: 0,
    content: "fictional",
  });
  const signal = new AbortController();
  signal.abort();
  await expect(
    h.call("artifact_finalize", { draft_id: id }, aid, signal.signal),
  ).rejects.toMatchObject({ code: "invalid_state" });
  const other = (
      await new ConversationRepository(t.db).create({ agentId: aid })
    ).id,
    k = await session(service, aid, other);
  await expect(
    k.call("artifact_finalize", { draft_id: id }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  await t.pool.query(
    "UPDATE generation SET runtime_snapshot=runtime_snapshot||$1::jsonb WHERE id=$2",
    [JSON.stringify({ wakeup: { kind: "fixture" } }), k.g.id],
  );
  await expect(draft(k, "background.txt")).rejects.toMatchObject({
    code: "invalid_state",
  });
  await t.pool.query("UPDATE conversation SET deleted_at=now() WHERE id=$1", [
    cid,
  ]);
  await expect(
    h.call("artifact_finalize", { draft_id: id }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  expect(
    (await t.pool.query("SELECT count(*) n FROM generation_attachment_link"))
      .rows[0].n,
  ).toBe("0");
});
it("revoke while rendering prevents publication, rolls back quota and cleans staged output", async () => {
  let release!: (b: Buffer) => void, started!: () => void;
  const entered = new Promise<void>((r) => {
    started = r;
  });
  const pdf: PdfRenderer = {
    available: async () => true,
    render: async () => {
      started();
      return new Promise<Buffer>((r) => {
        release = r;
      });
    },
  };
  service = new ArtifactService(t.db, storage, pdf, 30 * 1024 * 1024);
  await enable();
  const h = await session(),
    id = await draft(h, "安全测试.pdf", "pdf");
  await h.call("artifact_append", {
    draft_id: id,
    sequence: 0,
    content: "<p>fictional</p>",
  });
  const pending = h.call("artifact_finalize", { draft_id: id });
  await entered;
  await expect(
    h.call("artifact_finalize", { draft_id: id }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  await service.save(uid, aid, { enabled: false, version: 1 });
  release(Buffer.from("%PDF- fictional mock, not a real PDF sample"));
  await expect(pending).rejects.toMatchObject({ code: "invalid_state" });
  expect(
    (
      await t.pool.query(
        "SELECT count(*) n FROM attachment_asset WHERE status IN ('ready','processing')",
      )
    ).rows[0].n,
  ).toBe("0");
  expect(await readdir(storage.resolvePath(".staging"))).toEqual([]);
});
it("disk error, quota refusal, DB publication failure and restart/terminal cleanup never expose ready files", async () => {
  await enable();
  const h = await session(),
    id = await draft(h);
  await h.call("artifact_append", {
    draft_id: id,
    sequence: 0,
    content: "fictional",
  });
  const spy = vi
    .spyOn(storage, "commitTemp")
    .mockRejectedValueOnce(Error("fictional disk error"));
  await expect(
    h.call("artifact_finalize", { draft_id: id }),
  ).rejects.toMatchObject({ code: "invalid_state" });
  spy.mockRestore();
  const id2 = await draft(h, "quota.txt");
  await h.call("artifact_append", {
    draft_id: id2,
    sequence: 0,
    content: "fictional",
  });
  const limited = new ArtifactService(t.db, storage, unavailable, 2),
    capped = await session(
      limited,
      aid,
      (await new ConversationRepository(t.db).create({ agentId: aid })).id,
    );
  const id3 = await draft(capped);
  await capped.call("artifact_append", {
    draft_id: id3,
    sequence: 0,
    content: "long",
  });
  await expect(
    capped.call("artifact_finalize", { draft_id: id3 }),
  ).rejects.toMatchObject({ code: "validation_error" });
  await t.pool.query(
    "CREATE FUNCTION artifact_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$; CREATE TRIGGER artifact_fixture_failure BEFORE INSERT ON generation_attachment_link FOR EACH ROW EXECUTE FUNCTION artifact_fixture_failure()",
  );
  try {
    await expect(
      h.call("artifact_finalize", { draft_id: id2 }),
    ).rejects.toMatchObject({ code: "invalid_state" });
  } finally {
    await t.pool.query(
      "DROP TRIGGER artifact_fixture_failure ON generation_attachment_link; DROP FUNCTION artifact_fixture_failure()",
    );
  }
  await t.pool.query("UPDATE generation SET status='aborted'");
  await new ArtifactService(t.db, storage, unavailable, 30e6).cleanup();
  expect(
    (
      await t.pool.query(
        "SELECT count(*) n FROM artifact_draft_v1 WHERE status IN ('draft','rendering','ready')",
      )
    ).rows[0].n,
  ).toBe("0");
  expect(
    (
      await t.pool.query(
        "SELECT count(*) n FROM attachment_asset WHERE status IN ('processing','ready')",
      )
    ).rows[0].n,
  ).toBe("0");
});
it("authenticated cards survive failed final text, final-message linking is idempotent, Range headers and existing attachment deletion rules stay intact", async () => {
  await enable();
  const h = await session(),
    id = await draft(h);
  await h.call("artifact_append", {
    draft_id: id,
    sequence: 0,
    content: "虚构 UTF-8 文件",
  });
  const out = await h.call("artifact_finalize", { draft_id: id });
  const sample = await import("node:fs/promises");
  await sample.mkdir("reports/artifact-creation-v1-20261111/samples", {
    recursive: true,
  });
  const data = (
    await t.pool.query("SELECT storage_key FROM attachment_asset WHERE id=$1", [
      out.id,
    ])
  ).rows[0];
  await sample.writeFile(
    "reports/artifact-creation-v1-20261111/samples/chinese.txt",
    await readFile(storage.resolvePath(data.storage_key)),
  );
  const markdown = await draft(h, "给猫猫的虚构纸笺.md", "md");
  await h.call("artifact_append", {
    draft_id: markdown,
    sequence: 0,
    content:
      "# 给猫猫的小纸笺\n\n这是一份虚构的 Markdown 验收资料。\n\n- 能保存中文\n- 文件来自隔离测试\n",
  });
  const md = await h.call("artifact_finalize", { draft_id: markdown });
  const mdAsset = (
    await t.pool.query("SELECT storage_key FROM attachment_asset WHERE id=$1", [
      md.id,
    ])
  ).rows[0];
  await sample.writeFile(
    "reports/artifact-creation-v1-20261111/samples/chinese.md",
    await readFile(storage.resolvePath(mdAsset.storage_key)),
  );
  const app = buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + "/avatars",
    }),
    db: t.db,
    logger: false,
    secretStore: new InMemorySecretStore(randomBytes(32).toString("base64")),
  });
  try {
    const cookie =
      "yanlan_session=" +
      (
        await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(
          uid,
          {},
        )
      ).token;
    expect(
      (await app.inject({ url: String(out.content_url) })).statusCode,
    ).toBe(401);
    const recovery = await app.inject({
      url: `/api/v1/conversations/${cid}/artifacts`,
      headers: { cookie },
    });
    expect(recovery.statusCode).toBe(200);
    expect(recovery.headers["cache-control"]).toContain("no-store");
    expect(recovery.json().artifacts[0].message_id).toBeNull();
    const file = await app.inject({
      url: String(out.content_url),
      headers: { cookie, range: "bytes=0-5" },
    });
    expect(file.statusCode).toBe(206);
    expect(file.headers["content-disposition"]).toContain("attachment");
    const message = await new MessageRepository(t.db).create({
      conversationId: cid,
      conversationSeq: 2,
      authorKind: "ai",
      agentId: aid,
      role: "assistant",
      content: "已制作虚构测试文件",
    });
    await new GenerationMessageLinkRepository(t.db).create({
      generationId: h.g.id,
      messageId: message.id,
      direction: "output",
      seqInGeneration: 1,
      roleSnapshot: "assistant",
      contentSnapshot: message.content,
    });
    await linkFinalArtifacts(t.db, h.g.id);
    await linkFinalArtifacts(t.db, h.g.id);
    expect(
      (
        await t.pool.query(
          "SELECT count(*) n FROM message_attachment WHERE attachment_id=$1",
          [out.id],
        )
      ).rows[0].n,
    ).toBe("1");
    const page = await app.inject({
      url: `/api/v1/conversations/${cid}/messages`,
      headers: { cookie },
    });
    expect(page.body).toContain(out.id);
    expect(page.body).not.toContain("storage_key");
  } finally {
    await app.close();
  }
});
it("API mock executes begin→append→finalize through actual Lifecycle and Tool Runtime; source is redacted from persistent events", async () => {
  const wires: unknown[] = [];
  let id = "";
  const registry = new RuntimeRegistry().register(
    "openai-compatible",
    (snap) =>
      new OpenRouterRuntime({
        params: (
          snap as {
            params: Record<string, unknown>;
          }
        ).params,
        apiKey: "fictional",
        baseUrl: "https://fixture.example/v1",
        runtimeIdentity: "openai-compatible",
        fetchImpl: async (_url, init) => {
          const wire = JSON.parse(String(init?.body));
          wires.push(wire);
          const results = wire.messages.filter(
            (m: { role: string }) => m.role === "tool",
          );
          if (results[0]) id = JSON.parse(results[0].content).draft_id;
          const names = [
            "artifact_begin",
            "artifact_append",
            "artifact_finalize",
          ];
          const args = [
            { format: "txt", filename: "你好.txt" },
            {
              draft_id: id,
              sequence: 0,
              content: "FICTIONAL_ARTIFACT_SOURCE_中文",
            },
            { draft_id: id },
          ];
          const index = results.length,
            delta =
              index < 3
                ? {
                    tool_calls: [
                      {
                        index: 0,
                        id: "artifact-fixture-" + index,
                        type: "function",
                        function: {
                          name: names[index],
                          arguments: JSON.stringify(args[index]),
                        },
                      },
                    ],
                  }
                : { content: "虚构文件已做好" };
          return new Response(
            "data: " +
              JSON.stringify({
                choices: [
                  { delta, finish_reason: index < 3 ? "tool_calls" : "stop" },
                ],
              }) +
              "\n\ndata: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }),
  );
  const app = buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + "/avatars",
    }),
    db: t.db,
    logger: false,
    secretStore: new InMemorySecretStore(randomBytes(32).toString("base64")),
    runtimeRegistry: registry,
  });
  const cookie =
    "yanlan_session=" +
    (
      await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(
        uid,
        {},
      )
    ).token;
  async function api(method: "POST" | "PUT", path: string, payload: unknown) {
    const r = await app.inject({
      method,
      url: "/api/v1" + path,
      headers: { cookie },
      payload: payload as never,
    });
    expect(r.statusCode, r.body).toBeLessThan(300);
    return r.json();
  }
  try {
    const a = (
        await api("POST", "/agents", {
          name: "虚构 API 文件伙伴",
          slug: "artifact-api-fixture",
        })
      ).agent.id,
      p = (
        await api("POST", "/provider-connections", {
          provider: "openai-compatible",
          name: "fixture",
          base_url: "https://fixture.example/v1",
          api_key: "fictional",
        })
      ).provider_connection.id;
    await api("POST", `/provider-connections/${p}/models/manual`, {
      model: "fictional-model",
      supports_tools: true,
    });
    await api("PUT", `/agents/${a}/runtime`, {
      runtime_type: "openai-compatible",
      provider_connection_id: p,
      model: "fictional-model",
      params: { context_window_tokens: 65536, context_window_mode: "manual" },
      capabilities: { tools: true },
    });
    await api("POST", `/agents/${a}/configuration/complete`, {});
    await api("PUT", `/agents/${a}/artifacts`, { enabled: true, version: 0 });
    const c = (await api("POST", "/conversations", { agent_id: a }))
        .conversation.id,
      m = (
        await api("POST", `/conversations/${c}/messages`, {
          content: "制作一份虚构测试文件",
        })
      ).message.id,
      g = (
        await api("POST", `/conversations/${c}/generations`, {
          message_ids: [m],
        })
      ).generation.generation_id;
    await expect
      .poll(
        async () => (await new GenerationRepository(t.db).findById(g))?.status,
        { timeout: 10000 },
      )
      .toBe("completed");
    const calls = await new ToolCallRepository(t.db).listByGeneration(g);
    expect(calls.map((x) => x.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    expect(JSON.stringify(calls)).not.toContain("FICTIONAL_ARTIFACT_SOURCE");
    expect(
      JSON.stringify(
        (
          await t.pool.query(
            "SELECT payload FROM generation_event WHERE generation_id=$1",
            [g],
          )
        ).rows,
      ),
    ).not.toContain("FICTIONAL_ARTIFACT_SOURCE");
    expect(JSON.stringify(wires[0])).not.toContain("artifact_grant_version");
    expect(
      (await t.pool.query("SELECT count(*) n FROM message_attachment")).rows[0]
        .n,
    ).toBe("1");
  } finally {
    await app.close();
  }
});
it("Claude P private MCP path uses the identical handlers, grant version and source redaction, with no CLI filesystem tool", async () => {
  await enable();
  const h = await session(),
    registry = new ToolRegistry();
  service.register(registry);
  const bridgeRegistry = new BridgeGenerationRegistry();
  const declarations = await service.declarations(aid);
  bridgeRegistry.register({
    generationId: h.g.id,
    agentId: aid,
    tools: declarations,
    signal: new AbortController().signal,
    sink: async (type, event) => {
      if (type === "tool.started") {
        const p = event as {
          tool_call_id: string;
          tool_name: string;
          arguments: unknown;
        };
        await new ToolCallRepository(t.db).create({
          id: p.tool_call_id,
          generationId: h.g.id,
          callSeq: await new ToolCallRepository(t.db).nextCallSeq(h.g.id),
          toolName: p.tool_name,
          toolKind: "builtin",
          arguments: artifactAuditArguments(p.tool_name, p.arguments),
          status: "running",
        });
      }
    },
    executor: {
      execute: async (call, ctx) =>
        registry
          .resolve(call.toolName)!
          .handler(
            { toolName: call.toolName, arguments: call.arguments },
            { toolCallId: call.toolCallId, agentId: ctx?.agentId },
          ),
    },
  });
  const bridge = new PrivateToolRuntimeService({ registry: bridgeRegistry });
  expect(JSON.stringify(bridge.list(h.g.id, aid))).not.toContain(
    "artifact_grant_version",
  );
  const request = (
    externalToolCallId: string,
    toolName: string,
    args: unknown,
  ) =>
    bridge.call({
      generationId: h.g.id,
      agentId: aid,
      externalToolCallId,
      toolName,
      arguments: args,
    });
  const result = await request("fixture-begin", "artifact_begin", {
    format: "txt",
    filename: "来自MCP.txt",
  });
  expect(result.status).toBe("completed");
  const id = (
    result.result as {
      draft_id: string;
    }
  ).draft_id;
  expect(
    (
      await request("fixture-append", "artifact_append", {
        draft_id: id,
        sequence: 0,
        content: "虚构 MCP 内容",
      })
    ).status,
  ).toBe("completed");
  const output = await request("fixture-finalize", "artifact_finalize", {
    draft_id: id,
  });
  expect(output.status).toBe("completed");
  expect(
    await request("fixture-finalize", "artifact_finalize", { draft_id: id }),
  ).toEqual(output);
  expect(
    (
      await t.pool.query(
        "SELECT count(*) n FROM generation_attachment_link WHERE generation_id=$1",
        [h.g.id],
      )
    ).rows[0].n,
  ).toBe("1");
  await service.save(uid, aid, { enabled: false, version: 1 });
  expect(
    (
      await request("fixture-revoked", "artifact_begin", {
        format: "txt",
        filename: "已撤销.txt",
      })
    ).status,
  ).toBe("failed");
});
it("real sandbox PDF: Chinese/SVG and multiple designed pages; unavailable is a failure, never a skipped green", async () => {
  const socket = process.env.ARTIFACT_TEST_PDF_SOCKET;
  if (!socket)
    throw Error(
      "ARTIFACT_TEST_PDF_SOCKET is required for actual PDF acceptance",
    );
  const renderer = new UnixPdfRenderer(socket);
  expect(await renderer.available()).toBe(true);
  service = new ArtifactService(t.db, storage, renderer, 30e6);
  await enable();
  const h = await session(),
    id = await draft(h, "虚构纸笺.pdf", "pdf");
  await h.call("artifact_append", {
    draft_id: id,
    sequence: 0,
    content:
      '<!doctype html><html><head><meta charset="UTF-8"><style>@page{size:A5;margin:18mm}body{background:#faf5e8;color:#4b403b}h1{color:#8b666d}.next{break-before:page}</style></head><body><h1>檐岚 · 猫猫的纸笺</h1><p>这是一份虚构验收文件。</p><svg xmlns="http://www.w3.org/2000/svg" width="120" height="50"><circle cx="25" cy="25" r="20" fill="#dcb0ac"/><path d="M65 20 L80 40 L110 10" fill="none" stroke="#6b8577" stroke-width="3"/></svg><section class="next"><h2>第二页 · 留给未来</h2><p>中文、独立排版与真实分页。</p></section></body></html>',
  });
  const output = await h.call("artifact_finalize", { draft_id: id });
  expect(Number(output.size_bytes)).toBeGreaterThan(2000);
  const a = (
    await t.pool.query("SELECT storage_key FROM attachment_asset WHERE id=$1", [
      output.id,
    ])
  ).rows[0];
  const bytes = await readFile(storage.resolvePath(a.storage_key));
  expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir("reports/artifact-creation-v1-20261111/samples", {
    recursive: true,
  });
  await writeFile(
    "reports/artifact-creation-v1-20261111/samples/designed-chinese.pdf",
    bytes,
  );
  const single = await draft(h, "单页中文纸笺.pdf", "pdf");
  await h.call("artifact_append", {
    draft_id: single,
    sequence: 0,
    content:
      '<html><head><style>@page{size:A5;margin:20mm}body{color:#4b403b;background:#faf5e8}h1{font-size:28pt}</style></head><body><h1>猫猫 · 一封小纸笺</h1><p>这是一份虚构的单页验收文件。</p><svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><path d="M10 20 Q50 0 90 20" fill="none" stroke="#a47b82" stroke-width="2"/></svg></body></html>',
  });
  const one = await h.call("artifact_finalize", { draft_id: single });
  const saved = (
    await t.pool.query("SELECT storage_key FROM attachment_asset WHERE id=$1", [
      one.id,
    ])
  ).rows[0];
  await writeFile(
    "reports/artifact-creation-v1-20261111/samples/single-page-chinese.pdf",
    await readFile(storage.resolvePath(saved.storage_key)),
  );
});
it("real mobile shared UI: default-off group, CAS save/re-entry, file cards, failed-response recovery, authenticated download and narrow layout", async () => {
  await enable();
  const h = await session(),
    id = await draft(h, "给猫猫的很长很长文件名_".repeat(4) + ".txt");
  await h.call("artifact_append", {
    draft_id: id,
    sequence: 0,
    content: "虚构手机下载内容",
  });
  const out = await h.call("artifact_finalize", { draft_id: id });
  await t.pool.query("UPDATE generation SET status='failed' WHERE id=$1", [
    h.g.id,
  ]);
  await service.save(uid, aid, { enabled: false, version: 1 });
  const app = buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + "/avatars",
    }),
    db: t.db,
    logger: false,
    secretStore: new InMemorySecretStore(randomBytes(32).toString("base64")),
  });
  const cookie = (
    await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(
      uid,
      {},
    )
  ).token;
  async function api(method: "POST" | "PUT", path: string, payload: unknown) {
    const r = await app.inject({
      method,
      url: "/api/v1" + path,
      headers: { cookie: "yanlan_session=" + cookie },
      payload: payload as never,
    });
    expect(r.statusCode, r.body).toBeLessThan(300);
    return r.json();
  }
  const provider = (
    await api("POST", "/provider-connections", {
      provider: "openai-compatible",
      name: "虚构提供商",
      base_url: "https://fixture.example/v1",
      api_key: "fictional",
    })
  ).provider_connection.id;
  await api("POST", `/provider-connections/${provider}/models/manual`, {
    model: "fictional-artifact-model",
    supports_tools: true,
  });
  await api("PUT", `/agents/${aid}/runtime`, {
    runtime_type: "openai-compatible",
    provider_connection_id: provider,
    model: "fictional-artifact-model",
    params: { context_window_tokens: 65536, context_window_mode: "manual" },
    capabilities: { tools: true },
  });
  const { chromium } = await import("@playwright/test");
  const { makeConnectedServer } = await import("../ui/diary/serve.mjs");
  await app.listen({ port: 0, host: "127.0.0.1" });
  const server = makeConnectedServer({
    backendPort: (
      app.server.address() as {
        port: number;
      }
    ).port,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base =
    "http://127.0.0.1:" +
    (
      server.address() as {
        port: number;
      }
    ).port;
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const p = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    p.setDefaultTimeout(12000);
    const errors: string[] = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.context().addCookies([
      {
        name: "yanlan_session",
        value: cookie,
        url: base,
        httpOnly: true,
        sameSite: "Strict",
      },
    ]);
    await p.goto(base);
    await p.locator("#yl-splash").waitFor({ state: "detached" });
    async function nav(key: string) {
      if (!(await p.locator(".home-carousel").count()))
        await p.locator('#app [data-action="home"]').first().tap();
      await p.locator(".home-carousel").waitFor();
      await p.locator(".home-carousel").evaluate((el, key) => {
        const button = el.querySelector(`[data-shortcut=${key}]`);
        el.scrollTo({
          left: ([...el.children].indexOf(button!) * el.clientWidth) / 3,
          behavior: "instant",
        });
      }, key);
      await p.waitForFunction(
        (key) =>
          document
            .querySelector(`[data-shortcut=${key}]`)
            ?.getAttribute("aria-current") === "true",
        key,
      );
      await p.waitForTimeout(250);
      await p.locator(`[data-shortcut=${key}]`).tap();
    }
    await nav("partners");
    await p.locator(`[data-action="partner"][data-id="${aid}"]`).first().tap();
    await p.locator('[data-action="local-tools"]').tap();
    const toggle = p.locator("[data-artifact-grant] input");
    await toggle.waitFor();
    expect(await toggle.isChecked()).toBe(false);
    await toggle.tap();
    await expect
      .poll(async () => (await service.grant(aid)).enabled)
      .toBe(true);
    expect(await service.grant(bid)).toMatchObject({ enabled: false });
    await p.screenshot({
      path: "reports/artifact-creation-v1-20261111/tools-390.png",
      fullPage: true,
    });
    await p.locator("#floatingSpark").evaluate((el) => {
      el.style.left = "auto";
      el.style.top = "auto";
      el.style.right = "8px";
      el.style.bottom = "12px";
    });
    await p.locator('.topbar [data-action="back"]').tap();
    await p.locator('[data-action="local-tools"]').tap();
    await expect
      .poll(() => p.locator("[data-artifact-grant] input").isChecked())
      .toBe(true);
    await nav("chat");
    await p
      .locator(`[data-action="open-chat"][data-id="${cid}"]`)
      .first()
      .tap();
    const file = p.locator(`a[href="${out.content_url}"]`).first();
    await file.waitFor();
    expect(await file.getAttribute("download")).toBeTruthy();
    for (const width of [360, 390, 430, 1024]) {
      await p.setViewportSize({ width, height: 844 });
      expect(
        await p.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await p.screenshot({
        path: `reports/artifact-creation-v1-20261111/chat-${width}.png`,
        fullPage: true,
      });
    }
    const assistant = await new MessageRepository(t.db).create({
      conversationId: cid,
      conversationSeq: 2,
      authorKind: "ai",
      agentId: aid,
      role: "assistant",
      content: "这是虚构文件卡片验收。",
    });
    await new GenerationMessageLinkRepository(t.db).create({
      generationId: h.g.id,
      messageId: assistant.id,
      direction: "output",
      seqInGeneration: 1,
      roleSnapshot: "assistant",
      contentSnapshot: assistant.content,
    });
    await linkFinalArtifacts(t.db, h.g.id);
    await p.reload();
    await p.locator("#yl-splash").waitFor({ state: "detached" });
    await p
      .locator("[data-message-attachments] .file-attachment small")
      .first()
      .waitFor();
    expect(
      await p
        .locator("[data-message-attachments] .file-attachment small")
        .first()
        .evaluate(
          (el) =>
            el.getBoundingClientRect().bottom <=
            el.parentElement.getBoundingClientRect().bottom,
        ),
    ).toBe(true);
    await p.setViewportSize({ width: 390, height: 844 });
    expect(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await p.screenshot({
      path: "reports/artifact-creation-v1-20261111/chat-linked-390.png",
      fullPage: true,
    });
    await p.locator(`a[href="${out.content_url}"]`).first().waitFor();
    const download = await Promise.all([
      p.waitForEvent("download"),
      p.locator(`a[href="${out.content_url}"]`).first().click(),
    ]);
    expect(download[0].suggestedFilename()).toContain(".txt");
    await p.route("**/api/v1/agents/" + aid + "/artifacts", (route) =>
      route.abort(),
    );
    await nav("partners");
    await p.locator(`[data-action="partner"][data-id="${aid}"]`).first().tap();
    await p.locator('[data-action="local-tools"]').tap();
    await p.locator("[data-artifact-grant]").waitFor();
    await expect
      .poll(() => p.locator("[data-artifact-grant] + small").textContent())
      .toContain("无法核对");
    expect(await p.locator("[data-artifact-grant] input").isChecked()).toBe(
      false,
    );
    expect(await p.locator("[data-artifact-grant] input").isDisabled()).toBe(
      true,
    );
    expect((await service.grant(aid)).enabled).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
  }
});
it("abort wins while PDF rendering, and failed physical cleanup is retried after restart", async () => {
  let finish!: (b: Buffer) => void, started!: () => void;
  const entered = new Promise<void>((r) => {
    started = r;
  });
  service = new ArtifactService(
    t.db,
    storage,
    {
      available: async () => true,
      render: async () => {
        started();
        return new Promise<Buffer>((r) => {
          finish = r;
        });
      },
    },
    30e6,
  );
  await enable();
  const h = await session(),
    id = await draft(h, "取消的虚构文件.pdf", "pdf");
  await h.call("artifact_append", {
    draft_id: id,
    sequence: 0,
    content: "<p>fictional</p>",
  });
  const pending = h.call("artifact_finalize", { draft_id: id });
  await entered;
  expect(await h.call("artifact_abort", { draft_id: id })).toMatchObject({
    status: "aborted",
  });
  finish(Buffer.from("%PDF- mock only"));
  await expect(pending).rejects.toMatchObject({ code: "invalid_state" });
  expect(
    (
      await t.pool.query("SELECT status FROM artifact_draft_v1 WHERE id=$1", [
        id,
      ])
    ).rows[0].status,
  ).toBe("aborted");
  expect(
    (
      await t.pool.query(
        "SELECT count(*) n FROM attachment_asset WHERE status='ready'",
      )
    ).rows[0].n,
  ).toBe("0");
  const id2 = await draft(h, "清理重试.txt");
  await h.call("artifact_append", {
    draft_id: id2,
    sequence: 0,
    content: "fictional",
  });
  const remove = vi
    .spyOn(storage, "deleteFile")
    .mockRejectedValueOnce(Error("fixture cleanup failure"));
  await expect(h.call("artifact_abort", { draft_id: id2 })).rejects.toThrow();
  remove.mockRestore();
  expect(
    (
      await t.pool.query(
        "SELECT cleaned_at FROM artifact_draft_v1 WHERE id=$1",
        [id2],
      )
    ).rows[0].cleaned_at,
  ).toBeNull();
  await new ArtifactService(t.db, storage, unavailable, 30e6).cleanup();
  expect(
    (
      await t.pool.query(
        "SELECT cleaned_at FROM artifact_draft_v1 WHERE id=$1",
        [id2],
      )
    ).rows[0].cleaned_at,
  ).not.toBeNull();
});
it("recovery pages all unlinked files, never another conversation, and validates cursors without dropping earlier products", async () => {
  await enable();
  const h = await session(),
    id = await draft(h),
    doc = "虚构分页测试";
  await h.call("artifact_append", { draft_id: id, sequence: 0, content: doc });
  const first = await h.call("artifact_finalize", { draft_id: id });
  const original = (
    await t.pool.query("SELECT * FROM artifact_draft_v1 WHERE id=$1", [id])
  ).rows[0];
  // Each fictional completed Generation has <=4 files, matching real application quotas.
  for (let g = 0; g < 26; g++) {
    const gen = await new GenerationRepository(t.db).create({
      agentId: aid,
      conversationId: cid,
      status: "completed",
      systemPromptSnapshot: "fictional",
      runtimeSnapshot: {},
    });
    for (let n = 0; n < 4 && g * 4 + n < 101; n++) {
      const assetId = ulid(),
        draftId = ulid(),
        key = AttachmentStorage.generateStorageKey();
      await t.pool.query(
        "INSERT INTO attachment_asset(id,owner_user_id,storage_key,original_name,mime_type,kind,size_bytes,sha256,status,metadata,created_at) SELECT $1,owner_user_id,$2,$3,mime_type,kind,size_bytes,sha256,status,metadata,now() FROM attachment_asset WHERE id=$4",
        [assetId, key, "虚构分页-" + g + "-" + n + ".txt", first.id],
      );
      await t.pool.query(
        "INSERT INTO artifact_draft_v1(id,generation_id,agent_id,owner_user_id,grant_version,format,filename,status,storage_key,asset_id) VALUES($1,$2,$3,$4,1,'txt',$5,'ready',$6,$7)",
        [
          draftId,
          gen.id,
          aid,
          uid,
          "虚构分页-" + g + "-" + n + ".txt",
          key,
          assetId,
        ],
      );
    }
  }
  const app = buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + "/avatars",
    }),
    db: t.db,
    logger: false,
    secretStore: new InMemorySecretStore(randomBytes(32).toString("base64")),
  });
  try {
    const cookie =
        "yanlan_session=" +
        (
          await new DeviceSessionService(
            new DeviceSessionRepository(t.db),
          ).issue(uid, {})
        ).token,
      path = "/api/v1/conversations/" + cid + "/artifacts";
    const page = (await app.inject({ url: path, headers: { cookie } })).json();
    expect(page.artifacts).toHaveLength(100);
    expect(page.next_cursor).toBeTruthy();
    const older = (
      await app.inject({
        url: path + "?before=" + page.next_cursor,
        headers: { cookie },
      })
    ).json();
    expect(older.artifacts).toHaveLength(2);
    expect(older.next_cursor).toBeNull();
    expect(
      older.artifacts.some(
        (x: { attachment: { id: string } }) => x.attachment.id === first.id,
      ),
    ).toBe(true);
    expect(
      (await app.inject({ url: path + "?before=invalid", headers: { cookie } }))
        .statusCode,
    ).toBe(400);
    const other = (
      await new ConversationRepository(t.db).create({ agentId: aid })
    ).id;
    expect(
      (
        await app.inject({
          url: "/api/v1/conversations/" + other + "/artifacts",
          headers: { cookie },
        })
      ).json().artifacts,
    ).toEqual([]);
    expect(original.status).toBe("ready");
  } finally {
    await app.close();
  }
});
it("conversation deletion during render and process death cannot strand quota or publish an orphan product", async () => {
  let finish!: (b: Buffer) => void, started!: () => void;
  const entered = new Promise<void>((r) => {
    started = r;
  });
  service = new ArtifactService(
    t.db,
    storage,
    {
      available: async () => true,
      render: async () => {
        started();
        return new Promise<Buffer>((r) => {
          finish = r;
        });
      },
    },
    30e6,
  );
  await enable();
  const h = await session(),
    id = await draft(h, "删除边界.pdf", "pdf");
  await h.call("artifact_append", {
    draft_id: id,
    sequence: 0,
    content: "<p>fictional</p>",
  });
  const pending = h.call("artifact_finalize", { draft_id: id });
  await entered;
  await t.pool.query("DELETE FROM conversation WHERE id=$1", [cid]);
  finish(Buffer.from("%PDF- mock"));
  await expect(pending).rejects.toMatchObject({ code: "invalid_state" });
  expect(
    (
      await t.pool.query(
        "SELECT count(*) n FROM attachment_asset WHERE status IN ('ready','processing')",
      )
    ).rows[0].n,
  ).toBe("0");
  const asset = (await t.pool.query("SELECT id FROM attachment_asset LIMIT 1"))
    .rows[0];
  await t.pool.query(
    "UPDATE attachment_asset SET status='processing',created_at=now()-interval '1 minute' WHERE id=$1",
    [asset.id],
  );
  await new ArtifactService(t.db, storage, unavailable, 30e6).cleanup();
  expect(
    (
      await t.pool.query("SELECT status FROM attachment_asset WHERE id=$1", [
        asset.id,
      ])
    ).rows[0].status,
  ).toBe("failed");
});
