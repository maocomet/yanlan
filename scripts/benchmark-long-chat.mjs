// Run against a migrated, empty local fixture database. This never calls a model.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { buildApp as buildCandidate } from '../dist/server/app.js';
import { loadConfig } from '../dist/config/load.js';
import { InMemorySecretStore } from '../dist/secret/SecretStore.js';
import { ManagedMemoryService } from '../dist/managed-memory/service.js';
import {
  ActorRepository, AgentProfileRepository, ConversationRepository, ExternalRuntimeConfigRepository,
  RuntimeConfigRepository, UserAccountRepository, DeviceSessionRepository,
} from '../dist/repository/index.js';
import { DeviceSessionService } from '../dist/auth/device-session.js';

const url = new URL(process.env.TEST_DATABASE_URL ?? '');
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.pathname, '/yanlan_latency_bench_test');
const candidateOnly = process.env.YANLAN_BENCH_CANDIDATE_ONLY === '1';
let buildBaseline;
if (!candidateOnly) {
  const baselinePath = process.env.YANLAN_BASELINE_APP;
  assert.ok(baselinePath, 'set YANLAN_BASELINE_APP to the built production baseline app.js');
  ({ buildApp: buildBaseline } = await import(pathToFileURL(resolve(baselinePath)).href));
}
const sampleCount = Number(process.env.YANLAN_BENCH_SAMPLES ?? 30);
assert.ok(Number.isInteger(sampleCount) && sampleCount >= 1);
const archiveSizes = (process.env.YANLAN_BENCH_ARCHIVE ?? '0,500,2000,5000').split(',').map(Number);
const currentSizes = (process.env.YANLAN_BENCH_CURRENT ?? '2,20,50').split(',').map(Number);
assert.ok(archiveSizes.every((n, i) => Number.isInteger(n) && n >= (archiveSizes[i - 1] ?? 0)));
assert.ok(currentSizes.every(n => Number.isInteger(n) && n >= 2 && n <= 50));
const pool = new pg.Pool({ connectionString: url.href, max: 5, statement_timeout: 90_000 });
const temp = await mkdtemp(join(tmpdir(), 'yanlan-latency-bench-'));
let candidate, baseline, capture, queriesByTime;
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const timings = queriesByTime;
  if (!timings) return originalQuery.apply(this, args);
  const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
  const start = performance.now();
  const record = () => {
    if (text) timings.push({ sql: text.replace(/\s+/g, ' ').trim().slice(0, 165),
      ms: Math.round((performance.now() - start) * 10) / 10 });
  };
  const tail = args.length - 1;
  if (typeof args[tail] === 'function') {
    const callback = args[tail];
    args[tail] = function (...reply) { record(); return callback.apply(this, reply); };
    return originalQuery.apply(this, args);
  }
  const query = originalQuery.apply(this, args);
  if (typeof query?.then === 'function') void query.then(record, record);
  return query;
};
const db = drizzle(pool, {
  logger: {
    logQuery(query, params) {
      if (capture) capture.push({ query, params });
    },
  },
});

function stat(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const nearest = q => Math.round(sorted[Math.ceil(q * sorted.length) - 1] * 10) / 10;
  return { n: sorted.length, p50: nearest(0.5), p95: nearest(0.95), max: nearest(1) };
}

async function seedRounds({ conversationId, agentId, runtimeId, prefix, first, last, seqOffset, epoch }) {
  if (last < first) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      INSERT INTO message(id, conversation_id, conversation_seq, author_kind, agent_id, role, content_type, content, status, created_at)
      SELECT $1 || side.tag || n, $2, $3::int + 2*n + side.shift, side.author,
        CASE WHEN side.role = 'assistant' THEN $4 ELSE NULL END,
        side.role, 'text', side.text, 'complete', now()
      FROM generate_series($5::int, $6::int) n
      CROSS JOIN (VALUES ('-u-', -1, 'user', 'user', 'fixture user'), ('-a-', 0, 'ai', 'assistant', 'fixture reply'))
        side(tag, shift, author, role, text)
    `, [prefix, conversationId, seqOffset, agentId, first, last]);
    await client.query(`
      INSERT INTO generation(id, conversation_id, agent_id, runtime_config_id, runtime_snapshot, system_prompt_snapshot, status, created_at, finished_at)
      SELECT $1 || '-g-' || n, $2, $3, $4,
        jsonb_build_object('runtime_type', 'external', 'context_epoch_id',
          CASE WHEN $7::text = 'archive' THEN $7 || (n / 50)::text ELSE $7 END,
          'context_messages', jsonb_build_array(
            jsonb_build_object('messageId', $1 || '-u-' || n, 'sourceContent', 'fixture user', 'isTrigger', true),
            jsonb_build_object('messageId', $1 || '-a-' || n, 'sourceContent', 'fixture reply')
          ) || template.history,
          'memory_recall', jsonb_build_object('renderedReference', 'fixture reference', 'items', jsonb_build_array())),
        'fixture system', 'completed', '2026-01-01'::timestamptz + n * interval '1 second', '2026-02-01'::timestamptz
      FROM generate_series($5::int, $6::int) n
      CROSS JOIN (
        SELECT jsonb_agg(jsonb_build_object('messageId', 'prior-' || k, 'role', 'user', 'content', content)) AS history
        FROM (
          SELECT k, string_agg(md5((40000*k+x)::text), '' ORDER BY x) AS content
          FROM generate_series(1, 78) k CROSS JOIN generate_series(1, 56) x GROUP BY k
        ) parts
      ) template
    `, [prefix, conversationId, agentId, runtimeId, first, last, epoch]);
    await client.query(`
      INSERT INTO generation_message_link(id, generation_id, message_id, direction, seq_in_generation, is_trigger, role_snapshot, content_snapshot)
      SELECT $1 || '-l-' || n || '-' || old || side.tag, $1 || '-g-' || n, $1 || side.tag || old,
        CASE WHEN old = n AND side.role = 'assistant' THEN 'output' ELSE 'input' END,
        2*(n-old) + side.shift, old = n AND side.role = 'user', side.role, side.text
      FROM generate_series($2::int, $3::int) n
      CROSS JOIN LATERAL generate_series(greatest(1, n-39), n) old
      CROSS JOIN (VALUES ('-u-', 1, 'user', 'fixture user'), ('-a-', 2, 'assistant', 'fixture reply'))
        side(tag, shift, role, text)
    `, [prefix, first, last]);
    await client.query(`
      INSERT INTO generation_event(id, generation_id, seq, event_type, payload, created_at)
      SELECT $1 || '-e-' || n || '-' || ev, $1 || '-g-' || n, ev, 'text.delta',
        jsonb_build_object('delta', 'fixture'), now()
      FROM generate_series($2::int, $3::int) n CROSS JOIN generate_series(1, 28) ev
    `, [prefix, first, last]);
    await client.query(`
      INSERT INTO cc_generation_run(generation_id, conversation_id, session_mode, requested_session_id,
        captured_session_id, config_hash, status, last_seen_at, created_at, updated_at)
      SELECT $1 || '-g-' || n, $2, 'resume', session.id, session.id,
        'fixture', 'completed', now(), now(), now() FROM generate_series($3::int, $4::int) n
      CROSS JOIN LATERAL (SELECT CASE WHEN $1='current' THEN 'fixture-session' ELSE $1 || '-s-' || (n / 50) END AS id) session
    `, [prefix, conversationId, first, last]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function flattenPlan(plan) {
  const { Plans: children, ...node } = plan;
  const keys = ['Node Type', 'Relation Name', 'Index Name', 'Actual Rows', 'Actual Loops',
    'Rows Removed by Filter', 'Index Cond', 'Filter', 'Shared Hit Blocks', 'Shared Read Blocks'];
  return [Object.fromEntries(keys.filter(k => k in node).map(k => [k, node[k]])),
    ...(children ?? []).flatMap(flattenPlan)];
}

async function inspectPlans(queries) {
  const matchers = {
    reading: q => q.includes('active_reading_candidates') || (q.includes("'planned','running'") && q.includes('sharedConversation') && q.includes('cc_generation_run r')),
    history: q => q.includes('jsonb_to_record') && q.includes('context_messages') && q.includes('generation_message_link'),
    legacy: q => q.includes('memory_recall_epoch_delivery_v1 d') && q.includes('renderedReference'),
  };
  const result = {};
  for (const [name, predicate] of Object.entries(matchers)) {
    const entry = queries.find(({ query }) => predicate(query));
    assert.ok(entry, `missing ${name} query`);
    const { rows } = await pool.query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + entry.query, entry.params);
    const explain = rows[0]['QUERY PLAN'][0];
    result[name] = { executionMs: explain['Execution Time'], plan: flattenPlan(explain.Plan) };
  }
  return result;
}

try {
  assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name, 'yanlan_latency_bench_test');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM conversation')).rows[0].n, 0,
    'benchmark requires a fresh synthetic database');
  const user = await new UserAccountRepository(db).create({ username: 'synthetic-perf', passwordHash: 'fixture' });
  const token = (await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {})).token;
  const agent = await new ActorRepository(db).create({ slug: 'synthetic-perf', name: 'Synthetic perf assistant' });
  await new AgentProfileRepository(db).upsert({ agentId: agent.id, systemPrompt: 'Fixture assistant.',
    userManaged: { configuration_state: 'ready' } });
  const external = await new ExternalRuntimeConfigRepository(db).create({
    name: 'synthetic-worker', baseUrl: 'http://fixture.invalid', authTokenRef: 'fixture',
  });
  const runtime = await new RuntimeConfigRepository(db).create({
    agentId: agent.id, runtimeType: 'external', externalRuntimeConfigId: external.id,
    model: 'claude-sonnet-4-6', params: { adapter: 'claude-code' },
    capabilities: { tools: true, context_window_mode: 'manual', context_window_tokens: 200000 },
  });
  const memory = new ManagedMemoryService(db);
  await memory.saveSettings(agent.id, { memory: 'managed', tools: {} });
  await memory.mutate(agent.id, 'create', {
    section: 'DAILY', title: 'Synthetic reference', content: 'Fictional notes for the memory fixture.',
    keywords: ['synthetic'], read_policy: 'RECALL',
  }, 'user:fixture');
  const conv = await new ConversationRepository(db).create({ agentId: agent.id, title: 'Synthetic latency test' });
  const seed = { conversationId: conv.id, agentId: agent.id, runtimeId: runtime.id };
  const config = loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', YANLAN_READING_ENABLED: 'true',
    YANLAN_ATTACHMENT_DIR: temp, AVATAR_DATA_DIR: join(temp, 'avatars') });
  const opts = { logger: false, db, config,
    secretStore: new InMemorySecretStore(Buffer.alloc(32, 9).toString('base64')),
    generationExecutor: () => undefined };
  baseline = buildBaseline?.(opts);
  candidate = buildCandidate(opts);
  await baseline?.ready();
  await candidate.ready();
  await seedRounds({ ...seed, prefix: 'base', first: 1, last: 15, seqOffset: 0, epoch: 'basis' });
  const basis = Array.from({ length: 15 }, (_, i) => 'base-g-' + (i + 1));
  await pool.query(`
    INSERT INTO context_epoch_v1(id, conversation_id, ordinal, boundary_user_seq, basis_generation_ids, basis_message_ids, task_id)
    VALUES('current-epoch', $1, 1, 20000, $2::jsonb, '[]'::jsonb, 'fixture')
  `, [conv.id, JSON.stringify(basis)]);
  await pool.query("UPDATE conversation SET current_epoch_id='current-epoch' WHERE id=$1", [conv.id]);
  await pool.query("INSERT INTO cc_session_binding(conversation_id, cc_session_id, config_hash, status, last_seen_at, created_at, updated_at, context_epoch_id) VALUES ($1, 'fixture-session', 'fixture', 'idle', now(), now(), now(), 'current-epoch')", [conv.id]);
  // The active binding moves to the frozen plan on each create. Restore its
  // starting state without touching the archived fixture corpus.
  let configHash = 'fixture';
  const resetBinding = () => pool.query(`UPDATE cc_session_binding SET cc_session_id='fixture-session', config_hash=$2,
    active_generation_id=NULL, status='idle' WHERE conversation_id=$1`, [conv.id, configHash]);

  let archive = 0, counter = 0, currentSeeded = 0;
  async function sample(app, currentSize, withQueries = false) {
    const headers = { cookie: 'yanlan_session=' + token };
    const message = await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/messages`,
      headers, payload: { content: 'synthetic trigger ' + ++counter } });
    assert.equal(message.statusCode, 201, message.body);
    const id = message.json().message.id;
    if (withQueries) {
      capture = [];
      queriesByTime = [];
    }
    const cpuStart = process.cpuUsage();
    const start = performance.now();
    const reply = await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/generations`,
      headers, payload: { message_ids: [id] } });
    const elapsed = performance.now() - start;
    const cpu = process.cpuUsage(cpuStart);
    const queries = capture;
    const slowQueries = queriesByTime?.sort((a, b) => b.ms - a.ms).slice(0, 8);
    capture = undefined;
    queriesByTime = undefined;
    assert.equal(reply.statusCode, 202, reply.body);
    const generation = reply.json().generation;
    if (configHash === 'fixture') {
      configHash = (await pool.query('SELECT config_hash FROM cc_generation_run WHERE generation_id=$1',
        [generation.generation_id])).rows[0].config_hash;
    } else {
      assert.equal(generation.runtime_snapshot.cc.mode, 'resume');
    }
    assert.equal(generation.context.message_count, (currentSize + basis.length)*2 + 1);
    if (queries) {
      // Plans inspect the conversation after removing this sample's newly active run.
      await pool.query('DELETE FROM generation WHERE id = $1', [generation.generation_id]);
      await resetBinding();
      const plans = await inspectPlans(queries);
      await pool.query('DELETE FROM message WHERE id = $1', [id]);
      return { elapsed, cpu: (cpu.user + cpu.system) / 1000, plans, slowQueries };
    }
    await pool.query('DELETE FROM generation WHERE id = $1', [generation.generation_id]);
    await resetBinding();
    await pool.query('DELETE FROM message WHERE id = $1', [id]);
    return { elapsed, cpu: (cpu.user + cpu.system) / 1000 };
  }

  for (const archiveSize of archiveSizes) {
    for (let first = archive + 1; first <= archiveSize; first += 500) {
      await seedRounds({ ...seed, prefix: 'archive', first, last: Math.min(first + 499, archiveSize),
        seqOffset: 50, epoch: 'archive' });
    }
    archive = archiveSize;
    for (const current of currentSizes) {
      if (currentSeeded > current) {
        const removed = Array.from({ length: currentSeeded - current }, (_, i) => i + current + 1);
        await pool.query("DELETE FROM generation WHERE id IN (SELECT 'current-g-' || n FROM unnest($1::int[]) n)", [removed]);
        await pool.query("DELETE FROM message WHERE id IN (SELECT 'current-u-' || n FROM unnest($1::int[]) n UNION ALL SELECT 'current-a-' || n FROM unnest($1::int[]) n)", [removed]);
        currentSeeded = current;
      }
      await seedRounds({ ...seed, prefix: 'current', first: currentSeeded + 1, last: current,
        seqOffset: 20000, epoch: 'current-epoch' });
      currentSeeded = current;
      await pool.query('ANALYZE generation; ANALYZE generation_message_link; ANALYZE message; ANALYZE cc_generation_run');
      const samples = { baseline: [], candidate: [] };
      const cold = {};
      const pipelineOrder = (archiveSizes.indexOf(archive) + currentSizes.indexOf(current)) % 2;
      for (let i = 0; i <= sampleCount; i++) {
        const keys = candidateOnly ? ['candidate'] :
          (i + pipelineOrder) % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate'];
        for (const key of keys) {
          const result = await sample(key === 'baseline' ? baseline : candidate, current, i === sampleCount);
          if (i === 0) cold[key] = result.elapsed;
          else samples[key].push(result);
        }
      }
      console.log(JSON.stringify({ archive, current, firstAfterAnalyzeMs: cold, rssMiB: process.memoryUsage().rss / 1048576,
        ...(!candidateOnly ? {
          baseline: { latency: stat(samples.baseline.map(s => s.elapsed)), cpu: stat(samples.baseline.map(s => s.cpu)),
            plans: samples.baseline.at(-1).plans, slowQueries: samples.baseline.at(-1).slowQueries },
        } : {}),
        candidate: { latency: stat(samples.candidate.map(s => s.elapsed)), cpu: stat(samples.candidate.map(s => s.cpu)),
          plans: samples.candidate.at(-1).plans, slowQueries: samples.candidate.at(-1).slowQueries },
      }));
    }
  }
  const { rows } = await pool.query(`
    SELECT count(*)::int AS generations, min(pg_column_size(runtime_snapshot)) AS snapshot_min_bytes,
      max(pg_column_size(runtime_snapshot)) AS snapshot_max_bytes FROM generation
  `);
  console.log(JSON.stringify({ fixture: rows[0] }));
} finally {
  pg.Client.prototype.query = originalQuery;
  await baseline?.close();
  await candidate?.close();
  await pool.end();
  await rm(temp, { recursive: true, force: true });
}
