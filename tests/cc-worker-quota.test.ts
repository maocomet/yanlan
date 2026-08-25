import { describe, expect, it, vi } from 'vitest';
import { parseQuota, QuotaLastGoodCache, QuotaRefreshCoordinator } from '../src/cc-worker/index.js';
describe('CC quota windows', () => {
  it('parses generic windows without assuming 5h/7d buckets', () => {
    const snapshot = parseQuota({
      source: 'fixture', fetched_at: '2026-08-24T23:59:00Z', extra_usage: { enabled: false },
      windows: [
        { id: 'monthly-agent-sdk', limit: 100, remaining: 27, reset_at: '2026-09-01T00:00:00Z' },
        { id: 'custom-window', limit: null, remaining: null, vendor_field: 'kept' },
        'invalid',
      ],
    }, new Date('2026-08-25T00:00:00Z'));
    expect(snapshot).toMatchObject({ supported: true, available: true, source: 'fixture', fetchedAt: '2026-08-24T23:59:00Z', extraUsage: { enabled: false }, stale: false, windows: [
      { id: 'monthly-agent-sdk', kind: 'monthly-agent-sdk', limit: 100, remaining: 27, resetsAt: '2026-09-01T00:00:00Z' },
      { id: 'custom-window', kind: 'custom-window', limit: null, remaining: null, vendor_field: 'kept' },
    ] });
    expect(parseQuota({ windows: [] })).toMatchObject({ supported: true, available: false, windows: [] });
  });

  it('compatibly normalizes both historical endpoint shapes into generic windows', () => {
    const first = parseQuota({ five_hour: { utilization: 35, resets_at: '2026-08-25T05:00:00Z' }, seven_day: { utilization: 50 } });
    expect(first.windows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'five_hour', usedPercentage: 35, remainingPercentage: 65 }),
      expect.objectContaining({ kind: 'seven_day', usedPercentage: 50, remainingPercentage: 50 }),
    ]));
    const second = parseQuota({ limits: [{ type: 'monthly_agent_sdk', used_percentage: 12 }], session: { utilization: 20 }, weekly_all: { utilization: null } });
    expect(second.windows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'monthly_agent_sdk', usedPercentage: 12 }),
      expect.objectContaining({ kind: 'session', usedPercentage: 20 }),
      expect.objectContaining({ kind: 'weekly_all', usedPercentage: null }),
    ]));
  });

  it('reports unsupported payloads explicitly instead of inventing zero quota', () => {
    expect(parseQuota({ supported: false, reason: 'endpoint_disabled' })).toMatchObject({
      supported: false, stale: false, windows: [], reason: 'endpoint_disabled',
    });
    expect(parseQuota({ remaining: 5 })).toMatchObject({
      supported: false, reason: 'windows_unavailable', windows: [],
    });
  });

  it('returns a bounded stale last-good snapshot on later failure', () => {
    const cache = new QuotaLastGoodCache(60_000);
    cache.record(parseQuota({ windows: [{ id: 'any', remaining: 3 }] }, new Date('2026-08-25T00:00:00Z')));
    expect(cache.fallback(new Date('2026-08-25T00:00:30Z'), 'request_failed')).toMatchObject({
      supported: true,
      stale: true,
      reason: 'request_failed',
      windows: [{ id: 'any', remaining: 3 }],
    });
    expect(cache.fallback(new Date('2026-08-25T00:02:00Z'))).toMatchObject({
      supported: false,
      stale: false,
      reason: 'quota_unavailable',
    });
  });

  it('single-flights refresh, enforces 10-minute TTL, and honors retry-after/backoff without throwing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const load = vi.fn(async () => { await gate; return parseQuota({ windows: [{ kind: 'monthly' }] }, new Date('2026-08-25T00:00:00Z')); });
    const coordinator = new QuotaRefreshCoordinator(load, { ttlMs: 600_000, maxStaleMs: 3_600_000 });
    const one = coordinator.refresh(new Date('2026-08-25T00:00:00Z'));
    const two = coordinator.refresh(new Date('2026-08-25T00:00:00Z'));
    expect(one).toBe(two);
    release();
    await one;
    expect(load).toHaveBeenCalledTimes(1);
    await expect(coordinator.refresh(new Date('2026-08-25T00:01:00Z'))).resolves.toMatchObject({ stale: true, reason: 'ttl' });

    const error = Object.assign(new Error('429'), { retryAfterMs: 30_000 });
    const failing = new QuotaRefreshCoordinator(vi.fn(async () => { throw error; }), { ttlMs: 600_000, maxStaleMs: 3_600_000 });
    await expect(failing.refresh(new Date('2026-08-25T00:00:00Z'))).resolves.toMatchObject({ supported: false, reason: 'request_failed' });
    await expect(failing.refresh(new Date('2026-08-25T00:00:10Z'))).resolves.toMatchObject({ supported: false, reason: 'backoff' });
    await expect(failing.refresh(new Date('2026-08-25T00:00:31Z'))).resolves.toMatchObject({ supported: false, reason: 'request_failed' });
    await expect(failing.refresh(new Date('2026-08-25T00:00:32Z'))).resolves.toMatchObject({ supported: false, reason: 'backoff' });
  });
});
