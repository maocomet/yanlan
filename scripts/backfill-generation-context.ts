import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import pg from 'pg';

/** The UPDATE fires the same projection trigger as a write from either backend version. */
export async function backfillGenerationContextBatch(pool: pg.Pool, limit: number): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 128) throw new Error('Batch size must be 1–128');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '250ms'");
    await client.query("SET LOCAL statement_timeout = '4s'");
    const { rowCount } = await client.query(`
      WITH batch AS MATERIALIZED (
        SELECT id FROM public.generation WHERE NOT context_indexed
        ORDER BY id LIMIT $1 FOR NO KEY UPDATE SKIP LOCKED
      )
      UPDATE public.generation AS g SET context_indexed = true
      FROM batch WHERE g.id = batch.id AND NOT g.context_indexed
    `, [limit]);
    await client.query('COMMIT');
    return rowCount ?? 0;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const batchSize = Number(process.env.CONTEXT_BACKFILL_BATCH_SIZE ?? 24);
  const batchLimit = Number(process.env.CONTEXT_BACKFILL_MAX_BATCHES ?? 40);
  if (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > 1000) {
    throw new Error('Batch count must be 1–1000');
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, statement_timeout: 4000 });
  let changed = 0;
  try {
    for (let i = 0; i < batchLimit; i++) {
      const count = await backfillGenerationContextBatch(pool, batchSize);
      changed += count;
      if (!count) break;
      await setTimeout(100);
    }
    const { rows } = await pool.query<{ remaining: number }>(
      'SELECT count(*)::int AS remaining FROM public.generation WHERE NOT context_indexed',
    );
    console.log(JSON.stringify({ indexed: changed, remaining: rows[0]?.remaining }));
    if (rows[0]?.remaining !== 0) process.exitCode = 2;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error: unknown) => {
    // Do not log the connection string, SQL arguments or database error detail.
    console.error('Generation context backfill failed', (error as { code?: string })?.code ?? 'configuration');
    process.exitCode = 1;
  });
}
