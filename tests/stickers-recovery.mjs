// Real pg_dump/pg_restore and forward/rollback migration exercise for 0045_stickers_v1.sql; ALL data is synthetic.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb } from '../dist/db/db.js';
import * as repos from '../dist/repository/index.js';
import { DeviceSessionService } from '../dist/auth/device-session.js';
import { InMemorySecretStore } from '../dist/secret/SecretStore.js';
import { buildApp } from '../dist/server/app.js';
import { loadConfig } from '../dist/config/load.js';
import { RuntimeRegistry } from '../dist/runtime/registry.js';
import { OpenRouterRuntime } from '../dist/runtime/openrouter/runtime.js';
import { ulid } from '../dist/types/ulid.js';

const url = new URL(process.env.TEST_DATABASE_URL);
assert.equal(url.hostname, '127.0.0.1');
assert.match(url.pathname, /_test$/);

const admin = new pg.Pool({ connectionString: url.href });
const suffix = randomBytes(4).toString('hex');
const one = `yanlan_stickers_up_${suffix}_test`;
const two = `yanlan_stickers_restore_${suffix}_test`;
const dir = await mkdtemp('/tmp/yanlan-stickers-recovery-');
let source;
let restored;

const bin = process.env.PG_BIN ? `${process.env.PG_BIN}/` : '';
const env = (name) => ({
  ...process.env,
  PGHOST: url.hostname,
  PGPORT: url.port || '5432',
  PGUSER: decodeURIComponent(url.username),
  ...(url.password ? { PGPASSWORD: decodeURIComponent(url.password) } : {}),
  PGDATABASE: name,
});
const command = (name, args, db, input) =>
  execFileSync(bin + name, args, {
    env: env(db),
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });

function makePngBuffer(width = 32, height = 32, seed = 1) {
  const buf = Buffer.alloc(40);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  buf.writeUInt32BE(seed, 32);
  return buf;
}

const evidence = {
  synthetic_only: true,
  migrations_twice: false,
  rollback_and_reapply_0045: false,
  pg_dump_restore: false,
  table_hashes_match: false,
  table_count: 0,
  sticker_rows_preserved: false,
  memory_tables_untouched: false,
  no_paid_calls: true,
};

try {
  for (const name of [one, two]) {
    await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(name)} TEMPLATE template0 ENCODING 'UTF8'`);
    await admin.query(`REVOKE CONNECT ON DATABASE ${pg.escapeIdentifier(name)} FROM PUBLIC`);
  }

  const target = new URL(url);
  target.pathname = `/${one}`;
  source = new pg.Pool({ connectionString: target.href });
  const db = createDb(source);

  // 1. Run full Drizzle migration folder twice (idempotency check)
  await migrate(drizzle(source), { migrationsFolder: 'drizzle' });
  await migrate(drizzle(source), { migrationsFolder: 'drizzle' });
  evidence.migrations_twice = true;

  // 2. Test rollback of 0045 tables and clean re-apply of 0045_stickers_v1.sql
  await source.query('DROP TABLE IF EXISTS message_sticker_v1, sticker_asset_v1, sticker_function_model_v1 CASCADE');
  const sql0045 = await readFile('drizzle/0045_stickers_v1.sql', 'utf8');
  await source.query(sql0045);
  await source.query(sql0045);
  evidence.rollback_and_reapply_0045 = true;

  // 3. Populate synthetic user, agent, conversation, stickers, function model, and messages
  const actor = await new repos.ActorRepository(db).create({
    slug: 'fictional-sticker-recovery',
    name: '虚构恢复伙伴',
  });
  await new repos.AgentProfileRepository(db).upsert({
    agentId: actor.id,
    systemPrompt: 'fictional',
    userManaged: { configuration_state: 'ready' },
  });
  const user = await new repos.UserAccountRepository(db).create({
    username: 'fictional-sticker-recovery',
    passwordHash: 'unused',
  });
  const cookie = `yanlan_session=${(await new DeviceSessionService(new repos.DeviceSessionRepository(db)).issue(user.id, {})).token}`;
  const secret = new InMemorySecretStore(Buffer.alloc(32, 57).toString('base64'));
  const connection = await new repos.ProviderConnectionRepository(db).create({
    provider: 'openai-compatible',
    name: 'fictional',
    baseUrl: 'https://fixture.example/v1',
    keyRef: 'openai-compatible:sk_fictional',
    apiKeyCiphertext: Buffer.from(await secret.encrypt('fictional-only')),
    enabled: 1,
  });
  await new repos.ProviderModelRepository(db).upsertMany(
    connection.id,
    [{ modelId: 'fixture', contextLength: 32768 }],
    new Date(),
  );
  await new repos.RuntimeConfigRepository(db).create({
    agentId: actor.id,
    runtimeType: 'openai-compatible',
    providerConnectionId: connection.id,
    model: 'fixture',
    params: {},
    capabilities: { tools: false },
  });
  const conv = await new repos.ConversationRepository(db).create({ agentId: actor.id });

  const registry = new RuntimeRegistry().register('openai-compatible', () =>
    new OpenRouterRuntime({
      apiKey: 'fictional',
      runtimeIdentity: 'openai-compatible',
      fetchImpl: async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '好呀<表情：开心>收到啦' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    }),
  );

  const app = buildApp({
    db,
    logger: false,
    secretStore: secret,
    runtimeRegistry: registry,
    stickerEmbeddingFetch: async () =>
      Response.json({
        data: [{ index: 0, embedding: [0.5, 0.5, 0.5, 0.5] }],
        usage: { prompt_tokens: 4, total_tokens: 4 },
      }),
    config: loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: `${dir}/avatars`,
    }),
  });

  try {
    const up = await app.inject({
      method: 'POST',
      url: '/api/v1/stickers',
      headers: { cookie },
      payload: {
        data_base64: makePngBuffer(32, 32, 1).toString('base64'),
        mime_type: 'image/png',
        name: '开心',
      },
    });
    assert.equal(up.statusCode, 201);

    const fm = await app.inject({
      method: 'PUT',
      url: '/api/v1/function-models/stickers',
      headers: { cookie },
      payload: {
        version: 0,
        selection: { connection_id: connection.id, model: 'text-embedding-3-small', dimensions: 4 },
      },
    });
    assert.equal(fm.statusCode, 200);

    const msg = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: { cookie, 'idempotency-key': ulid() },
      payload: { content: '测试恢复<表情：开心>正常' },
    });
    assert.equal(msg.statusCode, 201);

    const gen = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { cookie, 'idempotency-key': ulid() },
      payload: { message_ids: [msg.json().message.id] },
    });
    assert.equal(gen.statusCode, 202);
    const genId = gen.json().generation.generation_id;
    let status = 'pending';
    for (let i = 0; i < 100; i += 1) {
      status = (await new repos.GenerationRepository(db).findById(genId)).status;
      if (['completed', 'failed', 'aborted'].includes(status)) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(status, 'completed');
  } finally {
    await app.close();
  }

  const stickerCount = (await source.query('SELECT count(*)::int AS n FROM sticker_asset_v1')).rows[0].n;
  const msgStickerCount = (await source.query('SELECT count(*)::int AS n FROM message_sticker_v1')).rows[0].n;
  const fmCount = (await source.query('SELECT count(*)::int AS n FROM sticker_function_model_v1')).rows[0].n;
  assert.equal(stickerCount, 1);
  assert.equal(msgStickerCount, 2); // 1 user message + 1 assistant message
  assert.equal(fmCount, 1);
  evidence.sticker_rows_preserved = true;

  const memModelCount = (await source.query('SELECT count(*)::int AS n FROM memory_function_model_v2')).rows[0].n;
  const memEmbedCount = (await source.query('SELECT count(*)::int AS n FROM memory_recall_embedding_v3')).rows[0].n;
  assert.equal(memModelCount, 0);
  assert.equal(memEmbedCount, 0);
  evidence.memory_tables_untouched = true;

  // 4. pg_dump custom format and pg_restore into second disposable DB
  const dump = command('pg_dump', ['-Fc', '--no-owner', '--no-acl'], one);
  command('pg_restore', ['--exit-on-error', '--no-owner', '--no-acl', '-d', two], two, dump);
  evidence.pg_dump_restore = true;

  target.pathname = `/${two}`;
  restored = new pg.Pool({ connectionString: target.href });

  const tables = (
    await source.query(
      "SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('public', 'drizzle') ORDER BY schemaname, tablename",
    )
  ).rows;
  for (const t of tables) {
    const name = `${pg.escapeIdentifier(t.schemaname)}.${pg.escapeIdentifier(t.tablename)}`;
    const q = `SELECT count(*)::text n, md5(coalesce(string_agg(to_jsonb(t)::text, chr(10) ORDER BY to_jsonb(t)::text), '')) hash FROM ${name} t`;
    assert.deepEqual((await source.query(q)).rows, (await restored.query(q)).rows, t.tablename);
  }
  evidence.table_hashes_match = true;
  evidence.table_count = tables.length;

  await mkdir('reports/yanlan-stickers-html-js-20261119', { recursive: true });
  await writeFile('reports/yanlan-stickers-html-js-20261119/recovery.json', JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  await source?.end();
  await restored?.end();
  for (const name of [one, two]) {
    await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)}`);
  }
  await admin.end();
  await rm(dir, { recursive: true, force: true });
}
