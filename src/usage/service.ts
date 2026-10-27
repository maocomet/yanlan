import { sql } from 'drizzle-orm';
import type { Database } from '../db/db.js';
import { AppError } from '../errors/AppError.js';

/** Union of foreground activity intervals, not a sum of browser counters. */
export class UsageService {
  constructor(
    private readonly db: Database,
    private readonly now = () => Date.now(),
  ) {}
  async record(userId: string, start: number, end: number): Promise<void> {
    const now = Math.floor(this.now() / 1000);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      end <= start ||
      end - start > 45 ||
      start < now - 90 ||
      end > now + 5
    ) {
      throw new AppError('validation_error', {
        message: 'invalid foreground usage interval',
      });
    }
    end = Math.min(end, now);
    if (end <= start) return;
    await this.db.transaction(async (tx) => {
      for (let cursor = start; cursor < end; ) {
        const day = new Date(cursor * 1000).toISOString().slice(0, 10);
        const next = Math.min(end, (Math.floor(cursor / 86400) + 1) * 86400);
        await tx.execute(sql`INSERT INTO user_usage_daily(user_id,utc_day,active_seconds)
          VALUES(${userId},${day}::date,int8multirange(int8range(${cursor}::bigint,${next}::bigint,'[)')))
          ON CONFLICT(user_id,utc_day) DO UPDATE SET active_seconds=user_usage_daily.active_seconds+excluded.active_seconds`);
        cursor = next;
      }
    });
  }
  async today(userId: string, timezone: string) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone }).format();
    } catch {
      throw new AppError('validation_error', {
        message: 'invalid IANA timezone',
      });
    }
    const now = new Date(this.now()).toISOString();
    const result = await this.db.execute(sql`
      WITH bounds AS (SELECT
        extract(epoch FROM (date_trunc('day',${now}::timestamptz AT TIME ZONE ${timezone}) AT TIME ZONE ${timezone}))::bigint AS start,
        extract(epoch FROM ((date_trunc('day',${now}::timestamptz AT TIME ZONE ${timezone})+interval '1 day') AT TIME ZONE ${timezone}))::bigint AS finish)
      SELECT COALESCE(sum(upper(r)-lower(r)),0)::integer AS seconds
      FROM user_usage_daily d CROSS JOIN bounds b
      CROSS JOIN LATERAL unnest(d.active_seconds * int8multirange(int8range(b.start,b.finish,'[)'))) r
      WHERE d.user_id=${userId} AND d.utc_day BETWEEN to_timestamp(b.start)::date-1 AND to_timestamp(b.finish)::date+1`);
    return {
      seconds: Number(result.rows[0]?.seconds ?? 0),
      timezone,
      measured_at: now,
      policy: 'foreground-active-5m',
    };
  }
}
