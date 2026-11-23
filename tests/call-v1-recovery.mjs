// Real pg_dump/pg_restore and forward/rollback migration exercise for 0046_voice_call_v1.sql; ALL data is synthetic.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb } from '../dist/db/db.js';
import * as repos from '../dist/repository/index.js';
import { ulid } from '../dist/types/ulid.js';

const url = new URL(process.env.TEST_DATABASE_URL);
assert.equal(url.hostname, '127.0.0.1');
assert.match(url.pathname, /_test$/);

const admin = new pg.Pool({ connectionString: url.href });
const suffix = randomBytes(4).toString('hex');
const one = `yanlan_call_v1_up_${suffix}_test`;
const two = `yanlan_call_v1_restore_${suffix}_test`;
const dir = await mkdtemp('/tmp/yanlan-call-v1-recovery-');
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

const evidence = {
  synthetic_only: true,
  migrations_twice: false,
  rollback_and_reapply_0046: false,
  pg_dump_restore: false,
  table_hashes_match: false,
  table_count: 0,
  call_rows_preserved: false,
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

  // 2. Test rollback of 0046 tables and clean re-apply of 0046_voice_call_v1.sql
  await source.query('DROP TABLE IF EXISTS call_turn_v1, call_session_v1 CASCADE');
  const sql0046 = await readFile('drizzle/0046_voice_call_v1.sql', 'utf8');
  await source.query(sql0046);
  await source.query(sql0046);
  evidence.rollback_and_reapply_0046 = true;

  // 3. Populate synthetic user, agent, conversation, call_session_v1, and call_turn_v1
  const actor = await new repos.ActorRepository(db).create({
    slug: 'fictional-call-recovery',
    name: '虚构通话恢复伙伴',
  });
  const user = await new repos.UserAccountRepository(db).create({
    username: 'fictional-call-recovery',
    passwordHash: 'unused',
  });
  const conv = await new repos.ConversationRepository(db).create({ agentId: actor.id });

  const callId = ulid();
  const turnId = ulid();
  await source.query(
    `INSERT INTO call_session_v1 (id, conversation_id, agent_id, owner_user_id, status, end_reason, ended_event_pending, rotation_deferred, post_call_text_rounds_required)
     VALUES ($1, $2, $3, $4, 'ended', 'user_hangup', true, true, 2)`,
    [callId, conv.id, actor.id, user.id],
  );
  await source.query(
    `INSERT INTO call_turn_v1 (id, call_id, conversation_id, turn_seq, idempotency_key, transcript_text, raw_text, speakable_text, heard_text, unheard_text, interrupted, status)
     VALUES ($1, $2, $3, 1, $4, '合成通话测试', '第一句。第二句。', '第一句。第二句。', '第一句。', '第二句。', true, 'interrupted')`,
    [turnId, callId, conv.id, ulid()],
  );

  // 4. pg_dump custom format and pg_restore into second disposable DB
  const dump = command('pg_dump', ['-Fc', '--no-owner', '--no-acl'], one);
  command('pg_restore', ['--exit-on-error', '--no-owner', '--no-acl', '-d', two], two, dump);
  evidence.pg_dump_restore = true;

  target.pathname = `/${two}`;
  restored = new pg.Pool({ connectionString: target.href });

  const sessionCount = (await restored.query('SELECT count(*)::int AS n FROM call_session_v1')).rows[0].n;
  const turnCount = (await restored.query('SELECT count(*)::int AS n FROM call_turn_v1')).rows[0].n;
  assert.equal(sessionCount, 1);
  assert.equal(turnCount, 1);
  evidence.call_rows_preserved = true;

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
