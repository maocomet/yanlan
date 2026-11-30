import { createHash } from 'node:crypto';
import { and, eq, gt, lte, ne, sql } from 'drizzle-orm';
import type { Database } from '../db/db.js';
import { mcpOauthStateV1 } from '../db/schema/index.js';
import { AppError } from '../errors/AppError.js';
import type { SecretStore } from '../secret/SecretStore.js';
import type { OAuthClientMode, OAuthProviderProfile } from './oauth-config.js';

export type OAuthTokenEndpointAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

export type PendingAuthorization = {
  serverId: string;
  userKey: string;
  redirectUri: string;
  verifier: string;
  clientId: string;
  authMode: OAuthClientMode;
  providerProfile: OAuthProviderProfile;
  tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  issuer: string;
  resource: string;
  scope?: string;
  enabledAtStart: number;
  createdAt: number;
};

export type OAuthStateStatus = 'pending' | 'processing' | 'completed' | 'failed';

export type ConsumedStateInspection = {
  serverId: string;
  status: OAuthStateStatus;
  codeHash: string | null;
  consumedAt: Date | null;
  completedAt: Date | null;
  expiresAt: Date;
};

export type ConsumeStateResult =
  | { kind: 'claimed'; stateHash: string; pending: PendingAuthorization }
  | { kind: 'not_claimed'; stateHash: string; codeHash: string | null };

export interface McpOAuthStateStore {
  create(rawState: string, pending: PendingAuthorization, expiresAt: Date): Promise<void>;
  consume(rawState: string, rawCode?: string): Promise<ConsumeStateResult>;
  markCompleted(stateHash: string): Promise<void>;
  markFailed(stateHash: string): Promise<void>;
  inspectConsumed(stateHash: string): Promise<ConsumedStateInspection | undefined>;
  invalidateServer(serverId: string): Promise<void>;
}

const MAX_PENDING_STATES = 100;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeCodeHash(rawCode?: string): string | null {
  return typeof rawCode === 'string' && rawCode !== '' ? sha256Hex(rawCode) : null;
}

type InMemoryRecord = {
  pending: PendingAuthorization | null;
  serverId: string;
  status: OAuthStateStatus;
  codeHash: string | null;
  expiresAt: Date;
  consumedAt: Date | null;
  completedAt: Date | null;
};

/** In-memory state store used by unit tests when PostgreSQL is not wired. */
export class InMemoryMcpOAuthStateStore implements McpOAuthStateStore {
  private readonly records = new Map<string, InMemoryRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  async create(rawState: string, pending: PendingAuthorization, expiresAt: Date): Promise<void> {
    const nowMs = this.now();
    for (const [key, rec] of this.records) {
      if (rec.expiresAt.getTime() <= nowMs) {
        this.records.delete(key);
      }
    }
    let activeCount = 0;
    for (const rec of this.records.values()) {
      if (rec.status === 'pending' && rec.expiresAt.getTime() > nowMs && rec.serverId !== pending.serverId) {
        activeCount += 1;
      }
    }
    if (activeCount >= MAX_PENDING_STATES) {
      throw new AppError('rate_limit', { message: 'too many pending OAuth requests' });
    }
    await this.invalidateServer(pending.serverId);
    const stateHash = sha256Hex(rawState);
    this.records.set(stateHash, {
      pending: { ...pending },
      serverId: pending.serverId,
      status: 'pending',
      codeHash: null,
      expiresAt: new Date(expiresAt.getTime()),
      consumedAt: null,
      completedAt: null,
    });
  }

  async consume(rawState: string, rawCode?: string): Promise<ConsumeStateResult> {
    const stateHash = sha256Hex(rawState);
    const codeHash = normalizeCodeHash(rawCode);
    const nowMs = this.now();
    const rec = this.records.get(stateHash);
    if (
      rec === undefined ||
      rec.status !== 'pending' ||
      rec.consumedAt !== null ||
      rec.expiresAt.getTime() <= nowMs ||
      rec.pending === null
    ) {
      return { kind: 'not_claimed', stateHash, codeHash };
    }
    const pending = rec.pending;
    rec.pending = null;
    rec.status = 'processing';
    rec.consumedAt = new Date(nowMs);
    rec.codeHash = codeHash;
    return { kind: 'claimed', stateHash, pending };
  }

  async markCompleted(stateHash: string): Promise<void> {
    const rec = this.records.get(stateHash);
    if (rec && rec.status === 'processing') {
      rec.status = 'completed';
      rec.completedAt = new Date(this.now());
      rec.pending = null;
    }
  }

  async markFailed(stateHash: string): Promise<void> {
    const rec = this.records.get(stateHash);
    if (rec && rec.status === 'processing') {
      rec.status = 'failed';
      rec.pending = null;
    }
  }

  async inspectConsumed(stateHash: string): Promise<ConsumedStateInspection | undefined> {
    const rec = this.records.get(stateHash);
    if (!rec) return undefined;
    return {
      serverId: rec.serverId,
      status: rec.status,
      codeHash: rec.codeHash,
      consumedAt: rec.consumedAt,
      completedAt: rec.completedAt,
      expiresAt: rec.expiresAt,
    };
  }

  async invalidateServer(serverId: string): Promise<void> {
    for (const [key, rec] of this.records) {
      if (rec.serverId === serverId) {
        this.records.delete(key);
      }
    }
  }
}

/** Persistent PostgreSQL OAuth state store with SHA-256 hashes, encrypted verifier, and atomic CTE consume. */
export class PostgresMcpOAuthStateStore implements McpOAuthStateStore {
  constructor(
    private readonly db: Database,
    private readonly secrets: SecretStore,
    private readonly now: () => number = Date.now,
  ) {}

  async create(rawState: string, pending: PendingAuthorization, expiresAt: Date): Promise<void> {
    const nowDate = new Date(this.now());
    await this.db.delete(mcpOauthStateV1).where(lte(mcpOauthStateV1.expiresAt, nowDate));

    const activeRows = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(mcpOauthStateV1)
      .where(
        and(
          eq(mcpOauthStateV1.status, 'pending'),
          gt(mcpOauthStateV1.expiresAt, nowDate),
          ne(mcpOauthStateV1.serverId, pending.serverId),
        ),
      );
    if ((activeRows[0]?.count ?? 0) >= MAX_PENDING_STATES) {
      throw new AppError('rate_limit', { message: 'too many pending OAuth requests' });
    }

    const verifierCiphertext = await this.secrets.encrypt(pending.verifier);
    const stateHash = sha256Hex(rawState);

    await this.db.transaction(async (tx) => {
      await tx.delete(mcpOauthStateV1).where(eq(mcpOauthStateV1.serverId, pending.serverId));
      await tx.insert(mcpOauthStateV1).values({
        stateHash,
        serverId: pending.serverId,
        userKey: pending.userKey,
        redirectUri: pending.redirectUri,
        verifierCiphertext,
        clientId: pending.clientId,
        authMode: pending.authMode,
        providerProfile: pending.providerProfile,
        tokenEndpointAuthMethod: pending.tokenEndpointAuthMethod,
        tokenEndpoint: pending.tokenEndpoint,
        revocationEndpoint: pending.revocationEndpoint ?? null,
        issuer: pending.issuer,
        resource: pending.resource,
        scope: pending.scope ?? null,
        enabledAtStart: pending.enabledAtStart,
        status: 'pending',
        codeHash: null,
        expiresAt,
        consumedAt: null,
        completedAt: null,
        createdAt: new Date(pending.createdAt),
      });
    });
  }

  async consume(rawState: string, rawCode?: string): Promise<ConsumeStateResult> {
    const stateHash = sha256Hex(rawState);
    const codeHash = normalizeCodeHash(rawCode);
    const nowDate = new Date(this.now());

    const result = await this.db.execute(sql`
      WITH prev AS (
        SELECT state_hash, verifier_ciphertext
          FROM public.mcp_oauth_state_v1
         WHERE state_hash = ${stateHash}
           AND status = 'pending'
           AND consumed_at IS NULL
           AND expires_at > ${nowDate}
         FOR UPDATE
      )
      UPDATE public.mcp_oauth_state_v1 AS s
         SET status = 'processing',
             consumed_at = ${nowDate},
             code_hash = ${codeHash},
             verifier_ciphertext = NULL
        FROM prev
       WHERE s.state_hash = prev.state_hash
      RETURNING
        s.server_id,
        s.user_key,
        s.redirect_uri,
        prev.verifier_ciphertext AS consumed_verifier_ciphertext,
        s.client_id,
        s.auth_mode,
        s.provider_profile,
        s.token_endpoint_auth_method,
        s.token_endpoint,
        s.revocation_endpoint,
        s.issuer,
        s.resource,
        s.scope,
        s.enabled_at_start,
        s.created_at
    `);

    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (row === undefined) {
      return { kind: 'not_claimed', stateHash, codeHash };
    }

    const encryptedVerifier = row.consumed_verifier_ciphertext;
    if (typeof encryptedVerifier !== 'string' || encryptedVerifier === '') {
      await this.markFailed(stateHash);
      throw new AppError('forbidden', { message: 'OAuth state 无效、已使用或已过期' });
    }

    let verifier: string;
    try {
      verifier = await this.secrets.decrypt(encryptedVerifier);
    } catch {
      await this.markFailed(stateHash);
      throw new AppError('forbidden', { message: 'OAuth state 无效、已使用或已过期' });
    }

    return {
      kind: 'claimed',
      stateHash,
      pending: {
        serverId: String(row.server_id),
        userKey: String(row.user_key),
        redirectUri: String(row.redirect_uri),
        verifier,
        clientId: String(row.client_id),
        authMode: row.auth_mode as OAuthClientMode,
        providerProfile: row.provider_profile as OAuthProviderProfile,
        tokenEndpointAuthMethod: row.token_endpoint_auth_method as OAuthTokenEndpointAuthMethod,
        tokenEndpoint: String(row.token_endpoint),
        ...(typeof row.revocation_endpoint === 'string' && row.revocation_endpoint !== ''
          ? { revocationEndpoint: row.revocation_endpoint }
          : {}),
        issuer: String(row.issuer),
        resource: String(row.resource),
        ...(typeof row.scope === 'string' && row.scope !== '' ? { scope: row.scope } : {}),
        enabledAtStart: Number(row.enabled_at_start),
        createdAt: new Date(row.created_at as string | Date).getTime(),
      },
    };
  }

  async markCompleted(stateHash: string): Promise<void> {
    await this.db
      .update(mcpOauthStateV1)
      .set({
        status: 'completed',
        completedAt: new Date(this.now()),
        verifierCiphertext: null,
      })
      .where(and(eq(mcpOauthStateV1.stateHash, stateHash), eq(mcpOauthStateV1.status, 'processing')));
  }

  async markFailed(stateHash: string): Promise<void> {
    await this.db
      .update(mcpOauthStateV1)
      .set({
        status: 'failed',
        verifierCiphertext: null,
      })
      .where(and(eq(mcpOauthStateV1.stateHash, stateHash), eq(mcpOauthStateV1.status, 'processing')));
  }

  async inspectConsumed(stateHash: string): Promise<ConsumedStateInspection | undefined> {
    const rows = await this.db
      .select({
        serverId: mcpOauthStateV1.serverId,
        status: mcpOauthStateV1.status,
        codeHash: mcpOauthStateV1.codeHash,
        consumedAt: mcpOauthStateV1.consumedAt,
        completedAt: mcpOauthStateV1.completedAt,
        expiresAt: mcpOauthStateV1.expiresAt,
      })
      .from(mcpOauthStateV1)
      .where(eq(mcpOauthStateV1.stateHash, stateHash))
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    return {
      serverId: row.serverId,
      status: row.status as OAuthStateStatus,
      codeHash: row.codeHash ?? null,
      consumedAt: row.consumedAt ?? null,
      completedAt: row.completedAt ?? null,
      expiresAt: row.expiresAt,
    };
  }

  async invalidateServer(serverId: string): Promise<void> {
    await this.db.delete(mcpOauthStateV1).where(eq(mcpOauthStateV1.serverId, serverId));
  }
}
