import {afterAll, beforeAll, expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import pg from 'pg';
import {createTestDb, resolveTestDatabaseUrl, type TestDb} from './helpers/test-db.js';
import {createDb} from '../src/db/db.js';
import {ActorRepository, ProviderConnectionRepository} from '../src/repository/index.js';
import {ManagedMemoryService} from '../src/managed-memory/service.js';
import {MemoryRelationService} from '../src/managed-memory/relations.js';
import {MemoryRetrievalService} from '../src/memory-retrieval/service.js';
import {MemoryRetrievalWorker} from '../src/memory-retrieval/worker.js';
import {MemoryCheckService} from '../src/memory-checkup/service.js';
import {MemoryCheckWorker} from '../src/memory-checkup/worker.js';
import {DEFAULTS} from '../src/memory-checkup/types.js';
import {InMemorySecretStore} from '../src/secret/SecretStore.js';
import {ToolRegistry} from '../src/tools/registry.js';
import {registerTodoTools} from '../src/memory-checkup/tools.js';
import {ulid} from '../src/types/ulid.js';

let t: TestDb;
const roles = ['reader', 'worker'].map(x => `integration_${x}_${process.pid}`);
const pools: pg.Pool[] = [];
beforeAll(async () => {
  const url = resolveTestDatabaseUrl()!;
  const parsed = new URL(url);
  expect(parsed.hostname).toBe('127.0.0.1');
  t = await createTestDb(url);
  await t.pool.query('CREATE EXTENSION IF NOT EXISTS vector');
  await t.pool.query(readFileSync('ops/memory-vector/provision.sql', 'utf8'));
  await t.pool.query('ALTER TABLE managed_memory ENABLE TRIGGER memory_vector_memory_v2; ALTER TABLE memory_append_v03 ENABLE TRIGGER memory_vector_append_v2');
  for (const role of roles) {
    await t.pool.query('CREATE ROLE ' + pg.escapeIdentifier(role) + " LOGIN PASSWORD 'fixture-only'");
    const u = new URL(url); u.username = role; u.password = 'fixture-only';
    pools.push(new pg.Pool({connectionString: u.href, max: 2}));
  }
  const owner = (await t.pool.query('SELECT current_user AS name')).rows[0].name;
  execFileSync('psql', [url, '-v', 'reader_role=' + roles[0], '-v', 'worker_role=' + roles[1], '-v', 'app_role=' + owner, '-f', 'ops/memory-checkup/grant-roles.sql'], {stdio: 'pipe'});
});
afterAll(async () => {
  for (const p of pools) await p.end();
  for (const role of roles) {
    await t.pool.query('DROP OWNED BY ' + pg.escapeIdentifier(role));
    await t.pool.query('DROP ROLE ' + pg.escapeIdentifier(role));
  }
  await t.pool.end();
});

it('one fictional agent: index -> real midnight worker -> split -> stale todo tools -> clear, without implicit chat or formal checkup writes', async () => {
  await t.truncateAll();
  expect((await t.pool.query('SHOW server_encoding')).rows[0].server_encoding).toBe('UTF8');
  const agent = (await new ActorRepository(t.db).create({slug: 'fictional-integrated', name: '虚构整合伙伴'})).id;
  const memory = new ManagedMemoryService(t.db);
  await memory.saveSettings(agent, {memory: 'managed', tools: {}});
  const original = await memory.mutate(agent, 'create', {section: 'DAILY', title: '虚构长章节', content: '虚构章节🐱'.repeat(220), read_policy: 'RECALL', keywords: ['灯塔']}, 'user:fixture') as {id: string};
  await memory.mutate(agent, 'append', {id: original.id, expected_version: 1, content: '虚构有效补充'}, 'user:fixture');
  const secret = new InMemorySecretStore(Buffer.alloc(32, 15).toString('base64'));
  const conn = await new ProviderConnectionRepository(t.db).create({provider: 'openai-compatible', name: '虚构Embedding', baseUrl: 'https://fictional.example/v1', apiKeyCiphertext: Buffer.from(await secret.encrypt('fixture-only')), keyRef: 'fixture-only'});
  let embeddingCalls = 0;
  const retrieval = new MemoryRetrievalService(t.db, secret, async () => {
    embeddingCalls++;
    return Response.json({data: [{index: 0, embedding: [1, 0, 0]}], usage: {total_tokens: 10}});
  });
  await retrieval.saveModel('embedding', {connection_id: conn.id, model: 'fictional-embedding'}, 0);
  await retrieval.verify(true);
  await retrieval.save(agent, {version: 0, mode: 'active', consents: {index: true, query: false}, daily_tokens: 100000, daily_requests: 100});
  await retrieval.reindex(agent); // Explicit backfill, not an implicit send on config save.
  const indexer = new MemoryRetrievalWorker(retrieval);
  await indexer.indexOne();
  expect((await t.pool.query('SELECT state FROM memory_embedding_index_v2 WHERE memory_id=$1', [original.id])).rows[0].state).toBe('ready');
  expect(embeddingCalls).toBe(2); // Explicit capability probe + one authorized index; no chat query consent.

  const checks = new MemoryCheckService(t.db);
  const {next_due_at: unused, ...defaults} = DEFAULTS; void unused;
  await checks.save(agent, {...defaults, enabled: true, old_quota: 0, long_quota: 5, pair_quota: 0}, new Date('2026-11-05T15:59:00Z'));
  const before = await memory.get(agent, original.id);
  const worker = new MemoryCheckWorker(createDb(pools[0]!), createDb(pools[1]!), async () => {throw Error('No inspector authorization: must never send');}, () => new Date('2026-11-05T16:00:00Z'));
  try { await worker.tick(); } finally { await worker.close(); }
  expect(await memory.get(agent, original.id)).toEqual(before);
  const todo = (await checks.list(agent, {status: 'pending'})).items[0]!;
  expect(todo).toBeDefined();
  expect((await t.pool.query('SELECT count(*)::int n FROM generation')).rows[0].n).toBe(0);
  expect((await t.pool.query('SELECT count(*)::int n FROM cc_session_binding')).rows[0].n).toBe(0);

  await new MemoryRelationService(t.db).mutate(agent, 'split', {
    operation_key: 'fictional-integration-split', reason: '虚构分章', id: original.id, expected_version: 2, retain_sources: false,
    parts: ['甲', '乙'].map(n => ({title: '虚构章节' + n, content: '虚构分章正文' + n, keywords: ['灯塔'], read_policy: 'RECALL'})),
  }, 'user:fixture');
  expect((await t.pool.query('SELECT state FROM memory_embedding_index_v2 WHERE memory_id=$1', [original.id])).rows[0].state).toBe('stale');
  expect((await memory.search(agent, {query: '虚构长章节'})).some(x => x.id === original.id)).toBe(false);
  const registry = new ToolRegistry(); registerTodoTools(registry, checks);
  const invoke = async (name: string, args: unknown) => (await registry.resolve(name)!.handler({toolName: name, arguments: args}, {agentId: agent, toolCallId: ulid()})).result;
  const detail = await invoke('get_memory_todo', {id: todo.id}) as Awaited<ReturnType<MemoryCheckService['get']>>;
  expect(detail).toMatchObject({needs_revalidation: true, evidence_withheld: true});
  expect(JSON.stringify(detail)).not.toContain('虚构章节🐱');
  await expect(memory.mutate(agent, 'update', {id: original.id, expected_version: 3, content: '不允许覆盖历史'}, 'user:fixture')).rejects.toThrow();
  await invoke('resolve_memory_todo', {id: todo.id, expected_version: detail.todo.version, outcome: 'expired', memory_versions: detail.current_memories.map(x => ({id: x.id, version: x.version})), operation_key: ulid(), reason: '来源已由分章取代'});
  expect((await checks.todo(agent, todo.id)).status).toBe('expired');
  expect(JSON.stringify(await memory.history(agent, original.id, undefined, 20))).toContain('虚构章节🐱');

  const current = (await memory.anchors(agent))[0]!;
  await memory.mutate(agent, 'update', {id: current.id, expected_version: current.version, content: '虚构旧正文'}, 'user:fixture');
  // Simulate an existing legacy fixed-card append; the current tool correctly forbids new appends.
  await t.pool.query('INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) SELECT $1,id,$2,append_epoch FROM managed_memory WHERE id=$3', [ulid(), '不能复活的虚构旧追加', current.id]);
  await memory.mutate(agent, 'clear', {id: current.id, expected_version: current.version + 1}, 'user:fixture');
  expect((await memory.get(agent, current.id)).appends).toHaveLength(0);
  expect(JSON.stringify(await memory.history(agent, current.id, undefined, 20))).toContain('不能复活的虚构旧追加');
  expect(await memory.anchors(agent)).toHaveLength(4);
  expect(embeddingCalls).toBe(2); // Writes invalidate/enqueue only; no implicit external sends.
}, 60000);
