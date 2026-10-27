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
    window.resetsAt = nullableString(source.resetsAt ?? source.resets_at ?? source.reset_at);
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
  const direct = ['five_hour', 'seven_day', 'session', 'weekly_all', 'weekly_scoped', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_oauth_apps']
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
/** Only codes from this class may cross the quota diagnostic boundary. */
export class QuotaRequestError extends Error {
  constructor(readonly code:'usage_rate_limited'|'usage_upstream_error', message:string, readonly retryAfterMs?:number){super(message);}
}

/** Low-frequency, single-flight refresh with bounded stale fallback and retry/backoff gate. */
export class QuotaRefreshCoordinator {
  private readonly cache: QuotaLastGoodCache;
  private inFlight: Promise<QuotaSnapshot> | undefined;
  private visible: QuotaSnapshot | undefined;
  private lastAttemptAt = 0;
  private failures = 0;
  private nextAllowedAt = 0;

  constructor(
    private readonly load: (now?: Date) => Promise<QuotaSnapshot>,
    private readonly options: { ttlMs: number; maxStaleMs: number; backoffBaseMs?: number; backoffCapMs?: number },
  ) {
    if (options.ttlMs < 600_000) throw new RangeError('quota TTL must be at least 10 minutes');
    this.cache = new QuotaLastGoodCache(options.maxStaleMs);
  }

  /** Records passive stream-json quota in the same state chain used by refresh and /v1/quota. */
  observe(payload: unknown, now = new Date()): QuotaSnapshot {
    const snapshot = parseQuota(payload, now);
    // An "allowed" CLI event may have a reset time but no utilization. It is
    // not a quota measurement and must not mask the authenticated endpoint/last good data.
    const measured = snapshot.windows.some((w) =>
      (typeof w.usedPercentage === 'number' && w.usedPercentage >= 0 && w.usedPercentage <= 100)
      || (typeof w.limit === 'number' && w.limit > 0 && typeof w.remaining === 'number'));
    if (snapshot.supported && measured) {
      this.visible = this.cache.record(snapshot);
      this.lastAttemptAt = now.getTime();
      this.failures = 0;
      this.nextAllowedAt = 0;
    }
    return this.snapshot(now);
  }

  snapshot(now = new Date()): QuotaSnapshot {
    if (this.visible === undefined) {
      return { supported: false, available: false, stale: false, observedAt: now.toISOString(), windows: [], reason: 'not_observed' };
    }
    if (this.visible.supported && !this.visible.stale && now.getTime() - Date.parse(this.visible.observedAt) >= this.options.ttlMs) {
      this.visible = this.cache.fallback(now, 'ttl');
    }
    return structuredClone(this.visible);
  }

  refresh(now = new Date()): Promise<QuotaSnapshot> {
    if (this.inFlight !== undefined) return this.inFlight;
    const time = now.getTime();
    if (time < this.nextAllowedAt) {
      this.visible = this.cache.fallback(now, 'backoff');
      return Promise.resolve(structuredClone(this.visible));
    }
    if (this.failures === 0 && this.lastAttemptAt > 0 && time - this.lastAttemptAt < this.options.ttlMs) {
      return Promise.resolve(this.snapshot(now));
    }
    const pending = this.load(now).then((snapshot) => {
      this.failures = 0;
      this.nextAllowedAt = 0;
      this.lastAttemptAt = time;
      this.visible = snapshot.supported
        ? this.cache.record(snapshot)
        : this.cache.fallback(now, snapshot.reason ?? 'unsupported');
      return structuredClone(this.visible);
    }, (error: unknown) => {
      this.failures += 1;
      const retryAfterMs = typeof error === 'object' && error !== null && typeof (error as QuotaRefreshError).retryAfterMs === 'number'
        ? Math.max(0, (error as QuotaRefreshError).retryAfterMs!)
        : Math.min(this.options.backoffCapMs ?? 600_000, (this.options.backoffBaseMs ?? 1_000) * 2 ** (this.failures - 1));
      this.nextAllowedAt = time + retryAfterMs;
      this.visible = this.cache.fallback(now, error instanceof QuotaRequestError ? error.code : 'request_failed');
      return structuredClone(this.visible);
    }).finally(() => { if (this.inFlight === pending) this.inFlight = undefined; });
    this.inFlight = pending;
    return pending;
  }
}

export interface QuotaEndpointClientOptions {
  enabled: boolean;
  endpoint?: string;
  authorization?: string;
  authorizationProvider?: (now:Date)=>Promise<string|undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

/** Undocumented compatibility endpoint client. The feature flag is off by default and never affects chat health. */
export class QuotaEndpointClient {
  constructor(private readonly options: QuotaEndpointClientOptions) {}

  async load(now = new Date(), signal?: AbortSignal): Promise<QuotaSnapshot> {
    if (!this.options.enabled) return { supported: false, available: false, stale: false, observedAt: now.toISOString(), windows: [], reason: 'endpoint_disabled' };
    const authorization = this.options.authorizationProvider ? await this.options.authorizationProvider(now) : this.options.authorization;
    if (this.options.endpoint === undefined || authorization === undefined) {
      return { supported: false, available: false, stale: false, observedAt: now.toISOString(), windows: [], reason: this.options.authorizationProvider ? 'quota_reauthentication_required' : 'endpoint_unconfigured' };
    }
    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', abortFromCaller, { once: true });
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 5_000);
    try {
      const response = await (this.options.fetchImpl ?? fetch)(this.options.endpoint, {
        headers: { Authorization: `Bearer ${authorization}`, Accept: 'application/json', 'anthropic-beta': 'oauth-2025-04-20' }, redirect: 'error', signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        return { supported: false, available: false, stale: false, observedAt: now.toISOString(), windows: [], reason: 'usage_unauthorized' };
      }
      if (response.status === 429) {
        throw new QuotaRequestError('usage_rate_limited','quota rate limited',parseRetryAfter(response.headers.get('retry-after'), now));
      }
      if (!response.ok) throw new QuotaRequestError('usage_upstream_error','quota endpoint failed');
      const bytes = await readBoundedBody(response, this.options.maxResponseBytes ?? 256 * 1024, controller);
      return parseQuota(JSON.parse(new TextDecoder().decode(bytes)) as unknown, now);
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error('quota response invalid');
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromCaller);
    }
  }
}

async function readBoundedBody(response: Response, maxBytes: number, controller: AbortController): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('invalid quota response limit');
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      controller.abort();
      throw new Error('quota response too large');
    }
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        controller.abort();
        throw new Error('quota response too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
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
