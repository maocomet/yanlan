import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import {
  createTestDb,
  resolveTestDatabaseUrl,
  type TestDb,
} from './helpers/test-db.js';
import { UsageService } from '../src/usage/service.js';
import { sql } from 'drizzle-orm';
import Fastify from 'fastify';
import { registerUsageRoutes } from '../src/routes/usage.js';
const url = resolveTestDatabaseUrl();
describe('foreground usage (isolated database)', () => {
  let t: TestDb;
  let now = Date.parse('2026-10-17T00:00:10Z');
  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
    now = Date.parse('2026-10-17T00:00:10Z');
    await t.db.execute(
      sql`INSERT INTO user_account(id,username,password_hash,created_at,updated_at) VALUES('u','fictional','not-a-real-hash',now(),now())`,
    );
  });
  afterAll(async () => {
    await t.pool.end();
  });
  it('unions duplicate, overlapping and concurrent tabs across UTC midnight', async () => {
    const s = new UsageService(t.db, () => now),
      end = now / 1000;
    await Promise.all([
      s.record('u', end - 30, end),
      s.record('u', end - 30, end),
      s.record('u', end - 20, end),
    ]);
    expect((await s.today('u', 'UTC')).seconds).toBe(10);
    expect((await s.today('u', 'Asia/Shanghai')).seconds).toBe(30);
    expect((await s.today('missing', 'UTC')).seconds).toBe(0);
    expect(
      (await t.pool.query('select count(*)::int as n from user_usage_daily'))
        .rows[0].n,
    ).toBe(2);
  });
  it('persists across service instances; validates timezone and interval bounds', async () => {
    const s = new UsageService(t.db, () => now);
    await s.record('u', now / 1000 - 5, now / 1000);
    expect(
      (await new UsageService(t.db, () => now).today('u', 'UTC')).seconds,
    ).toBe(5);
    await expect(s.record('u', now / 1000 - 100, now / 1000)).rejects.toThrow();
    await expect(s.record('u', now / 1000, now / 1000 + 15)).rejects.toThrow();
    await expect(s.today('u', 'invalid-zone')).rejects.toThrow();
  });
  it('uses local days including DST, without resetting stored history', async () => {
    now = Date.parse('2026-10-25T01:30:00Z');
    const s = new UsageService(t.db, () => now);
    await s.record('u', now / 1000 - 30, now / 1000);
    expect((await s.today('u', 'Europe/Berlin')).seconds).toBe(30);
    now = Date.parse('2026-10-26T01:30:00Z');
    expect((await s.today('u', 'Europe/Berlin')).seconds).toBe(0);
    expect(
      (await t.pool.query('select count(*)::int as n from user_usage_daily'))
        .rows[0].n,
    ).toBe(1);
  });
  it('rejects anonymous requests and forged user identity', async () => {
    const app = Fastify({
      ajv: { customOptions: { removeAdditional: false } },
    });
    registerUsageRoutes(app, new UsageService(t.db, () => now));
    const anonymous = await app.inject({ url: '/api/v1/me/usage/today' });
    expect(anonymous.statusCode).not.toBe(200);
    const forged = await app.inject({
      url: '/api/v1/me/usage/heartbeat',
      method: 'POST',
      payload: {
        user_id: 'u',
        started_at: now / 1000 - 5,
        ended_at: now / 1000,
      },
    });
    expect(forged.statusCode).toBe(400);
    await app.close();
  });
});
