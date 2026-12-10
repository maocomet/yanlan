import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { backfillGenerationContextBatch } from '../scripts/backfill-generation-context.js';
import { deliveredEpochRecallIds, legacyEpochRecallQuery } from '../src/context/recall-epoch-ledger.js';
import { activeSharedReadingQuery } from '../src/reading/runner.js';
import {
  ActorRepository, ConversationRepository, GenerationMessageLinkRepository, GenerationRepository, MessageRepository,
} from '../src/repository/index.js';
import { generationHistoryCandidates } from '../src/repository/generation.js';
import { currentEpochHistory, epochTriggerIds } from '../src/rotation/epoch.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url === undefined ? describe.skip : describe;

runIfDb('long-chat context index', () => {
  let t: TestDb, agent: string, conversation: string;
  const snapshot = { runtime_type: 'external', context_epoch_id: 'fixture-epoch' };
  const buildGeneration = (id: string, runtimeSnapshot: unknown, status = 'completed') =>
    new GenerationRepository(t.db).create({
      id, conversationId: conversation, agentId: agent, status, runtimeSnapshot, systemPromptSnapshot: 'fixture',
    });

  beforeAll(async () => { t = await createTestDb(url!); });
  afterAll(async () => { await t?.pool.end(); });
  beforeEach(async () => {
    await t.truncateAll();
    agent = (await new ActorRepository(t.db).create({ slug: 'fixture-latency', name: 'Fictional assistant' })).id;
    conversation = (await new ConversationRepository(t.db).create({ agentId: agent, title: 'Fixture' })).id;
  });

  async function setEpoch(basis: string[] = []) {
    await t.db.execute(sql`
      INSERT INTO context_epoch_v1(id, conversation_id, ordinal, boundary_user_seq, basis_generation_ids,
        basis_message_ids, task_id)
      VALUES('fixture-epoch', ${conversation}, 1, 10, ${JSON.stringify(basis)}::jsonb, '[]', 'fixture')
    `);
    await t.db.execute(sql`UPDATE conversation SET current_epoch_id='fixture-epoch' WHERE id=${conversation}`);
  }

  it('holds shared reading while either the Generation or its Claude run is active', async () => {
    const shared = { ...snapshot, reading: { sharedConversation: true }, context_messages: [{ content: 'x'.repeat(20000) }] };
    await buildGeneration('closed-reading', shared);
    await buildGeneration('busy-kiro-reading', { ...shared, runtime_type: 'kiro-cli' }, 'running');
    const active = () => t.db.execute(activeSharedReadingQuery(conversation));
    expect((await active()).rows).toEqual([{ id: 'busy-kiro-reading' }]);

    await t.db.execute(sql`UPDATE generation SET status='completed' WHERE id='busy-kiro-reading'`);
    expect((await active()).rows).toEqual([]);
    await t.db.execute(sql`
      INSERT INTO cc_generation_run(generation_id,conversation_id,session_mode,config_hash,status,last_seen_at,created_at,updated_at)
      VALUES('closed-reading',${conversation},'resume','fixture','running',now(),now(),now())
    `);
    expect((await active()).rows).toEqual([{ id: 'closed-reading' }]);

    await t.db.execute(sql`UPDATE cc_generation_run SET status='completed' WHERE generation_id='closed-reading'`);
    const plan = (await t.db.execute(sql`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) ${activeSharedReadingQuery(conversation)}`))
      .rows.map(row => row['QUERY PLAN']).join('\n');
    expect(plan).toContain('active_reading_candidates');
    expect(plan).toMatch(/CTE Scan on active_reading_candidates[\s\S]*actual rows=0 loops=1/);
    const payloadScan = plan.split('\n').findIndex(line => line.includes('runtime_snapshot'));
    expect(payloadScan).toBeGreaterThan(0);
    expect(plan.split('\n').slice(Math.max(0, payloadScan - 4), payloadScan).join('\n')).toContain('never executed');
    expect((await active()).rows).toEqual([]);
  });

  it('reads real trigger, retained synthetic and current synthetic candidates with an independent epoch index', async () => {
    await setEpoch(['retained-wakeup', 'retained-turn']);
    const messages = new MessageRepository(t.db);
    const links = new GenerationMessageLinkRepository(t.db);
    const user = async (id: string, conversationSeq: number) => messages.create({
      id, conversationId: conversation, conversationSeq, authorKind: 'user', role: 'user', content: id,
    });
    const output = await messages.create({
      id: 'wakeup-output', conversationId: conversation, conversationSeq: 12, authorKind: 'ai', role: 'assistant',
      content: 'fixture', status: 'complete',
    });
    const live = await user('live-user', 11);
    const archived = await user('old-user', 3);
    const basis = await user('retained-user', 9);
    const insertTrigger = (generationId: string, messageId: string) => links.create({
      generationId, messageId, direction: 'input', seqInGeneration: 1, isTrigger: true,
      roleSnapshot: 'user', contentSnapshot: messageId,
    });
    await buildGeneration('newer-real-trigger', { ...snapshot, context_epoch_id: 'old-epoch' });
    await insertTrigger('newer-real-trigger', live.id);
    await buildGeneration('old-turn', { ...snapshot, context_epoch_id: 'old-epoch' });
    await insertTrigger('old-turn', archived.id);
    await buildGeneration('retained-turn', { ...snapshot, context_epoch_id: 'old-epoch' });
    await insertTrigger('retained-turn', basis.id);
    await buildGeneration('retained-wakeup', { ...snapshot, context_epoch_id: 'old-epoch', wakeup: { runId: 'fixture-old' } });
    await links.create({ generationId: 'retained-wakeup', messageId: output.id, direction: 'output',
      seqInGeneration: 1, isTrigger: false, roleSnapshot: 'assistant', contentSnapshot: output.content });
    await buildGeneration('shared-current', { ...snapshot, reading: { sharedConversation: true } });
    await buildGeneration('shared-old', { ...snapshot, context_epoch_id: 'old-epoch', reading: { sharedConversation: true } });
    await buildGeneration('invisible-current-wakeup', { ...snapshot, wakeup: { runId: 'no-output' } });

    await t.db.execute(sql`
      INSERT INTO generation(id,conversation_id,agent_id,runtime_snapshot,system_prompt_snapshot,status,created_at)
      SELECT 'archived-fixture-'||n,${conversation},${agent},
        jsonb_build_object('runtime_type','external','context_epoch_id','old-epoch'), 'fixture','completed',now()
      FROM generate_series(1,2000) n
    `);
    await t.pool.query('ANALYZE generation; ANALYZE generation_message_link');
    const epoch = await currentEpochHistory(t.db, conversation);
    const ids = (await epochTriggerIds(t.db, conversation, epoch))!;
    expect(ids.sort()).toEqual([live.id, basis.id].sort());
    const candidateQuery = generationHistoryCandidates(conversation, ids, epoch);
    const candidates = (await t.db.execute<{ id: string }>(candidateQuery)).rows.map(r => r.id).sort();
    expect(candidates).toEqual(['invisible-current-wakeup', 'newer-real-trigger', 'retained-turn', 'retained-wakeup', 'shared-current']);

    const query = vi.spyOn(t.pool, 'query');
    let history;
    try {
      history = await new GenerationRepository(t.db).listHistoryByConversation(conversation, ids, epoch);
      const call = query.mock.calls.find(([entry]) => typeof entry === 'object' && 'text' in entry &&
        String(entry.text).includes('WITH candidates AS MATERIALIZED'));
      const config = call?.[0] as { text: string } | undefined;
      const params = call?.[1] as unknown[] | undefined;
      expect(config).toBeDefined();
      const { rows } = await t.pool.query('EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) ' + config!.text, params);
      const plan = rows.map(row => row['QUERY PLAN']).join('\n');
      expect(plan).toMatch(/CTE Scan on candidates[\s\S]*actual rows=5 loops=1/);
      expect(plan).toMatch(/Index Scan using generation_pkey[\s\S]*loops=5/);
      expect(plan).toContain('generation_context_synthetic_idx');
      expect(plan).toContain('generation_context_unindexed_idx');
    } finally {
      query.mockRestore();
    }
    expect(history?.map(r => r.id).sort()).toEqual(['newer-real-trigger', 'retained-turn', 'retained-wakeup', 'shared-current']);
  });

  it('keeps exact legacy and initial-epoch evidence through interrupted backfill and old writer updates', async () => {
    const recall = { renderedReference: 'fictional rendered memory', items: [] };
    await setEpoch();
    await t.db.transaction(async (db) => {
      await db.execute(sql`ALTER TABLE generation DISABLE TRIGGER generation_index_context_v1`);
      await db.execute(sql`
        INSERT INTO generation(id,conversation_id,agent_id,status,runtime_snapshot,system_prompt_snapshot,created_at) VALUES
          ('legacy-current',${conversation},${agent},'completed',${JSON.stringify({ ...snapshot, memory_recall: recall })}::jsonb,'fixture',now()),
          ('legacy-initial',${conversation},${agent},'completed',${JSON.stringify({ ...snapshot, context_epoch_id: null, memory_recall: recall })}::jsonb,'fixture',now())
      `);
      await db.execute(sql`ALTER TABLE generation ENABLE TRIGGER generation_index_context_v1`);
    });
    const scan = async (epoch: string) =>
      (await t.db.execute<{ id: string }>(legacyEpochRecallQuery(agent, conversation, epoch))).rows.map(r => r.id);
    const frozen = async () => (await t.db.execute(sql`
      SELECT id, md5(runtime_snapshot::text) AS hash FROM generation ORDER BY id
    `)).rows;
    const hashes = await frozen();
    expect(await scan(snapshot.context_epoch_id)).toEqual(['legacy-current']);
    expect(await scan('__initial__')).toEqual(['legacy-initial']);
    const locked = await t.pool.connect();
    try {
      await locked.query("BEGIN; SELECT id FROM generation WHERE id='legacy-current' FOR UPDATE");
      expect(await backfillGenerationContextBatch(t.pool, 2)).toBe(1);
      expect(await scan(snapshot.context_epoch_id)).toEqual(['legacy-current']);
    } finally {
      await locked.query('ROLLBACK');
      locked.release();
    }

    expect(await backfillGenerationContextBatch(t.pool, 2)).toBe(1);
    expect(await backfillGenerationContextBatch(t.pool, 2)).toBe(0);
    expect(await frozen()).toEqual(hashes);
    expect(await scan('__initial__')).toEqual(['legacy-initial']);
    expect(await scan(snapshot.context_epoch_id)).toEqual(['legacy-current']);
    expect(await deliveredEpochRecallIds(t.db, { agentId: agent, conversationId: conversation, epochId: 'other' })).toEqual(new Set());

    // A writer that only knows the original snapshot column continues to maintain
    // the index, including changes to mode, compaction and evidence presence.
    await t.db.execute(sql`
      UPDATE generation SET runtime_snapshot = ${JSON.stringify({
        ...snapshot, native_context_visibility: 'compacted-unverified', maintenance_task_id: null,
      })}::jsonb WHERE id = 'legacy-current'
    `);
    expect(await scan(snapshot.context_epoch_id)).toEqual([]);
    expect((await t.db.execute(sql`
      SELECT context_compacted, context_has_recall, context_is_maintenance
      FROM generation WHERE id='legacy-current'
    `)).rows).toEqual([{ context_compacted: true, context_has_recall: false, context_is_maintenance: true }]);
  });
});
