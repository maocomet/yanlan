import { describe, expect, it, vi } from 'vitest';
import { parseQuota, QuotaEndpointClient, QuotaLastGoodCache, QuotaRefreshCoordinator } from '../src/cc-worker/index.js';
it.each([[429,'usage_rate_limited'],[503,'usage_upstream_error']])('preserves safe quota failure category for HTTP %s without upstream secrets',async(status,reason)=>{
 const fetchImpl=vi.fn(async()=>new Response('private upstream credentials must not escape',{status,headers:{'Retry-After':'60'}}));
 const client=new QuotaEndpointClient({enabled:true,endpoint:'https://fixture.invalid/usage',authorization:'private-fiction-only',fetchImpl});
 const coordinator=new QuotaRefreshCoordinator(()=>client.load(),{ttlMs:600000,maxStaleMs:86400000});
 const now=new Date();const snapshot=await coordinator.refresh(now);
 expect(snapshot).toMatchObject({supported:false,reason,windows:[]});
 expect(JSON.stringify(snapshot)).not.toContain('private');
 await coordinator.refresh(new Date(now.getTime()+100));expect(fetchImpl).toHaveBeenCalledTimes(1);
});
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
      expect.objectContaining({ kind: 'five_hour', usedPercentage: 35, remainingPercentage: 65, resetsAt: '2026-08-25T05:00:00Z' }),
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
    expect(parseQuota(null)).toMatchObject({ supported: false, reason: 'invalid_payload' });
    expect(parseQuota({ windows: [null, { kind: 'future', new_field: true }] })).toMatchObject({
      supported: true, windows: [{ kind: 'future', new_field: true }],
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
    await expect(coordinator.refresh(new Date('2026-08-25T00:01:00Z'))).resolves.toMatchObject({ stale: false, windows: [{ kind: 'monthly' }] });
    expect(load).toHaveBeenCalledTimes(1);

    const error = Object.assign(new Error('429'), { retryAfterMs: 30_000 });
    const failing = new QuotaRefreshCoordinator(vi.fn(async () => { throw error; }), { ttlMs: 600_000, maxStaleMs: 3_600_000 });
    await expect(failing.refresh(new Date('2026-08-25T00:00:00Z'))).resolves.toMatchObject({ supported: false, reason: 'request_failed' });
    await expect(failing.refresh(new Date('2026-08-25T00:00:10Z'))).resolves.toMatchObject({ supported: false, reason: 'backoff' });
    await expect(failing.refresh(new Date('2026-08-25T00:00:31Z'))).resolves.toMatchObject({ supported: false, reason: 'request_failed' });
    await expect(failing.refresh(new Date('2026-08-25T00:00:32Z'))).resolves.toMatchObject({ supported: false, reason: 'backoff' });
  });

  it('passively records stream fields in the shared coordinator without inventing utilization', () => {
    const quota = new QuotaRefreshCoordinator(async () => parseQuota({ supported: false }), { ttlMs: 600_000, maxStaleMs: 3_600_000 });
    expect(quota.snapshot()).toMatchObject({ supported: false, available: false, reason: 'not_observed', windows: [] });
    quota.observe({ windows: [{ kind: 'monthly_agent_sdk', used_percentage: 42 }] }, new Date('2026-08-25T00:00:00Z'));
    expect(quota.snapshot(new Date('2026-08-25T00:01:00Z'))).toMatchObject({ supported: true, available: true, windows: [{ kind: 'monthly_agent_sdk', usedPercentage: 42 }] });
  });

  it('keeps the undocumented endpoint off by default and distinguishes 401/403 from chat availability', async () => {
    const disabledFetch = vi.fn();
    await expect(new QuotaEndpointClient({ enabled: false, fetchImpl: disabledFetch }).load()).resolves.toMatchObject({ reason: 'endpoint_disabled' });
    expect(disabledFetch).not.toHaveBeenCalled();
    for (const status of [401, 403]) {
      const client = new QuotaEndpointClient({ enabled: true, endpoint: 'https://fixture.invalid/usage', authorization: 'fake-oauth-not-real', fetchImpl: vi.fn(async () => new Response('', { status })) });
      await expect(client.load()).resolves.toMatchObject({ supported: false, available: false, reason: 'usage_unauthorized' });
    }
  });

  it('normalizes endpoint success and handles 429/500/timeout without exposing authorization', async () => {
    const success = new QuotaEndpointClient({ enabled: true, endpoint: 'https://fixture.invalid/usage', authorization: 'fake-oauth-not-real', fetchImpl: vi.fn(async () => new Response(JSON.stringify({ limits: [{ type: 'future_window', used_percentage: 7 }] }), { status: 200 })) });
    await expect(success.load(new Date('2026-08-25T00:00:00Z'))).resolves.toMatchObject({ supported: true, windows: [{ kind: 'future_window', usedPercentage: 7 }] });
    const limited = new QuotaEndpointClient({ enabled: true, endpoint: 'https://fixture.invalid/usage', authorization: 'fake-oauth-not-real', fetchImpl: vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '12' } })) });
    await expect(limited.load(new Date('2026-08-25T00:00:00Z'))).rejects.toMatchObject({ retryAfterMs: 12_000 });
    const failed = new QuotaEndpointClient({ enabled: true, endpoint: 'https://fixture.invalid/usage', authorization: 'fake-oauth-not-real', fetchImpl: vi.fn(async () => new Response('', { status: 500 })) });
    await expect(failed.load()).rejects.toThrow('quota endpoint failed');
    const timeout = new QuotaEndpointClient({ enabled: true, endpoint: 'https://fixture.invalid/usage', authorization: 'fake-oauth-not-real', timeoutMs: 5, fetchImpl: vi.fn(async (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))) as typeof fetch });
    await expect(timeout.load()).rejects.toThrow('aborted');
  });

  it('streams quota responses with a hard byte cap, including missing or false content-length', async () => {
    const secret = 'fake-oauth-never-output';
    const stream = (chunks: string[], headers?: HeadersInit, onCancel?: () => void): Response => new Response(new ReadableStream<Uint8Array>({
      start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); },
      cancel() { onCancel?.(); },
    }), { status: 200, headers });
    const options = { enabled: true, endpoint: 'https://fixture.invalid/usage', authorization: secret, maxResponseBytes: 32 };

    let cancelled = false;
    let chunk = 0;
    const unboundedBody = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new TextEncoder().encode(chunk++ === 0 ? '{"windows":[' : '"'.repeat(40))); },
      cancel() { cancelled = true; },
    });
    const unbounded = new QuotaEndpointClient({ ...options, fetchImpl: vi.fn(async () => new Response(unboundedBody, { status: 200 })) });
    await expect(unbounded.load()).rejects.toThrow('quota response too large');
    expect(cancelled).toBe(true);

    const falseSmallLength = new QuotaEndpointClient({ ...options, fetchImpl: vi.fn(async () => stream(['x'.repeat(33)], { 'Content-Length': '1' })) });
    await expect(falseSmallLength.load()).rejects.toThrow('quota response too large');
    const falseLargeLength = new QuotaEndpointClient({ ...options, fetchImpl: vi.fn(async () => stream(['{}'], { 'Content-Length': '999' })) });
    await expect(falseLargeLength.load()).rejects.toThrow('quota response too large');

    const body = JSON.stringify({ windows: [] });
    const exact = new QuotaEndpointClient({ ...options, maxResponseBytes: Buffer.byteLength(body), fetchImpl: vi.fn(async () => stream([body])) });
    await expect(exact.load()).resolves.toMatchObject({ supported: true, windows: [] });

    for (const client of [unbounded, falseSmallLength, falseLargeLength]) {
      try { await client.load(); } catch (error) {
        expect(String(error)).not.toContain(secret);
        expect(String(error)).not.toContain('windows');
      }
    }
  });

  it('preserves caller abort while streaming without exposing response data', async () => {
    const controller = new AbortController();
    const client = new QuotaEndpointClient({
      enabled: true, endpoint: 'https://fixture.invalid/usage', authorization: 'fake-oauth-never-output', timeoutMs: 5_000,
      fetchImpl: vi.fn(async (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })) as typeof fetch,
    });
    const pending = client.load(new Date(), controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow('aborted');
  });
});

it('quota read sends required beta header, rejects redirects, and never logs credentials', async () => {
  const fetchImpl = vi.fn(async () => Response.json({ five_hour:{utilization:17,resets_at:'2026-10-26T12:00:00Z'},seven_day:{utilization:39} }));
  const result=await new QuotaEndpointClient({enabled:true,endpoint:'https://fixture.invalid/usage',authorization:'fictional-only',fetchImpl}).load();
  expect(fetchImpl.mock.calls[0]).toEqual(['https://fixture.invalid/usage', expect.objectContaining({ redirect:'error',headers:expect.objectContaining({'anthropic-beta':'oauth-2025-04-20'}) })]);
  expect(result.windows[0]).toMatchObject({usedPercentage:17,resetsAt:'2026-10-26T12:00:00Z'});
  expect(JSON.stringify(result)).not.toContain('fictional-only');
});

it('status-only passive CLI events do not suppress a real endpoint read or overwrite last good utilization', async () => {
  const now=new Date('2026-10-26T12:00:00Z');
  const load=vi.fn(async()=>parseQuota({supported:false,reason:'usage_unauthorized'},now));
  const q=new QuotaRefreshCoordinator(load,{ttlMs:600000,maxStaleMs:3600000});
  q.observe({windows:[{kind:'five_hour',status:'allowed',resetsAt:'2026-10-26T15:00:00Z'}]},now);
  expect(q.snapshot(now)).toMatchObject({supported:false,reason:'not_observed'});
  await expect(q.refresh(now)).resolves.toMatchObject({supported:false,reason:'usage_unauthorized'});
  expect(load).toHaveBeenCalledOnce();
  q.observe({windows:[{kind:'five_hour',usedPercentage:23}]},now);
  q.observe({windows:[{kind:'five_hour',status:'allowed'}]},new Date(now.getTime()+1000));
  expect(q.snapshot(now)).toMatchObject({supported:true,windows:[{kind:'five_hour',usedPercentage:23}]});
});
