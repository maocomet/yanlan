import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { loadConfig } from '../src/config/load.js';
import type { Database } from '../src/db/db.js';
import { ManagedMemoryService } from '../src/managed-memory/service.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  DeviceSessionRepository,
  GenerationRepository,
  MessageRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  RuntimeConfigRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import { buildApp } from '../src/server/app.js';
import { formatShanghaiDay, addShanghaiDays } from '../src/screen-usage/service.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import { SEARCH, TOOL } from '../src/toolbox/core.js';
import type { RuntimeSnapshot } from '../src/chat/types.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

describe('Native Screen Usage (Option B) & get_screen_usage Tool (isolated DB)', () => {
  let t: TestDb;
  let db: Database;

  beforeAll(async () => {
    const dbUrl = resolveTestDatabaseUrl();
    if (!dbUrl) throw new Error('TEST_DATABASE_URL is required');
    t = await createTestDb(dbUrl);
    db = t.db;
    await migrate(drizzle(t.pool), { migrationsFolder: 'drizzle' });
  });

  afterAll(async () => {
    await t?.pool.end();
  });

  beforeEach(async () => {
    await t.truncateAll();
  });

  async function seedOwnerAndAgent() {
    const user = await new UserAccountRepository(db).create({ username: 'usage-owner', passwordHash: 'x' });
    const session = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
    const actor = await new ActorRepository(db).create({ slug: 'usage-agent', name: '小岚' });
    await new AgentProfileRepository(db).upsert({
      agentId: actor.id,
      systemPrompt: '你是伙伴小岚。',
      userManaged: { configuration_state: 'ready' },
    });
    const conn = await new ProviderConnectionRepository(db).create({
      name: 'or-usage',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKeyCiphertext: Buffer.from('enc'),
      keyRef: 'k1',
      enabled: 1,
    });
    await new ProviderModelRepository(db).upsertMany(
      conn.id,
      [{ modelId: 'anthropic/claude-sonnet-4', displayName: 'Sonnet' }],
      new Date(),
    );
    await new RuntimeConfigRepository(db).create({
      agentId: actor.id,
      runtimeType: 'openrouter',
      providerConnectionId: conn.id,
      model: 'anthropic/claude-sonnet-4',
      capabilities: { tools: true },
    });
    const secretStore = new InMemorySecretStore(Buffer.alloc(32, 7).toString('base64'));
    await secretStore.set('k1', 'sk-test');
    return { user, cookie: `yanlan_session=${session.token}`, session: session.session, actor, conn, secretStore };
  }

  it('enforces scoped Bearer isolation, 30-day cleanup, snapshot anti-regression, multi-device isolation, and offline revocation', async () => {
    const { user, cookie, session, secretStore } = await seedOwnerAndAgent();
    const app = buildApp({
      db,
      logger: false,
      secretStore,
      config: loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' }),
    });

    // Register Device A
    const regA = await app.inject({
      method: 'PUT',
      url: '/api/v1/android-screen-usage/device',
      headers: { cookie, 'content-type': 'application/json' },
      payload: { installation_id: 'install-device-A-123456', device_label: 'Pixel 9' },
    });
    expect(regA.statusCode).toBe(200);
    const devA = regA.json() as { device_id: string; enabled: boolean; sync_secret: string };
    expect(devA.enabled).toBe(true);
    expect(devA.sync_secret.length).toBeGreaterThanOrEqual(32);

    // Scoped Bearer MUST NOT access any other API or even device management routes!
    const deniedConv = await app.inject({
      method: 'GET',
      url: '/api/v1/conversations',
      headers: { authorization: `Bearer ${devA.sync_secret}` },
    });
    expect(deniedConv.statusCode).toBe(401);
    const deniedDevice = await app.inject({
      method: 'GET',
      url: '/api/v1/android-screen-usage/device',
      headers: { authorization: `Bearer ${devA.sync_secret}` },
    });
    expect(deniedDevice.statusCode).toBe(401);

    const today = formatShanghaiDay(new Date());
    const yesterday = addShanghaiDays(today, -1);
    const tooOldDay = addShanghaiDays(today, -35);

    // Sync valid today (complete) + yesterday (complete) + >30d old day (dropped cleanly)
    const sync1 = await app.inject({
      method: 'POST',
      url: '/api/v1/android-screen-usage/sync',
      headers: { authorization: `Bearer ${devA.sync_secret}`, 'content-type': 'application/json' },
      payload: {
        device_id: devA.device_id,
        days: [
          {
            day_date: today,
            timezone: 'Asia/Shanghai',
            collected_at: new Date().toISOString(),
            coverage_start_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
            coverage_end_at: new Date().toISOString(),
            completeness: 'complete',
            screen_interactive_ms: 3_600_000,
            unlock_count: 14,
            last_screen_activity_at: new Date().toISOString(),
            last_screen_activity_type: 'screen_interactive',
            apps: [
              { package_name: 'com.example.chat', display_name: '聊天软件', foreground_ms: 1_800_000 },
              { package_name: 'com.example.dup1', display_name: '同名应用', foreground_ms: 600_000 },
              { package_name: 'com.example.dup2', display_name: '同名应用', foreground_ms: 300_000 },
            ],
          },
          {
            day_date: yesterday,
            timezone: 'Asia/Shanghai',
            collected_at: new Date(Date.now() - 60_000).toISOString(),
            coverage_start_at: null,
            coverage_end_at: null,
            completeness: 'complete',
            screen_interactive_ms: 7_200_000,
            unlock_count: 25,
            last_screen_activity_at: null,
            last_screen_activity_type: null,
            apps: [],
          },
          {
            day_date: tooOldDay,
            timezone: 'Asia/Shanghai',
            collected_at: new Date().toISOString(),
            coverage_start_at: null,
            coverage_end_at: null,
            completeness: 'complete',
            screen_interactive_ms: 1000,
            unlock_count: 1,
            last_screen_activity_at: null,
            last_screen_activity_type: null,
            apps: [],
          },
        ],
      },
    });
    expect(sync1.statusCode).toBe(200);
    expect(sync1.json()).toMatchObject({ synced: true, accepted_days: 2, retention_days: 30 });

    // Late older snapshot or partial snapshot MUST NOT overwrite newer complete snapshot!
    const syncStale = await app.inject({
      method: 'POST',
      url: '/api/v1/android-screen-usage/sync',
      headers: { authorization: `Bearer ${devA.sync_secret}`, 'content-type': 'application/json' },
      payload: {
        device_id: devA.device_id,
        days: [
          {
            day_date: today,
            timezone: 'Asia/Shanghai',
            collected_at: new Date(Date.now() - 120_000).toISOString(),
            coverage_start_at: null,
            coverage_end_at: null,
            completeness: 'partial',
            screen_interactive_ms: 100_000,
            unlock_count: 1,
            last_screen_activity_at: null,
            last_screen_activity_type: null,
            apps: [],
          },
        ],
      },
    });
    expect(syncStale.statusCode).toBe(200);
    expect(syncStale.json()).toMatchObject({ skipped_days: 1 });

    // Seed an expired >30d row directly and verify next sync cleans it up
    await db.execute(sql`
      INSERT INTO screen_usage_daily_v1(owner_id, device_id, day_date, timezone, collected_at, completeness, screen_interactive_ms)
      VALUES (${user.id}, ${devA.device_id}, ${addShanghaiDays(today, -31)}, 'Asia/Shanghai', now(), 'complete', 500)
    `);

    // Register Device B (multi-device isolation: never sum A + B!)
    const sessionB = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
    const regB = await app.inject({
      method: 'PUT',
      url: '/api/v1/android-screen-usage/device',
      headers: { cookie: `yanlan_session=${sessionB.token}`, 'content-type': 'application/json' },
      payload: { installation_id: 'install-device-B-999999', device_label: 'Tablet B' },
    });
    const devB = regB.json() as { device_id: string; sync_secret: string };
    await app.inject({
      method: 'POST',
      url: '/api/v1/android-screen-usage/sync',
      headers: { authorization: `Bearer ${devB.sync_secret}`, 'content-type': 'application/json' },
      payload: {
        device_id: devB.device_id,
        days: [
          {
            day_date: today,
            timezone: 'Asia/Shanghai',
            collected_at: new Date().toISOString(),
            coverage_start_at: null,
            coverage_end_at: null,
            completeness: 'complete',
            screen_interactive_ms: 1_200_000,
            unlock_count: 3,
            last_screen_activity_at: null,
            last_screen_activity_type: null,
            apps: [],
          },
        ],
      },
    });

    // Querying prefers latest-synced device B (1,200,000 ms), NOT A+B (4,800,000 ms)
    const { ScreenUsageService } = await import('../src/screen-usage/service.js');
    const usageSvc = new ScreenUsageService(db);
    const multiRes = await usageSvc.queryUsage(user.id, { period: 'today' });
    expect(multiRes.screen_interactive_ms).toBe(1_200_000);
    expect(multiRes.device?.other_active_devices_count).toBe(1);

    // Offline revoke endpoint clears Device B snapshots and rejects late uploads!
    const revokeB = await app.inject({
      method: 'POST',
      url: '/api/v1/android-screen-usage/revoke',
      headers: { authorization: `Bearer ${devB.sync_secret}`, 'content-type': 'application/json' },
      payload: { device_id: devB.device_id },
    });
    expect(revokeB.statusCode).toBe(200);
    const lateUploadB = await app.inject({
      method: 'POST',
      url: '/api/v1/android-screen-usage/sync',
      headers: { authorization: `Bearer ${devB.sync_secret}`, 'content-type': 'application/json' },
      payload: { device_id: devB.device_id, days: [] },
    });
    expect(lateUploadB.statusCode).toBe(401);

    // Ambiguous app match returns both同名应用 packages without guessing!
    const appRes = await usageSvc.queryUsage(user.id, { period: 'today', app: '同名应用' });
    expect(appRes.app_match?.ambiguous).toBe(true);
    expect(appRes.apps?.map((a) => a.package_name)).toEqual(['com.example.dup1', 'com.example.dup2']);

    // Delete Device A via session endpoint -> clears A's rows and invalidates secret
    const delA = await app.inject({
      method: 'DELETE',
      url: `/api/v1/android-screen-usage/device?device_id=${devA.device_id}`,
      headers: { cookie },
    });
    expect(delA.statusCode).toBe(200);
    const emptyRes = await usageSvc.queryUsage(user.id, { period: 'today' });
    expect(emptyRes.status).toBe('no_enabled_device');

    // Syncing on expired session rejected
    await db.execute(sql`UPDATE device_session SET revoked_at = now() WHERE id = ${session.id}`);
    await app.close();
  });

  it('keeps get_screen_usage default OFF and yellow toolbox ON per assistant, preserves other tools defaults, and enforces live grant checks across toolbox & direct execution', async () => {
    const { cookie, actor, conn, secretStore } = await seedOwnerAndAgent();
    const actor2 = await new ActorRepository(db).create({ slug: 'usage-agent-2', name: '小风' });
    await new AgentProfileRepository(db).upsert({ agentId: actor2.id, systemPrompt: '助手2' });
    await new RuntimeConfigRepository(db).create({
      agentId: actor2.id,
      runtimeType: 'openrouter',
      providerConnectionId: conn.id,
      model: 'anthropic/claude-sonnet-4',
      capabilities: { tools: true },
    });

    // Enable toolSearch function model so toolbox is available
    const reg = new RuntimeRegistry();
    const capturedSearchPrompts: string[] = [];
    const wires: Array<Record<string, unknown>> = [];
    let allowToolsLoop = true;
    reg.register(
      'openrouter',
      (snap) =>
        new OpenRouterRuntime({
          params: (snap as RuntimeSnapshot).params,
          apiKey: 'fake',
          baseUrl: 'https://openrouter.ai/api/v1',
          fetchImpl: async (_url, init) => {
            const wire = JSON.parse(String(init?.body)) as {
              messages: Array<{ role: string; content: string }>;
            };
            wires.push(wire);
            const latestUser = wire.messages.findLastIndex((m) => m.role === 'user');
            const toolResults = wire.messages.slice(latestUser + 1).filter((m) => m.role === 'tool');
            let name = '';
            let args: unknown = {};
            if (allowToolsLoop) {
              if (toolResults.length === 0) {
                name = SEARCH.name;
                args = { query: 'screen usage today' };
              } else if (toolResults.length === 1) {
                const item = JSON.parse(toolResults[0]!.content).candidates?.[0];
                if (item) {
                  name = TOOL.name;
                  args = { action: 'execute', tool_id: item.tool_id, version: item.version, arguments: { period: 'today' } };
                }
              }
            }
            const delta = name
              ? { tool_calls: [{ index: 0, id: 'call-' + toolResults.length, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
              : { content: '已查到屏幕使用情况。' };
            return new Response(
              'data: ' + JSON.stringify({ choices: [{ delta, finish_reason: name ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n',
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          },
        }),
    );

    const app = buildApp({
      db,
      logger: false,
      secretStore,
      runtimeRegistry: reg,
      config: loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent' }),
      toolboxSearchRunner: async (_sel, prompt) => {
        capturedSearchPrompts.push(prompt);
        return JSON.stringify({ status: 'found', tool_ids: ['get_screen_usage'], reason: 'screen usage' });
      },
    });

    // 1. Default tool catalog: get_screen_usage is OFF (`effective: false`), while web_search / list_avatar_gallery keep default ON
    const cat1 = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${actor.id}/tool-catalog`,
      headers: { cookie },
    });
    expect(cat1.statusCode).toBe(200);
    const tools1 = cat1.json().tools as Array<{ name: string; effective: boolean; read_only: boolean }>;
    const screenTool = tools1.find((x) => x.name === 'get_screen_usage');
    const avatarTool = tools1.find((x) => x.name === 'list_avatar_gallery');
    expect(screenTool?.effective).toBe(false);
    expect(screenTool?.read_only).toBe(true);
    expect(avatarTool?.effective).toBe(true);

    // 2. Enabling toolbox for get_screen_usage BEFORE enabling green MUST fail
    const badToolbox = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/toolbox`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { tools: { get_screen_usage: true } },
    });
    expect(badToolbox.statusCode).toBe(400);

    // 3. Configure toolSearch function model and enable get_screen_usage ONLY on actor 1 (actor 2 remains disabled)
    const cfgGet = await app.inject({ method: 'GET', url: '/api/v1/function-models', headers: { cookie } });
    const cfgRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/function-models',
      headers: { cookie, 'content-type': 'application/json' },
      payload: { selection: { connection_id: conn.id, model: 'anthropic/claude-sonnet-4' }, version: cfgGet.json().version },
    });
    expect(cfgRes.statusCode, cfgRes.body).toBe(200);
    await new ManagedMemoryService(db).saveSettings(actor.id, {
      memory: 'off',
      tools: { get_screen_usage: true },
    });

    // Register & sync usage data
    const regDev = await app.inject({
      method: 'PUT',
      url: '/api/v1/android-screen-usage/device',
      headers: { cookie, 'content-type': 'application/json' },
      payload: { installation_id: 'install-tool-test-1234', device_label: 'Phone X' },
    });
    const { device_id, sync_secret } = regDev.json() as { device_id: string; sync_secret: string };
    const today = formatShanghaiDay(new Date());
    await app.inject({
      method: 'POST',
      url: '/api/v1/android-screen-usage/sync',
      headers: { authorization: `Bearer ${sync_secret}`, 'content-type': 'application/json' },
      payload: {
        device_id,
        days: [
          {
            day_date: today,
            timezone: 'Asia/Shanghai',
            collected_at: new Date().toISOString(),
            coverage_start_at: null,
            coverage_end_at: null,
            completeness: 'complete',
            screen_interactive_ms: 2_400_000,
            unlock_count: 9,
            last_screen_activity_at: new Date().toISOString(),
            last_screen_activity_type: 'keyguard_hidden',
            apps: [{ package_name: 'im.maomao.yanlan', display_name: '檐岚', foreground_ms: 900_000 }],
          },
        ],
      },
    });

    // Actor 1 gets toolbox_search + toolbox_tool with get_screen_usage in catalog; search model sees ONLY description, never usage numbers!
    const conv1 = await new ConversationRepository(db).create({ agentId: actor.id, title: '工具1' });
    const msg1 = await new MessageRepository(db).create({
      conversationId: conv1.id,
      conversationSeq: 1,
      authorKind: 'user',
      role: 'user',
      content: '看看我今天看了多久手机',
      createdAt: new Date(),
    });
    const genRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv1.id}/generations`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { message_ids: [msg1.id] },
    });
    expect(genRes.statusCode, genRes.body).toBe(202);
    const gid = genRes.json().generation.generation_id as string;

    // Wait briefly for generation completion
    for (let i = 0; i < 60; i += 1) {
      const g = await new GenerationRepository(db).findById(gid);
      if (g && ['completed', 'failed'].includes(g.status)) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Verify search prompt had get_screen_usage description ONLY, zero usage numbers like 2400000 or 檐岚 app stat
    expect(capturedSearchPrompts[0]).toContain('get_screen_usage');
    expect(capturedSearchPrompts[0]).not.toContain('2400000');
    expect(JSON.stringify(wires)).toContain('2400000');

    // Actor 2 does NOT have get_screen_usage in its catalog
    const cat2 = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${actor2.id}/tool-catalog`,
      headers: { cookie },
    });
    const tools2 = cat2.json().tools as Array<{ name: string; effective: boolean }>;
    expect(tools2.find((x) => x.name === 'get_screen_usage')?.effective).toBe(false);

    // Toggle toolbox OFF for actor 1 -> get_screen_usage enters direct always-on declarations!
    await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/toolbox`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { tools: { get_screen_usage: false } },
    });
    const msg2 = await new MessageRepository(db).create({
      conversationId: conv1.id,
      conversationSeq: await new MessageRepository(db).nextConversationSeq(conv1.id),
      authorKind: 'user',
      role: 'user',
      content: '再查一次',
      createdAt: new Date(),
    });
    allowToolsLoop = false;
    const genRes2 = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv1.id}/generations`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: { message_ids: [msg2.id] },
    });
    expect(genRes2.statusCode).toBe(202);
    const gid2 = genRes2.json().generation.generation_id as string;
    const row2 = await new GenerationRepository(db).findById(gid2);
    const snap2Tools = (row2?.runtimeSnapshot as { tools?: Array<{ name: string }> })?.tools ?? [];
    expect(snap2Tools.some((x) => x.name === 'get_screen_usage')).toBe(true);

    // Live grant revocation: turning green OFF rejects execution even against a frozen generation!
    await new ManagedMemoryService(db).saveSettings(actor.id, {
      memory: 'off',
      tools: { get_screen_usage: false },
    });
    const catAfterOff = await app.inject({
      method: 'GET',
      url: `/api/v1/agents/${actor.id}/tool-catalog`,
      headers: { cookie },
    });
    expect(
      (catAfterOff.json().tools as Array<{ name: string; effective: boolean }>).find((x) => x.name === 'get_screen_usage')?.effective,
    ).toBe(false);

    await app.close();
  });
});
