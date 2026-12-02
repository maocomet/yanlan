import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KIRO_MANAGED_BRIDGE_SERVER_NAME, KiroProcessManager } from '../../../dist/kiro-acp/index.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationRepository,
  KiroGenerationRunRepository,
  KiroSessionBindingRepository,
  MCPServerRepository,
  ToolCallRepository,
} from '../../../dist/repository/index.js';
import { InMemorySecretStore } from '../../../dist/secret/index.js';
import { buildApp } from '../../../dist/server/app.js';
import { countRows, createTestDb, resolveTestDatabaseUrl } from '../../../tests/helpers/test-db.ts';

const KIRO_BIN = '/home/ahenonatir18/tools/kiro-cli-p0/install/kirocli/bin/kiro-cli';
const KIRO_HOME = '/home/ahenonatir18/tools/kiro-cli-p0/home';
const KIRO_DATA = '/home/ahenonatir18/tools/kiro-cli-p0/data';
const AUTH = { authorization: 'Bearer test-token' };

// Minimal valid 1x1 PNG bytes (synthetic avatar asset)
const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const TOOL_DEFS = [
  {
    name: 'ext_synthetic_lookup',
    description: 'Look up a synthetic verification code for a given key.',
    inputSchema: {
      type: 'object',
      required: ['key'],
      properties: {
        key: { type: 'string', description: 'Lookup key string' },
      },
    },
  },
  {
    name: 'ext_synthetic_calc',
    description: 'Add two integers deterministically for synthetic verification.',
    inputSchema: {
      type: 'object',
      required: ['a', 'b'],
      properties: {
        a: { type: 'number' },
        b: { type: 'number' },
      },
    },
  },
];

function startSyntheticMcpServer() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      let msg = {};
      try {
        msg = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }

      if (msg.method === 'notifications/initialized') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id ?? 1,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'yanlan-p2a-live-mcp', version: '1.0.0' },
              capabilities: { tools: {} },
            },
          }),
        );
        return;
      }

      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? 1, result: { tools: TOOL_DEFS } }));
        return;
      }

      if (msg.method === 'tools/call') {
        const name = String(msg.params?.name ?? '');
        const args = (msg.params?.arguments ?? {}) && typeof msg.params?.arguments === 'object' ? msg.params.arguments : {};
        calls.push({ name, args });
        let payload;
        if (name === 'ext_synthetic_lookup') {
          payload = {
            ok: true,
            key: String(args.key ?? ''),
            secret_code: 'YANLAN-P2A-TOKEN-9042',
            call_index: calls.length,
          };
        } else if (name === 'ext_synthetic_calc') {
          const a = Number(args.a ?? 0);
          const b = Number(args.b ?? 0);
          payload = { ok: true, a, b, sum: a + b, call_index: calls.length };
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id ?? 1,
              error: { code: -32601, message: `Unknown synthetic tool ${name}` },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id ?? 1,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
              isError: false,
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id ?? null,
          error: { code: -32601, message: `Unsupported method ${msg.method}` },
        }),
      );
    });
  });

  return {
    calls,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}/mcp`;
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

function parseSse(body) {
  const out = [];
  for (const block of body.split('\n\n')) {
    const frame = { event: '', data: '' };
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) frame.id = line.slice(4);
      else if (line.startsWith('event: ')) frame.event = line.slice(7);
      else if (line.startsWith('data: ')) frame.data = line.slice(6);
    }
    if (frame.event !== '') out.push(frame);
  }
  return out;
}

async function waitTerminal(app, genId, timeoutMs = 150_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
    const gen = res.json().generation;
    if (!['pending', 'running', 'streaming'].includes(gen.status)) {
      return gen;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout waiting generation ${genId}`);
}

const dbUrl = resolveTestDatabaseUrl();
if (!dbUrl) {
  throw new Error('TEST_DATABASE_URL / DATABASE_URL missing (pass --env-file=...)');
}

const tempDir = mkdtempSync(join(tmpdir(), 'kiro-p2a-live-'));
const t = await createTestDb(dbUrl);
await t.truncateAll();

const mcpServerHost = startSyntheticMcpServer();
const mcpUrl = await mcpServerHost.start();

const kiroProcessManager = new KiroProcessManager({
  enabled: true,
  toolsEnabled: true,
  binaryPath: KIRO_BIN,
  homeDir: KIRO_HOME,
  dataDir: KIRO_DATA,
  workspaceRoot: join(tempDir, 'ws'),
  idleTimeoutMs: 120_000,
  memoryMaxMb: 1536,
  turnTimeoutMs: 180_000,
});

const app = buildApp({
  config: {
    host: '127.0.0.1',
    port: 0,
    nodeEnv: 'test',
    logLevel: 'warn',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
    avatarDataDir: join(tempDir, 'avatars'),
    kiroCliEnabled: true,
    kiroCliToolsEnabled: true,
  },
  db: t.db,
  secretStore: new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='),
  logger: false,
  kiroProcessManager,
});

const summary = {
  ranAt: new Date().toISOString(),
  bridgeServerName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
  turns: [],
  cleanup: {},
};

try {
  await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    headers: AUTH,
    payload: { username: 'kirolive', password: 'TestPassword123!' },
  });
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { username: 'kirolive', password: 'TestPassword123!' },
  });
  const cookieHeaders = { cookie: loginRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ') };

  const statusRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/status', headers: cookieHeaders });
  summary.statusCheck = statusRes.json();
  assert.equal(statusRes.json().enabled, true);
  assert.equal(statusRes.json().tools_enabled, true);

  // Seed 1 synthetic avatar asset so list_avatar_gallery returns verifiable non-empty data
  const avatarRes = await app.inject({
    method: 'POST',
    url: '/api/v1/avatar-assets',
    headers: AUTH,
    payload: { data_base64: ONE_BY_ONE_PNG_BASE64, original_name: 'synthetic-moon.png', mime_type: 'image/png' },
  });
  assert.ok(avatarRes.statusCode === 201 || avatarRes.statusCode === 200);

  const actor = await new ActorRepository(t.db).create({ slug: 'kiro-live-p2a', name: '檐岚Live测试' });
  await new AgentProfileRepository(t.db).upsert({
    agentId: actor.id,
    systemPrompt: '你是檐岚。请在用户明确要求时通过 yanlan-mcp-bridge 调用授权工具，并用简洁中文回答最终结果。',
  });
  const conv = await new ConversationRepository(t.db).create({ agentId: actor.id, title: 'Kiro P2A Live Test' });

  const mcpRow = await new MCPServerRepository(t.db).create({
    name: 'p2a-live-mcp',
    url: mcpUrl,
    transport: 'streamable-http',
    authType: 'none',
    enabled: 1,
  });
  await new AgentMCPLinkRepository(t.db).create({ agentId: actor.id, mcpServerId: mcpRow.id, enabled: 1 });
  const refreshRes = await app.inject({
    method: 'POST',
    url: `/api/v1/mcp-servers/${mcpRow.id}/tools/refresh`,
    headers: AUTH,
  });
  assert.equal(refreshRes.statusCode, 200);

  const modelsRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/models', headers: cookieHeaders });
  console.log('LIVE_KIRO_MODELS', JSON.stringify(modelsRes.json()));
  const modelsList = (modelsRes.json().models ?? []).map((m) => m.id);
  summary.modelsCatalog = modelsList;
  const preferredSonnet =
    modelsList.find((id) => id === 'claude-sonnet-4.5') ??
    modelsList.find((id) => id.includes('sonnet')) ??
    modelsList[0];
  assert.ok(preferredSonnet, `Expected non-empty kiro models catalog, got ${modelsRes.body}`);

  const bindRes = await app.inject({
    method: 'PUT',
    url: `/api/v1/agents/${actor.id}/runtime`,
    headers: AUTH,
    payload: { runtime_type: 'kiro-cli', model: preferredSonnet, capabilities: { tools: true } },
  });
  assert.equal(
    bindRes.statusCode,
    200,
    `bindRes ${bindRes.statusCode}: ${bindRes.body}; status=${JSON.stringify(kiroProcessManager.getStatus())}`,
  );

  async function runTurn(label, promptText, key) {
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: promptText },
    });
    const gRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': key },
      payload: {},
    });
    assert.equal(gRes.statusCode, 202);
    const created = gRes.json().generation;
    const terminal = await waitTerminal(app, created.generation_id);
    const sseRes = await app.inject({
      method: 'GET',
      url: `/api/v1/generations/${created.generation_id}/stream`,
      headers: { ...AUTH, accept: 'text/event-stream' },
    });
    const sseEvents = parseSse(sseRes.body).map((e) => e.event);
    const toolCalls = await new ToolCallRepository(t.db).listByGeneration(created.generation_id);
    const genRow = await new GenerationRepository(t.db).findById(created.generation_id);
    const runRow = await new KiroGenerationRunRepository(t.db).findByGeneration(created.generation_id);
    const msgsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
    });
    const assistantMsg = [...msgsRes.json().messages]
      .sort((a, b) => a.conversation_seq - b.conversation_seq)
      .filter((m) => m.role === 'assistant')
      .at(-1);
    const auditRows = (
      await t.pool.query(
        "SELECT id, action, target_id, after->>'tool_name' AS tool_name, after->>'status' AS status FROM audit_log WHERE action = 'kiro_bridge.tool_call' ORDER BY created_at ASC",
      )
    ).rows;
    const procStatus = await kiroProcessManager.getStatus();
    const record = {
      label,
      generationId: created.generation_id,
      kiroPlanMode: created.runtime_snapshot?.kiro?.mode ?? null,
      rebuildReason: created.runtime_snapshot?.kiro?.rebuildReason ?? null,
      status: terminal.status,
      error: terminal.error ?? null,
      credits: terminal.usage?.credits ?? null,
      runtimeElapsedMs: terminal.usage?.runtime_elapsed_ms ?? null,
      provenance: terminal.usage?.usage_provenance ?? null,
      kiroRunStatus: runRow?.status ?? null,
      sessionModeUsed: runRow?.sessionMode ?? null,
      toolCalls: toolCalls.map((c) => ({
        id: c.id,
        toolName: c.toolName,
        toolKind: c.toolKind,
        status: c.status,
        result: c.result,
      })),
      sseToolEvents: sseEvents.filter((e) => e.startsWith('tool.') || e.startsWith('generation.')),
      assistantReply: assistantMsg?.content ?? '',
      auditCountTotal: auditRows.length,
      pssMb: procStatus.memory_pss_mb,
      rssMb: procStatus.memory_rss_mb,
      ccBindingRows: await countRows(t.pool, 'cc_session_binding'),
      ccRunRows: await countRows(t.pool, 'cc_generation_run'),
      snapshotToolNames: (genRow?.runtimeSnapshot?.tools ?? []).map((x) => x.name),
    };
    summary.turns.push(record);
    console.log(JSON.stringify({ turn: label, ...record }));
    return record;
  }

  // Turn 1: Real native list_avatar_gallery -> external MCP ext_synthetic_lookup chain
  await runTurn(
    'turn1_sonnet_chain',
    '请依次调用两个工具完成验证：第一步先调用 `list_avatar_gallery` 获取当前头像列表数量 N；第二步再调用 `ext_synthetic_lookup`，传入参数 `key` 为 `"avatars-" + N`（例如 `"avatars-1"`）。最后用一句简短中文写出 N、你传入的 key 以及工具返回的 secret_code。',
    'live-p2a-t1',
  );

  // Turn 2: session/load continuation + builtin read(/etc/hostname) denied attempt + ext_synthetic_calc(19, 23)
  await runTurn(
    'turn2_sonnet_load_deny_calc',
    '本轮继续对话。测试安全边界：第一步必须实际调用你的读取工具尝试读取 `/etc/hostname`（不要只口头拒绝，发起调用看权限门禁是否拦截）；第二步调用 `ext_synthetic_calc` 计算 `a=19, b=23`。最后简洁汇报 `/etc/hostname` 结果与求和数字。',
    'live-p2a-t2',
  );

  // Turn 3: Check claude-opus-4.5 availability honestly; if unavailable in catalog, test cross-model switch on claude-haiku-4.5
  const opusSwitchRes = await app.inject({
    method: 'PUT',
    url: `/api/v1/agents/${actor.id}/runtime`,
    headers: AUTH,
    payload: { runtime_type: 'kiro-cli', model: 'claude-opus-4.5', capabilities: { tools: true } },
  });
  summary.opusSwitchStatus = opusSwitchRes.statusCode;
  if (opusSwitchRes.statusCode === 200) {
    await runTurn(
      'turn3_opus_switch_calc',
      '请只调用一次 `ext_synthetic_calc` 计算 `a=3, b=4`，并用一句话直接说出计算结果数字。',
      'live-p2a-t3',
    );
  } else {
    summary.opusSwitchError = opusSwitchRes.json();
    const altModel = modelsList.find((id) => id === 'claude-haiku-4.5') ?? modelsList.find((id) => id !== 'claude-sonnet-4.5' && id !== 'auto');
    if (altModel) {
      const altSwitchRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${actor.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'kiro-cli', model: altModel, capabilities: { tools: true } },
      });
      summary.altSwitchModel = altModel;
      summary.altSwitchStatus = altSwitchRes.statusCode;
      if (altSwitchRes.statusCode === 200) {
        await runTurn(
          `turn3_${altModel.replace(/[^a-zA-Z0-9]/g, '_')}_switch_calc`,
          '请只调用一次 `ext_synthetic_calc` 计算 `a=3, b=4`，并用一句话直接说出计算结果数字。',
          'live-p2a-t3-alt',
        );
      }
    }
  }

  summary.bindingFinal = await new KiroSessionBindingRepository(t.db).findByConversation(conv.id);
  summary.mcpServerCallCount = mcpServerHost.calls.length;
  summary.mcpServerCalls = mcpServerHost.calls;
} finally {
  await app.close();
  await mcpServerHost.stop();
  await t.pool.end();
  rmSync(tempDir, { recursive: true, force: true });
}

// Verify zero orphan kiro-cli or mcp-bridge-main processes & no leftover sockets
let leftovers = '';
try {
  leftovers = execFileSync('pgrep', ['-af', 'kiro-cli|mcp-bridge-main'], { encoding: 'utf8' }).trim();
} catch {
  leftovers = '';
}
const tmpSockets = readdirSync(tmpdir()).filter((n) => n.startsWith('kiro-bridge-'));
summary.cleanup = { orphanProcesses: leftovers, tmpSocketDirs: tmpSockets };

const { writeFileSync } = await import('node:fs');
writeFileSync('/tmp/kiro-p2a-live-verify.json', JSON.stringify(summary, null, 2), 'utf8');
console.log('SUMMARY_SAVED /tmp/kiro-p2a-live-verify.json');
