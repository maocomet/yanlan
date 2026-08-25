export interface QuotaWindow {
  id?: string;
  kind?: string;
  label?: string;
  limit?: number | null;
  remaining?: number | null;
  usedPercentage?: number | null;
  remainingPercentage?: number | null;
  resetsAt?: string | null;
  [key: string]: unknown;
}

export interface QuotaSnapshot {
  supported: boolean;
  available?: boolean;
  stale: boolean;
  observedAt: string;
  fetchedAt?: string;
  source?: string;
  windows: QuotaWindow[];
  extraUsage?: unknown;
  reason?: string;
}

export function parseQuota(payload: unknown, observedAt = new Date()): QuotaSnapshot {
  const stamp = observedAt.toISOString();
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { supported: false, stale: false, observedAt: stamp, windows: [], reason: 'invalid_payload' };
  }
  const record = payload as Record<string, unknown>;
  if (record.supported === false) {
    return { supported: false, stale: false, observedAt: stamp, windows: [], reason: stringOr(record.reason, 'unsupported') };
  }
  const candidates = Array.isArray(record.windows) ? record.windows : legacyQuotaWindows(record);
  if (candidates === undefined) {
    return { supported: false, stale: false, observedAt: stamp, fetchedAt: stamp, windows: [], reason: 'windows_unavailable' };
  }
  const windows = candidates.flatMap((value): QuotaWindow[] => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
    const source = value as Record<string, unknown>;
    const window: QuotaWindow = { ...source };
    if (source.id !== undefined && typeof source.id !== 'string') delete window.id;
    window.limit = nullableFinite(source.limit);
    window.remaining = nullableFinite(source.remaining);
    window.kind = nullableString(source.kind ?? source.id ?? source.type) ?? undefined;
    window.label = nullableString(source.label) ?? window.kind;
    window.usedPercentage = nullableFinite(source.usedPercentage ?? source.used_percentage ?? source.utilization);
    window.remainingPercentage = nullableFinite(source.remainingPercentage ?? source.remaining_percentage)
      ?? (window.usedPercentage === undefined || window.usedPercentage === null ? undefined : Math.max(0, 100 - window.usedPercentage));
    window.resetsAt = nullableString(source.resetsAt ?? source.reset_at);
    delete window.reset_at;
    return [window];
  });
  return {
    supported: true, available: windows.length > 0, stale: false, observedAt: stamp,
    fetchedAt: nullableString(record.fetched_at ?? record.fetchedAt) ?? stamp,
    source: nullableString(record.source) ?? undefined,
    windows,
    ...(record.extra_usage === undefined ? {} : { extraUsage: record.extra_usage }),
  };
}

/** Feature-flag compatibility shapes only; canonical consumers always receive generic windows[]. */
function legacyQuotaWindows(record: Record<string, unknown>): unknown[] | undefined {
  const direct = ['five_hour', 'seven_day', 'session', 'weekly_all', 'weekly_scoped']
    .flatMap((kind) => {
      const value = record[kind];
      return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? [{ kind, ...(value as Record<string, unknown>) }]
        : [];
    });
  const limits = Array.isArray(record.limits) ? record.limits : [];
  const combined = [...direct, ...limits];
  return combined.length > 0 ? combined : undefined;
}

export class QuotaLastGoodCache {
  private lastGood: QuotaSnapshot | undefined;

  constructor(private readonly maxStaleMs: number) {
    if (!Number.isSafeInteger(maxStaleMs) || maxStaleMs < 0) throw new RangeError('maxStaleMs must be non-negative');
  }

  record(snapshot: QuotaSnapshot): QuotaSnapshot {
    if (snapshot.supported && !snapshot.stale) this.lastGood = structuredClone(snapshot);
    return snapshot;
  }

  fallback(now = new Date(), reason = 'quota_unavailable'): QuotaSnapshot {
    if (this.lastGood !== undefined) {
      const age = now.getTime() - Date.parse(this.lastGood.observedAt);
      if (Number.isFinite(age) && age >= 0 && age <= this.maxStaleMs) {
        return { ...structuredClone(this.lastGood), stale: true, reason };
      }
    }
    return { supported: false, stale: false, observedAt: now.toISOString(), windows: [], reason };
  }
}

export interface QuotaRefreshError extends Error { retryAfterMs?: number }

/** Low-frequency, single-flight refresh with bounded stale fallback and retry/backoff gate. */
export class QuotaRefreshCoordinator {
  private readonly cache: QuotaLastGoodCache;
  private inFlight: Promise<QuotaSnapshot> | undefined;
  private lastSuccessAt = 0;
  private failures = 0;
  private nextAllowedAt = 0;

  constructor(
    private readonly load: () => Promise<QuotaSnapshot>,
    private readonly options: { ttlMs: number; maxStaleMs: number; backoffBaseMs?: number; backoffCapMs?: number },
  ) {
    if (options.ttlMs < 600_000) throw new RangeError('quota TTL must be at least 10 minutes');
    this.cache = new QuotaLastGoodCache(options.maxStaleMs);
  }

  refresh(now = new Date()): Promise<QuotaSnapshot> {
    if (this.inFlight !== undefined) return this.inFlight;
    const time = now.getTime();
    if (time < this.nextAllowedAt || (this.lastSuccessAt > 0 && time - this.lastSuccessAt < this.options.ttlMs)) {
      return Promise.resolve(this.cache.fallback(now, time < this.nextAllowedAt ? 'backoff' : 'ttl'));
    }
    const pending = this.load().then((snapshot) => {
      this.failures = 0;
      this.nextAllowedAt = 0;
      this.lastSuccessAt = time;
      return this.cache.record(snapshot);
    }, (error: unknown) => {
      this.failures += 1;
      const retryAfterMs = typeof error === 'object' && error !== null && typeof (error as QuotaRefreshError).retryAfterMs === 'number'
        ? Math.max(0, (error as QuotaRefreshError).retryAfterMs!)
        : Math.min(this.options.backoffCapMs ?? 600_000, (this.options.backoffBaseMs ?? 1_000) * 2 ** (this.failures - 1));
      this.nextAllowedAt = time + retryAfterMs;
      return this.cache.fallback(now, 'request_failed');
    }).finally(() => { if (this.inFlight === pending) this.inFlight = undefined; });
    this.inFlight = pending;
    return pending;
  }
}

/** Passive official stream-json observer. It never polls or sends a model request. */
export class StreamQuotaTracker {
  private snapshotValue: QuotaSnapshot | undefined;

  observe(payload: unknown, now = new Date()): QuotaSnapshot {
    const parsed = parseQuota(payload, now);
    this.snapshotValue = parsed;
    return structuredClone(parsed);
  }

  snapshot(now = new Date()): QuotaSnapshot {
    return this.snapshotValue === undefined
      ? { supported: false, available: false, stale: false, observedAt: now.toISOString(), windows: [], reason: 'not_observed' }
      : structuredClone(this.snapshotValue);
  }
}

export interface QuotaEndpointClientOptions {
  enabled: boolean;
  endpoint?: string;
  authorization?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

/** Undocumented compatibility endpoint client. The feature flag is off by default and never affects chat health. */
export class QuotaEndpointClient {
  constructor(private readonly options: QuotaEndpointClientOptions) {}

  async load(now = new Date()): Promise<QuotaSnapshot> {
    if (!this.options.enabled) return { supported: false, available: false, stale: false, observedAt: now.toISOString(), windows: [], reason: 'endpoint_disabled' };
    if (this.options.endpoint === undefined || this.options.authorization === undefined) {
      return { supported: false, available: false, stale: false, observedAt: now.toISOString(), windows: [], reason: 'endpoint_unconfigured' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 5_000);
    try {
      const response = await (this.options.fetchImpl ?? fetch)(this.options.endpoint, {
        headers: { Authorization: `Bearer ${this.options.authorization}`, Accept: 'application/json' }, signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        return { supported: false, available: false, stale: false, observedAt: now.toISOString(), windows: [], reason: 'usage_unauthorized' };
      }
      if (response.status === 429) {
        const error = new Error('quota rate limited') as QuotaRefreshError;
        error.retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), now);
        throw error;
      }
      if (!response.ok) throw new Error('quota endpoint failed');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > (this.options.maxResponseBytes ?? 256 * 1024)) throw new Error('quota response too large');
      return parseQuota(JSON.parse(new TextDecoder().decode(bytes)) as unknown, now);
    } finally { clearTimeout(timer); }
  }
}

function parseRetryAfter(value: string | null, now: Date): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now.getTime()) : undefined;
}

function nullableFinite(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}
