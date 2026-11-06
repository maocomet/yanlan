// Fictional data only. Explicit loopback test URL; never reads deployment config or production credentials.
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, cp, readFile, writeFile, rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import pg from 'pg';
import {drizzle} from 'drizzle-orm/node-postgres';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
import {createDb} from '../dist/db/db.js';
import {ActorRepository} from '../dist/repository/index.js';
import {ManagedMemoryService} from '../dist/managed-memory/service.js';
import {MemoryRelationService} from '../dist/managed-memory/relations.js';
import {MemoryCheckService} from '../dist/memory-checkup/service.js';
import {MemoryRetrievalService} from '../dist/memory-retrieval/service.js';
import {sources} from '../dist/memory-checkup/sources.js';
import {DEFAULTS, ref} from '../dist/memory-checkup/types.js';
import {ulid} from '../dist/types/ulid.js';

const seed = new URL(process.env.TEST_DATABASE_URL || '');
assert.match(seed.pathname, /^\/yanlan_memory[a-z0-9_]*_test$/);
assert.equal(seed.hostname, '127.0.0.1');
const admin = new pg.Pool({connectionString: seed.href});
const tag = randomBytes(5).toString('hex');
const names = ['upgrade', 'restore'].map(x => 'yanlan_memory_integrated_' + x + '_' + tag + '_test');
const dir = await mkdtemp('/tmp/yanlan-memory-integrated-restore-');
const pools = [];
const bin = process.env.PG_BIN || '/usr/lib/postgresql/16/bin';
const report = {fixture: 'fictional UTF8 PostgreSQL only; no production data', checks: [], tables: []};
const pass = x => {report.checks.push(x); console.log('PASS ' + x);};
try {
  for (const name of names) await admin.query('CREATE DATABASE ' + pg.escapeIdentifier(name) + " TEMPLATE template0 ENCODING 'UTF8'");
  const urls = names.map(n => {const u = new URL(seed); u.pathname = '/' + n; return u.href;});
  const pool = new pg.Pool({connectionString: urls[0]}); pools.push(pool);
  await cp('drizzle', dir + '/old', {recursive: true});
  const journal = JSON.parse(await readFile(dir + '/old/meta/_journal.json', 'utf8'));
  journal.entries = journal.entries.filter(x => x.idx < 37);
  await writeFile(dir + '/old/meta/_journal.json', JSON.stringify(journal));
  await migrate(drizzle(pool), {migrationsFolder: dir + '/old'});
  const db = createDb(pool);
  const agent = (await new ActorRepository(db).create({slug: 'fictional-integrated-restore', name: '虚构累计恢复🐱'})).id;
  const id = ulid();
  await pool.query("INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) VALUES($1,$2,'DAILY','DAILY','NORMAL','虚构旧版章节','升级前原文🐱','[\"虚构\"]','RECALL')", [id, agent]);
  await pool.query("INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) VALUES($1,$2,'升级前有效追加🐱',0)", [ulid(), id]);
  await migrate(drizzle(pool), {migrationsFolder: 'drizzle'});
  await migrate(drizzle(pool), {migrationsFolder: 'drizzle'});
  assert.equal((await pool.query('SHOW server_encoding')).rows[0].server_encoding, 'UTF8');
  assert.equal((await pool.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n, 41);
  pass('0036 -> 0037–0040, journal=41, repeat migrations and UTF8');
  const memory = new ManagedMemoryService(db);
  await memory.saveSettings(agent, {memory: 'managed', tools: {}});
  assert.equal((await memory.get(agent, id)).appends[0].content, '升级前有效追加🐱');
  const split = await new MemoryRelationService(db).mutate(agent, 'split', {
    id, expected_version: 1, operation_key: 'fictional-cumulative-split', reason: '虚构拆分恢复验证', retain_sources: false,
    parts: ['甲', '乙'].map(n => ({title: '虚构分章' + n, content: '虚构完整新正文' + n, keywords: ['虚构'], read_policy: 'RECALL'})),
  }, 'user:fixture');
  const active = split.created[0].id;
  await memory.mutate(agent, 'append', {id: active, expected_version: 1, content: '虚构分章有效追加'}, 'user:fixture');
  const card = (await memory.anchors(agent))[0];
  await memory.mutate(agent, 'update', {id: card.id, expected_version: card.version, content: '虚构清空前正文'}, 'user:fixture');
  // Legacy append fixture only: current important-card tools must still reject append.
  await pool.query('INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) SELECT $1,id,$2,append_epoch FROM managed_memory WHERE id=$3', [ulid(), '虚构清空前追加', card.id]);
  await memory.mutate(agent, 'clear', {id: card.id, expected_version: card.version + 1}, 'user:fixture');
  await memory.mutate(agent, 'update', {id: card.id, expected_version: card.version + 2, content: '虚构清空后当前正文'}, 'user:fixture');
  const checks = new MemoryCheckService(db), runId = ulid();
  await pool.query("INSERT INTO memory_check_run_v2(id,agent_id,target_day,timezone,config_version,status) VALUES($1,$2,'2026-11-06','Asia/Shanghai',0,'completed')", [runId, agent]);
  const run = (await pool.query('SELECT *,target_day::text AS target_day FROM memory_check_run_v2 WHERE id=$1', [runId])).rows[0];
  const current = (await sources(db, agent, [active]))[0];
  await db.transaction(tx => checks.publish(tx, run, {refs: [ref(current)], kinds: ['stale_review'], check_kind: 'stale_review', evidence: {basis: '虚构客观依据'}}, new Date()));
  const todo = (await checks.list(agent, {status: 'pending'})).items[0];
  // Rebuildable index tables are also included; no external embedding request is made.
  await pool.query('CREATE EXTENSION vector');
  await pool.query(await readFile('ops/memory-vector/provision.sql', 'utf8'));
  await pool.query("INSERT INTO memory_embedding_index_v2(agent_id,memory_id,memory_version,append_epoch,content_hash,fingerprint,dimensions,state) SELECT agent_id,id,version,append_epoch,'fictional','fictional',3,'stale' FROM managed_memory WHERE id=$1", [active]);
  const fingerprint = async p => {
    const tables = (await p.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(x => x.tablename);
    const result = [];
    for (const table of tables) {
      const rows = (await p.query('SELECT to_jsonb(t)::text AS row FROM ' + pg.escapeIdentifier(table) + ' t ORDER BY to_jsonb(t)::text')).rows.map(x => x.row);
      result.push({table, count: rows.length, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex')});
    }
    return result;
  };
  const before = await fingerprint(pool);
  execFileSync(bin + '/pg_dump', ['--dbname', urls[0], '--format=custom', '--file', dir + '/fictional.dump'], {stdio: 'pipe'});
  execFileSync(bin + '/pg_restore', ['--exit-on-error', '--dbname', urls[1], '--no-owner', '--no-privileges', dir + '/fictional.dump'], {stdio: 'pipe'});
  const restoredPool = new pg.Pool({connectionString: urls[1]}); pools.push(restoredPool);
  assert.deepEqual(await fingerprint(restoredPool), before);
  assert.equal((await restoredPool.query("SELECT count(*)::int n FROM pg_constraint WHERE contype='f' AND NOT convalidated")).rows[0].n, 0);
  report.tables = before;
  pass('actual pg_dump -> different isolated database pg_restore; every public table count/hash and validated FKs');
  const restored = createDb(restoredPool), mem = new ManagedMemoryService(restored), check = new MemoryCheckService(restored);
  assert.equal((await mem.get(agent, id)).lifecycle_state, 'superseded');
  assert.equal((await mem.get(agent, id)).appends[0].content, '升级前有效追加🐱');
  assert.deepEqual((await mem.get(agent, active)).appends.map(x => x.content), ['虚构分章有效追加']);
  assert.deepEqual((await mem.get(agent, card.id)).appends, []);
  assert.ok(JSON.stringify(await mem.history(agent, card.id, undefined, 20)).includes('虚构清空前追加'));
  assert.equal((await new MemoryRelationService(restored).list(agent)).length, 2);
  assert.equal((await mem.anchors(agent)).length, 4);
  assert.equal((await check.todo(agent, todo.id)).status, 'pending');
  pass('fixed cards, superseded source, active append epoch, complete history, relation edges, pending todo and audit retained');
  const {next_due_at: unused, ...defaults} = DEFAULTS; void unused;
  await check.save(agent, {...defaults, enabled: false}, new Date());
  const retrieval = new MemoryRetrievalService(restored), cfg = await retrieval.config(agent);
  await retrieval.save(agent, {version: cfg.version, mode: 'off', consents: {index: false, query: false, inspector: false}, daily_tokens: 10000, daily_requests: 10});
  await mem.saveSettings(agent, {memory: 'managed', tools: {memory_link: false, memory_split: false, memory_merge: false}});
  await assert.rejects(() => mem.mutate(agent, 'append', {id, expected_version: 2, content: '禁止旧来源写入'}, 'user:fixture'));
  await mem.mutate(agent, 'update', {id: active, expected_version: 2, content: '兼容降级期间新增正文🐱'}, 'user:fixture');
  await assert.rejects(() => mem.mutate(agent, 'update', {id: active, expected_version: 2, content: '禁止旧版本覆盖'}, 'user:fixture'));
  await migrate(drizzle(restoredPool), {migrationsFolder: 'drizzle'});
  assert.equal((await mem.get(agent, active)).version, 3);
  assert.equal((await mem.get(agent, active)).content, '兼容降级期间新增正文🐱');
  assert.equal((await check.todo(agent, todo.id)).status, 'pending');
  assert.equal((await check.config(agent)).enabled, false);
  pass('current compatible build feature-off -> new CAS write -> re-upgrade; no old dump overwrite, no dropped schema');
  if (process.env.INTEGRATION_RESTORE_REPORT) await writeFile(process.env.INTEGRATION_RESTORE_REPORT, JSON.stringify(report, null, 2) + '\n');
} finally {
  for (const p of pools) await p.end();
  for (const name of names) await admin.query('DROP DATABASE IF EXISTS ' + pg.escapeIdentifier(name));
  await admin.end(); await rm(dir, {recursive: true, force: true});
}
