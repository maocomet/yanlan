import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import type { Database, DbClient } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import {
  embed,
  EmbeddingError,
  validateVector,
  type EmbeddingSelection,
} from '../memory-retrieval/embedding.js';
import { normalizeProviderBaseUrl } from '../provider-endpoint-policy.js';
import { ProviderConnectionRepository, UserAccountRepository } from '../repository/index.js';
import { ProviderConnectionSecretService } from '../secret/provider-connection-secret.js';
import type { SecretStore } from '../secret/SecretStore.js';
import { ulid } from '../types/ulid.js';
import {
  buildStickerEmbeddingText,
  deriveStickerAliases,
  matchStickerCandidates,
  normalizeStickerName,
  type MatchableSticker,
} from './matcher.js';
import { validateAndSanitizeStickerUpload, type AllowedStickerType } from './mime.js';
import {
  buildMessageStickerSegments,
  hasAnyStickerHint,
  hasStickerTokenPrefix,
  MAX_STICKER_NAME_CHARS,
  parseStickerTokens,
  type MessageStickerSegment,
  type ResolvedStickerAsset,
} from './parser.js';

export interface StickerAssetRow extends Record<string, unknown> {
  id: string;
  owner_user_id: string;
  name: string;
  normalized_name: string;
  aliases: string[];
  mime_type: AllowedStickerType;
  size_bytes: number;
  width: number;
  height: number;
  sha256: string;
  storage_key: string;
  status: 'ready' | 'deleted';
  version: number;
  embedding_text_hash: string | null;
  embedding_fingerprint: string | null;
  embedding_dimensions: number | null;
  embedding_vector: number[] | null;
  embedding_state: 'none' | 'queued' | 'running' | 'ready' | 'stale' | 'failed';
  embedding_error_code: string | null;
  embedding_updated_at: Date | string | null;
  last_used_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
}

export interface StickerFunctionModelRow extends Record<string, unknown> {
  owner_user_id: string;
  selection: EmbeddingSelection | null;
  version: number;
  verified_fingerprint: string | null;
  verified_dimensions: number | null;
  verified_at: Date | string | null;
  updated_at: Date | string;
}

export interface StickerClientBinding {
  occurrence_index: number;
  name: string;
  sticker_id: string;
}

export interface StickerDto {
  id: string;
  name: string;
  normalized_name: string;
  aliases: string[];
  mime_type: string;
  size_bytes: number;
  width: number;
  height: number;
  version: number;
  embedding_state: string;
  content_url: string;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function digestJson(value: unknown): string {
  return sha256Hex(JSON.stringify(value));
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function toStickerDto(row: StickerAssetRow): StickerDto {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    normalized_name: String(row.normalized_name ?? ''),
    aliases: Array.isArray(row.aliases) ? row.aliases.map(String) : [],
    mime_type: String(row.mime_type),
    size_bytes: Number(row.size_bytes),
    width: Number(row.width),
    height: Number(row.height),
    version: Number(row.version ?? 1),
    embedding_state: String(row.embedding_state ?? 'none'),
    content_url: `/api/v1/stickers/${encodeURIComponent(String(row.id))}/content`,
    last_used_at: toIso(row.last_used_at),
    created_at: toIso(row.created_at) ?? new Date().toISOString(),
    updated_at: toIso(row.updated_at) ?? new Date().toISOString(),
  };
}

function isUndefinedTableError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && typeof cur === 'object'; depth += 1) {
    if ((cur as { code?: unknown }).code === '42P01') return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function fail(message: string): never {
  throw new AppError('validation_error', { message, userMessage: message });
}

function conflict(message = '设置或表情已被更新，请重新读取后再试'): never {
  throw new AppError('version_conflict', { message, userMessage: message });
}

export interface StickerServiceOptions {
  fetcher?: typeof fetch;
  rng?: () => number;
  queryTimeoutMs?: number;
  indexTimeoutMs?: number;
  syncNotifier?: { bump(wall?: string): void };
}

export class StickerService {
  private readonly fetcher?: typeof fetch;
  private readonly rng: () => number;
  private readonly queryTimeoutMs: number;
  private readonly indexTimeoutMs: number;
  private readonly syncNotifier?: { bump(wall?: string): void };
  private indexingPromise: Promise<void> | null = null;

  constructor(
    readonly db: Database,
    readonly directory: string,
    private readonly secrets?: SecretStore,
    options: StickerServiceOptions = {},
  ) {
    this.fetcher = options.fetcher;
    this.rng = options.rng ?? Math.random;
    this.queryTimeoutMs = options.queryTimeoutMs ?? 2500;
    this.indexTimeoutMs = options.indexTimeoutMs ?? 10000;
    this.syncNotifier = options.syncNotifier;
  }

  async primaryUserId(client: DbClient = this.db): Promise<string> {
    const primary = await new UserAccountRepository(client).getPrimary();
    if (!primary) throw new AppError('not_found', { message: '账号不存在' });
    return primary.id;
  }

  async authorize(userId: string, client: DbClient = this.db): Promise<string> {
    const primaryId = await this.primaryUserId(client);
    if (primaryId !== userId) {
      throw new AppError('not_found', { message: '资料不可访问' });
    }
    return primaryId;
  }

  private cleanDisplayName(rawName: unknown): string {
    if (rawName === undefined || rawName === null) return '';
    if (typeof rawName !== 'string') fail('表情名称格式无效');
    const cleaned = rawName
      .normalize('NFKC')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.includes('<') || cleaned.includes('>') || cleaned.includes('`')) {
      fail('表情名称不能包含尖括号或代码反引号');
    }
    if (Array.from(cleaned).length > MAX_STICKER_NAME_CHARS) {
      fail(`表情名称不能超过 ${MAX_STICKER_NAME_CHARS} 个字符`);
    }
    return cleaned;
  }

  async list(
    userId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<{ stickers: StickerDto[]; next_cursor: string | null }> {
    await this.authorize(userId);
    const limit = Math.min(200, Math.max(1, options.limit ?? 120));
    let cursorTime: Date | null = null;
    let cursorId: string | null = null;
    if (options.cursor) {
      const sep = options.cursor.indexOf('|');
      if (sep <= 0) fail('分页游标格式无效');
      const d = new Date(options.cursor.slice(0, sep));
      const id = options.cursor.slice(sep + 1);
      if (Number.isNaN(d.getTime()) || !id) fail('分页游标格式无效');
      cursorTime = d;
      cursorId = id;
    }

    const rows = (
      await this.db.execute<StickerAssetRow>(
        cursorTime && cursorId
          ? sql`SELECT * FROM sticker_asset_v1
                WHERE owner_user_id = ${userId}
                  AND deleted_at IS NULL
                  AND status = 'ready'
                  AND (created_at, id) < (${cursorTime.toISOString()}::timestamptz, ${cursorId})
                ORDER BY created_at DESC, id DESC
                LIMIT ${limit + 1}`
          : sql`SELECT * FROM sticker_asset_v1
                WHERE owner_user_id = ${userId}
                  AND deleted_at IS NULL
                  AND status = 'ready'
                ORDER BY created_at DESC, id DESC
                LIMIT ${limit + 1}`,
      )
    ).rows;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);
    const nextCursor =
      hasMore && last ? `${toIso(last.created_at)}|${String(last.id)}` : null;

    return {
      stickers: pageRows.map(toStickerDto),
      next_cursor: nextCursor,
    };
  }

  async upload(
    userId: string,
    input: {
      dataBase64?: string;
      buffer?: Buffer;
      mimeType?: string;
      originalName?: string;
      name?: string;
    },
  ): Promise<StickerDto> {
    await this.authorize(userId);
    let rawBuffer: Buffer;
    if (Buffer.isBuffer(input.buffer)) {
      rawBuffer = input.buffer;
    } else if (typeof input.dataBase64 === 'string' && input.dataBase64.trim()) {
      const stripped = input.dataBase64.trim().replace(/^data:[^,]*,/, '');
      if (!/^[A-Za-z0-9+/=\s]+$/.test(stripped)) {
        fail('图片 Base64 编码无效');
      }
      rawBuffer = Buffer.from(stripped, 'base64');
    } else {
      fail('请提供要上传的表情图片');
    }

    const validated = validateAndSanitizeStickerUpload(
      rawBuffer,
      input.mimeType,
      input.originalName,
    );
    const name = this.cleanDisplayName(input.name ?? '');
    const normalizedName = normalizeStickerName(name);
    const aliases = deriveStickerAliases(normalizedName);
    const textHash = normalizedName
      ? sha256Hex(buildStickerEmbeddingText(normalizedName, aliases))
      : null;

    const id = ulid();
    const ext =
      {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'image/svg+xml': 'svg',
      }[validated.mimeType] || 'bin';
    const storageKey = `${id}.${ext}`;
    const sha256 = sha256Hex(validated.bytes);

    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const targetPath = path.join(this.directory, storageKey);
    const tempPath = `${targetPath}.${ulid()}.tmp`;
    await writeFile(tempPath, validated.bytes, { mode: 0o600 });
    await rename(tempPath, targetPath);

    try {
      const inserted = (
        await this.db.execute<StickerAssetRow>(sql`
          INSERT INTO sticker_asset_v1 (
            id, owner_user_id, name, normalized_name, aliases,
            mime_type, size_bytes, width, height, sha256, storage_key,
            status, version, embedding_text_hash, embedding_state
          ) VALUES (
            ${id}, ${userId}, ${name}, ${normalizedName}, ${JSON.stringify(aliases)}::jsonb,
            ${validated.mimeType}, ${validated.bytes.length}, ${validated.width}, ${validated.height}, ${sha256}, ${storageKey},
            'ready', 1, ${textHash}, ${normalizedName ? 'queued' : 'none'}
          )
          RETURNING *
        `)
      ).rows[0]!;

      this.syncNotifier?.bump();
      if (normalizedName) {
        this.scheduleBackgroundIndex(userId);
      }
      return toStickerDto(inserted);
    } catch (err) {
      await unlink(targetPath).catch(() => undefined);
      throw err;
    }
  }

  async rename(
    userId: string,
    stickerId: string,
    rawName: string,
    expectedVersion?: number,
  ): Promise<StickerDto> {
    await this.authorize(userId);
    const name = this.cleanDisplayName(rawName);
    const normalizedName = normalizeStickerName(name);
    const aliases = deriveStickerAliases(normalizedName);
    const textHash = normalizedName
      ? sha256Hex(buildStickerEmbeddingText(normalizedName, aliases))
      : null;

    const updated = await this.db.transaction(async (client) => {
      const existing = (
        await client.execute<StickerAssetRow>(sql`
          SELECT * FROM sticker_asset_v1
          WHERE id = ${stickerId} AND owner_user_id = ${userId} AND deleted_at IS NULL AND status = 'ready'
          FOR UPDATE
        `)
      ).rows[0];
      if (!existing) {
        throw new AppError('not_found', { message: '表情不存在或已删除' });
      }
      if (
        expectedVersion !== undefined &&
        Number(existing.version) !== expectedVersion
      ) {
        conflict('表情已被其他操作修改，请刷新后重试');
      }

      const sameText =
        existing.normalized_name === normalizedName &&
        existing.embedding_text_hash === textHash;
      const nextEmbeddingState = !normalizedName
        ? 'none'
        : sameText && existing.embedding_state === 'ready'
          ? 'ready'
          : 'queued';

      const row = (
        await client.execute<StickerAssetRow>(sql`
          UPDATE sticker_asset_v1
          SET name = ${name},
              normalized_name = ${normalizedName},
              aliases = ${JSON.stringify(aliases)}::jsonb,
              version = sticker_asset_v1.version + 1,
              embedding_text_hash = ${textHash},
              embedding_state = ${nextEmbeddingState},
              embedding_vector = CASE WHEN ${sameText} THEN embedding_vector ELSE NULL END,
              embedding_fingerprint = CASE WHEN ${sameText} THEN embedding_fingerprint ELSE NULL END,
              embedding_dimensions = CASE WHEN ${sameText} THEN embedding_dimensions ELSE NULL END,
              embedding_error_code = CASE WHEN ${sameText} THEN embedding_error_code ELSE NULL END,
              updated_at = now()
          WHERE id = ${stickerId} AND owner_user_id = ${userId}
          RETURNING *
        `)
      ).rows[0]!;
      return row;
    });

    this.syncNotifier?.bump();
    if (normalizedName && updated.embedding_state === 'queued') {
      this.scheduleBackgroundIndex(userId);
    }
    return toStickerDto(updated);
  }

  async remove(userId: string, stickerId: string): Promise<{ deleted: boolean; id: string }> {
    await this.authorize(userId);
    const removed = await this.db.transaction(async (client) => {
      const existing = (
        await client.execute<StickerAssetRow>(sql`
          SELECT * FROM sticker_asset_v1
          WHERE id = ${stickerId} AND owner_user_id = ${userId}
          FOR UPDATE
        `)
      ).rows[0];
      if (!existing) {
        throw new AppError('not_found', { message: '表情不存在' });
      }
      if (existing.status === 'deleted' && existing.deleted_at) {
        return { row: existing, referenced: true };
      }

      await client.execute(sql`
        UPDATE sticker_asset_v1
        SET status = 'deleted',
            deleted_at = now(),
            version = sticker_asset_v1.version + 1,
            embedding_state = 'none',
            embedding_vector = NULL,
            embedding_error_code = NULL,
            updated_at = now()
        WHERE id = ${stickerId} AND owner_user_id = ${userId}
      `);

      // Check if any historical message segment references this sticker_id.
      // If referenced, keep the file on disk so historical chat messages never break!
      const refRows = (
        await client.execute(sql`
          SELECT 1 FROM message_sticker_v1
          WHERE EXISTS (
            SELECT 1 FROM jsonb_array_elements(segments) seg
            WHERE seg->>'kind' = 'sticker' AND seg->>'sticker_id' = ${stickerId}
          )
          LIMIT 1
        `)
      ).rows;
      return { row: existing, referenced: refRows.length > 0 };
    });

    if (!removed.referenced && removed.row.storage_key) {
      const filePath = path.join(this.directory, path.basename(String(removed.row.storage_key)));
      await unlink(filePath).catch(() => undefined);
    }
    this.syncNotifier?.bump();
    return { deleted: true, id: stickerId };
  }

  async readContent(
    userId: string,
    stickerId: string,
  ): Promise<{ bytes: Buffer; mimeType: string; sha256: string }> {
    await this.authorize(userId);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(stickerId)) {
      throw new AppError('not_found', { message: '表情不存在' });
    }
    const row = (
      await this.db.execute<StickerAssetRow>(sql`
        SELECT * FROM sticker_asset_v1
        WHERE id = ${stickerId} AND owner_user_id = ${userId}
      `)
    ).rows[0];
    if (!row) {
      throw new AppError('not_found', { message: '表情不存在' });
    }
    // If soft-deleted from drawer, only allow reading if still referenced by a message or file still exists for history.
    const safeFile = path.basename(String(row.storage_key));
    const filePath = path.join(this.directory, safeFile);
    try {
      const bytes = await readFile(filePath);
      return {
        bytes,
        mimeType: String(row.mime_type),
        sha256: String(row.sha256),
      };
    } catch {
      throw new AppError('not_found', { message: '表情文件已不可用' });
    }
  }

  // ── Dedicated Optional Sticker Embedding Functional Model ──────────────────────────

  async modelRow(userId: string, client: DbClient = this.db): Promise<StickerFunctionModelRow> {
    const row = (
      await client.execute<StickerFunctionModelRow>(sql`
        SELECT * FROM sticker_function_model_v1 WHERE owner_user_id = ${userId}
      `)
    ).rows[0];
    return (
      row ?? {
        owner_user_id: userId,
        selection: null,
        version: 0,
        verified_fingerprint: null,
        verified_dimensions: null,
        verified_at: null,
        updated_at: new Date(),
      }
    );
  }

  async resolvedModel(userId: string, client: DbClient = this.db) {
    const model = await this.modelRow(userId, client);
    if (!model.selection) return null;
    const connection = await new ProviderConnectionRepository(client).findById(
      model.selection.connection_id,
    );
    if (!connection || connection.enabled !== 1 || connection.provider !== 'openai-compatible') {
      return null;
    }
    let base: string;
    try {
      base = normalizeProviderBaseUrl(connection.provider, connection.baseUrl);
    } catch {
      return null;
    }
    const fingerprint = digestJson({
      purpose: 'sticker_embedding_v1',
      selection: model.selection,
      base,
      provider: connection.provider,
      key_ref: connection.keyRef,
    });
    return {
      model,
      connection,
      base,
      fingerprint,
      verified: model.verified_fingerprint === fingerprint,
    };
  }

  async modelView(userId: string) {
    await this.authorize(userId);
    const connections = (await new ProviderConnectionRepository(this.db).listEnabled())
      .filter((c) => c.provider === 'openai-compatible')
      .map((c) => ({
        id: c.id,
        name: c.name,
        provider: c.provider,
        embedding_adapter: true,
      }));
    const m = await this.modelRow(userId);
    const r = await this.resolvedModel(userId);
    const statsRows = (
      await this.db.execute<{ state: string; n: number }>(sql`
        SELECT embedding_state AS state, count(*)::int AS n
        FROM sticker_asset_v1
        WHERE owner_user_id = ${userId}
          AND deleted_at IS NULL
          AND status = 'ready'
          AND normalized_name <> ''
        GROUP BY embedding_state
      `)
    ).rows;
    const index: Record<string, number> = { ready: 0, queued: 0, running: 0, failed: 0, none: 0 };
    for (const s of statsRows) {
      index[s.state] = Number(s.n);
    }

    return {
      model: {
        purpose: 'sticker_embedding',
        selection: m.selection,
        version: Number(m.version),
        status: !m.selection
          ? 'unconfigured'
          : !r
            ? 'connection_unavailable'
            : r.verified
              ? 'verified'
              : 'unverified',
        dimensions: r?.verified ? m.verified_dimensions : (m.selection?.dimensions ?? null),
        fingerprint: r?.fingerprint ?? null,
      },
      connections,
      index,
    };
  }

  async saveModel(
    userId: string,
    selection: EmbeddingSelection | null,
    expectedVersion: number,
  ) {
    await this.authorize(userId);
    if (
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 0 ||
      selection === undefined ||
      (selection !== null && (!selection || typeof selection !== 'object' || Array.isArray(selection)))
    ) {
      fail('表情包 Embedding 模型配置无效');
    }

    let nextFingerprint: string | null = null;
    if (selection !== null) {
      if (
        typeof selection.connection_id !== 'string' ||
        !selection.connection_id ||
        selection.connection_id.length > 100 ||
        typeof selection.model !== 'string' ||
        !selection.model.trim() ||
        selection.model.length > 200 ||
        Object.keys(selection).some((k) => !['connection_id', 'model', 'dimensions'].includes(k)) ||
        (selection.dimensions !== undefined &&
          (!Number.isInteger(selection.dimensions) ||
            selection.dimensions < 1 ||
            selection.dimensions > 16000))
      ) {
        fail('请填写实际模型 ID 与有效输出维度（1～16000）');
      }
      const conn = await new ProviderConnectionRepository(this.db).findById(selection.connection_id);
      if (!conn || conn.enabled !== 1 || conn.provider !== 'openai-compatible') {
        fail('此连接尚无 Embedding 能力适配，请选择已启用的 OpenAI 兼容连接');
      }
      let base: string;
      try {
        base = normalizeProviderBaseUrl(conn.provider, conn.baseUrl);
      } catch {
        fail('连接地址无效');
      }
      nextFingerprint = digestJson({
        purpose: 'sticker_embedding_v1',
        selection: {
          connection_id: selection.connection_id,
          model: selection.model.trim(),
          ...(selection.dimensions ? { dimensions: selection.dimensions } : {}),
        },
        base,
        provider: conn.provider,
        key_ref: conn.keyRef,
      });
    }

    const normalizedSelection: EmbeddingSelection | null = selection
      ? {
          connection_id: selection.connection_id,
          model: selection.model.trim(),
          ...(selection.dimensions ? { dimensions: Number(selection.dimensions) } : {}),
        }
      : null;

    await this.db.transaction(async (client) => {
      await client.execute(sql`SELECT pg_advisory_xact_lock(20261119, 1)`);
      const old = await this.modelRow(userId, client);
      if (Number(old.version) !== expectedVersion) {
        conflict('功能模型设置已变化，请重新读取后保存');
      }
      await client.execute(sql`
        INSERT INTO sticker_function_model_v1 (owner_user_id, selection, version)
        VALUES (${userId}, ${JSON.stringify(normalizedSelection)}::jsonb, 1)
        ON CONFLICT (owner_user_id) DO UPDATE
        SET selection = excluded.selection,
            version = sticker_function_model_v1.version + 1,
            verified_fingerprint = CASE WHEN sticker_function_model_v1.verified_fingerprint = ${nextFingerprint} THEN sticker_function_model_v1.verified_fingerprint ELSE NULL END,
            verified_dimensions = CASE WHEN sticker_function_model_v1.verified_fingerprint = ${nextFingerprint} THEN sticker_function_model_v1.verified_dimensions ELSE NULL END,
            verified_at = CASE WHEN sticker_function_model_v1.verified_fingerprint = ${nextFingerprint} THEN sticker_function_model_v1.verified_at ELSE NULL END,
            updated_at = now()
      `);

      if (normalizedSelection && nextFingerprint) {
        // Queue named stickers whose fingerprint differs from the new configuration.
        await client.execute(sql`
          UPDATE sticker_asset_v1
          SET embedding_state = 'queued',
              embedding_error_code = NULL,
              updated_at = now()
          WHERE owner_user_id = ${userId}
            AND deleted_at IS NULL
            AND status = 'ready'
            AND normalized_name <> ''
            AND (embedding_fingerprint IS DISTINCT FROM ${nextFingerprint} OR embedding_state IN ('none', 'stale', 'failed'))
        `);
      }
    });

    if (normalizedSelection) {
      this.scheduleBackgroundIndex(userId);
    }
    return this.modelView(userId);
  }

  async reindex(userId: string): Promise<{ queued: number; indexed: number; failed: number }> {
    await this.authorize(userId);
    const r = await this.resolvedModel(userId);
    if (!r) fail('请先配置可用的表情包 Embedding 模型');
    await this.waitForIndexing();
    const updated = await this.db.execute(sql`
      UPDATE sticker_asset_v1
      SET embedding_state = 'queued',
          embedding_error_code = NULL,
          updated_at = now()
      WHERE owner_user_id = ${userId}
        AND deleted_at IS NULL
        AND status = 'ready'
        AND normalized_name <> ''
        AND (embedding_state <> 'ready' OR embedding_fingerprint IS DISTINCT FROM ${r.fingerprint})
      RETURNING id
    `);
    const result = await this.indexPendingStickers(userId);
    const readyCount = (
      await this.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM sticker_asset_v1
        WHERE owner_user_id = ${userId}
          AND deleted_at IS NULL
          AND status = 'ready'
          AND embedding_state = 'ready'
          AND embedding_fingerprint = ${r.fingerprint}
      `)
    ).rows[0]?.n ?? 0;
    return {
      queued: updated.rows.length,
      indexed: Math.max(result.indexed, readyCount),
      failed: result.failed,
    };
  }

  scheduleBackgroundIndex(userId: string): void {
    if (!this.secrets) return;
    const run = async () => {
      try {
        await this.indexPendingStickers(userId);
      } catch {
        // Silent background fallback; never crashes the process or blocks user operations.
      }
    };
    this.indexingPromise = (this.indexingPromise ?? Promise.resolve()).then(run, run);
  }

  async waitForIndexing(): Promise<void> {
    if (this.indexingPromise) {
      await this.indexingPromise;
    }
  }

  async indexPendingStickers(userId: string): Promise<{ indexed: number; failed: number }> {
    const r = await this.resolvedModel(userId);
    if (!r || !this.secrets) return { indexed: 0, failed: 0 };

    const pending = (
      await this.db.execute<StickerAssetRow>(sql`
        SELECT * FROM sticker_asset_v1
        WHERE owner_user_id = ${userId}
          AND deleted_at IS NULL
          AND status = 'ready'
          AND normalized_name <> ''
          AND (
            embedding_state IN ('queued', 'stale')
            OR (embedding_state = 'ready' AND embedding_fingerprint IS DISTINCT FROM ${r.fingerprint})
          )
        ORDER BY updated_at ASC
        LIMIT 50
      `)
    ).rows;

    let indexed = 0;
    let failed = 0;
    for (const item of pending) {
      const latestModel = await this.resolvedModel(userId);
      if (!latestModel || latestModel.fingerprint !== r.fingerprint) break;

      const text = buildStickerEmbeddingText(
        String(item.normalized_name),
        Array.isArray(item.aliases) ? item.aliases.map(String) : [],
      );
      if (!text) continue;
      const textHash = sha256Hex(text);

      const claimed = await this.db.execute(sql`
        UPDATE sticker_asset_v1
        SET embedding_state = 'running',
            embedding_updated_at = now()
        WHERE id = ${item.id}
          AND owner_user_id = ${userId}
          AND version = ${item.version}
          AND deleted_at IS NULL
        RETURNING id
      `);
      if (!claimed.rows.length) continue;

      try {
        const key = await new ProviderConnectionSecretService(
          new ProviderConnectionRepository(this.db),
          this.secrets,
        ).getDecryptedApiKey(r.connection);

        const currentModel = await this.resolvedModel(userId);
        if (!currentModel || currentModel.fingerprint !== r.fingerprint) {
          await this.db.execute(sql`
            UPDATE sticker_asset_v1
            SET embedding_state = 'queued'
            WHERE id = ${item.id} AND version = ${item.version}
          `);
          break;
        }

        const out = await embed(
          {
            baseUrl: r.base,
            key,
            selection: r.model.selection!,
            text,
            signal: AbortSignal.timeout(this.indexTimeoutMs),
          },
          this.fetcher,
        );

        const afterModel = await this.resolvedModel(userId);
        if (!afterModel || afterModel.fingerprint !== r.fingerprint) {
          await this.db.execute(sql`
            UPDATE sticker_asset_v1
            SET embedding_state = 'queued'
            WHERE id = ${item.id} AND version = ${item.version}
          `);
          break;
        }

        const expectedDim = afterModel.verified
          ? (afterModel.model.verified_dimensions ?? afterModel.model.selection?.dimensions)
          : afterModel.model.selection?.dimensions;
        validateVector(out.vector, expectedDim);

        // Record verified fingerprint & dimensions on the sticker functional model if compatible
        const dimUpdate = await this.db.execute<{ verified_dimensions: number }>(sql`
          UPDATE sticker_function_model_v1
          SET verified_fingerprint = ${r.fingerprint},
              verified_dimensions = ${out.vector.length},
              verified_at = now()
          WHERE owner_user_id = ${userId}
            AND version = ${r.model.version}
            AND (verified_fingerprint IS DISTINCT FROM ${r.fingerprint} OR verified_dimensions = ${out.vector.length})
          RETURNING verified_dimensions
        `);
        if (!dimUpdate.rows.length) {
          throw new EmbeddingError('embedding_dimension_mismatch');
        }

        const saved = await this.db.execute(sql`
          UPDATE sticker_asset_v1
          SET embedding_vector = ${JSON.stringify(out.vector)}::jsonb,
              embedding_fingerprint = ${r.fingerprint},
              embedding_dimensions = ${out.vector.length},
              embedding_text_hash = ${textHash},
              embedding_state = 'ready',
              embedding_error_code = NULL,
              embedding_updated_at = now()
          WHERE id = ${item.id}
            AND owner_user_id = ${userId}
            AND version = ${item.version}
            AND deleted_at IS NULL
          RETURNING id
        `);
        if (saved.rows.length > 0) indexed += 1;
      } catch (err) {
        failed += 1;
        const code = err instanceof EmbeddingError ? err.code : 'embedding_failed';
        await this.db.execute(sql`
          UPDATE sticker_asset_v1
          SET embedding_state = 'failed',
              embedding_error_code = ${code},
              embedding_updated_at = now()
          WHERE id = ${item.id}
            AND owner_user_id = ${userId}
            AND version = ${item.version}
        `);
      }
    }

    return { indexed, failed };
  }

  private async embedQueryPhrase(userId: string, normalizedQuery: string): Promise<{ vector: number[]; fingerprint: string } | null> {
    if (!this.secrets || !normalizedQuery) return null;
    try {
      const r = await this.resolvedModel(userId);
      if (!r || !r.model.selection) return null;
      const key = await new ProviderConnectionSecretService(
        new ProviderConnectionRepository(this.db),
        this.secrets,
      ).getDecryptedApiKey(r.connection);
      const out = await embed(
        {
          baseUrl: r.base,
          key,
          selection: r.model.selection,
          text: `表情名称：${normalizedQuery}`,
          signal: AbortSignal.timeout(this.queryTimeoutMs),
        },
        this.fetcher,
      );
      const expectedDim = r.verified
        ? (r.model.verified_dimensions ?? r.model.selection.dimensions)
        : r.model.selection.dimensions;
      validateVector(out.vector, expectedDim);
      return { vector: out.vector, fingerprint: r.fingerprint };
    } catch {
      return null;
    }
  }

  // ── Message Resolution & Persistence ────────────────────────────────────────────────

  async hasActiveStickers(client: DbClient = this.db): Promise<boolean> {
    try {
      const rows = (
        await client.execute(sql`
          SELECT 1 FROM sticker_asset_v1
          WHERE deleted_at IS NULL AND status = 'ready' AND normalized_name <> ''
          LIMIT 1
        `)
      ).rows;
      return rows.length > 0;
    } catch (err) {
      if (isUndefinedTableError(err)) return false;
      throw err;
    }
  }

  /**
   * Resolves `<表情：名称>` tokens in `content` without holding any conversation/generation row lock
   * during optional Stage 4 embedding calls, then persists the resolved segments into `message_sticker_v1`.
   */
  async resolveAndPersistMessage(
    input: {
      messageId: string;
      conversationId: string;
      generationId?: string | null;
      role: 'user' | 'assistant';
      content: string;
      bindings?: readonly StickerClientBinding[];
      ownerUserId?: string;
    },
    client: DbClient = this.db,
  ): Promise<MessageStickerSegment[]> {
    const content = String(input.content ?? '');
    if (!hasStickerTokenPrefix(content)) return [];

    const tokens = parseStickerTokens(content);
    if (tokens.length === 0) return [];

    const contentHash = sha256Hex(content);
    try {
      // Check if an identical (message_id, content_hash) resolution is already persisted
      if (!input.bindings || input.bindings.length === 0) {
        const existing = (
          await client.execute<{ segments: MessageStickerSegment[] }>(sql`
            SELECT segments FROM message_sticker_v1
            WHERE message_id = ${input.messageId} AND content_hash = ${contentHash}
          `)
        ).rows[0];
        if (existing && Array.isArray(existing.segments)) {
          return this.hydrateSegmentsAvailability(existing.segments, client);
        }
      }

      const userId = input.ownerUserId ?? (await this.primaryUserId(client));

      // Load active stickers for this user
      const activeRows = (
        await client.execute<StickerAssetRow>(sql`
          SELECT * FROM sticker_asset_v1
          WHERE owner_user_id = ${userId}
            AND deleted_at IS NULL
            AND status = 'ready'
          ORDER BY created_at DESC, id DESC
        `)
      ).rows;
      if (activeRows.length === 0) return [];

      const byId = new Map(activeRows.map((r) => [String(r.id), r]));

      // Also check previous resolutions of this message_id (for edits where unchanged tokens keep their resolved ID)
      const previousResolutions = (
        await client.execute<{ segments: MessageStickerSegment[] }>(sql`
          SELECT segments FROM message_sticker_v1
          WHERE message_id = ${input.messageId}
          ORDER BY updated_at DESC
          LIMIT 1
        `)
      ).rows[0]?.segments;
      const prevStickersByRawToken = new Map<string, string[]>();
      if (Array.isArray(previousResolutions)) {
        for (const seg of previousResolutions) {
          if (seg.kind === 'sticker' && seg.raw_token && seg.sticker_id) {
            const list = prevStickersByRawToken.get(seg.raw_token) ?? [];
            list.push(seg.sticker_id);
            prevStickersByRawToken.set(seg.raw_token, list);
          }
        }
      }

      const resolvedModel = await this.resolvedModel(userId, client);
      const currentFingerprint = resolvedModel?.fingerprint ?? null;

      const matchable: Array<MatchableSticker & { row: StickerAssetRow }> = activeRows.map((r) => ({
        id: String(r.id),
        name: String(r.name ?? ''),
        normalizedName: String(r.normalized_name ?? ''),
        aliases: Array.isArray(r.aliases) ? r.aliases.map(String) : [],
        embeddingFingerprint: r.embedding_state === 'ready' ? (r.embedding_fingerprint as string | null) : null,
        embeddingVector:
          r.embedding_state === 'ready' && Array.isArray(r.embedding_vector)
            ? (r.embedding_vector as number[])
            : null,
        row: r,
      }));

      const hasReadyEmbeddings =
        Boolean(currentFingerprint) &&
        matchable.some(
          (m) =>
            m.embeddingFingerprint === currentFingerprint &&
            Array.isArray(m.embeddingVector) &&
            m.embeddingVector.length > 0,
        );

      const queryEmbeddingCache = new Map<string, { vector: number[]; fingerprint: string } | null>();
      const resolutions = new Map<number, ResolvedStickerAsset | null>();
      const usedStickerIds = new Set<string>();

      for (const token of tokens) {
        let chosenRow: StickerAssetRow | null = null;

        // 1. Explicit client binding from drawer click (user messages only)
        if (input.role === 'user' && Array.isArray(input.bindings) && input.bindings.length > 0) {
          const explicit = input.bindings.find((b) => b.occurrence_index === token.occurrenceIndex);
          if (explicit && explicit.sticker_id) {
            const candidate = byId.get(explicit.sticker_id);
            if (candidate) {
              const candidateNorm = String(candidate.normalized_name ?? '');
              const tokenNorm = normalizeStickerName(token.trimmedName);
              const expectedBindingNorm = normalizeStickerName(explicit.name);
              // Binding is valid ONLY if the user did not alter the tag name after inserting it!
              // - For named sticker: tokenNorm === candidateNorm && tokenNorm === expectedBindingNorm
              // - For unnamed sticker: candidateNorm === '' && token.trimmedName === '表情' && explicit.name === '表情'
              const validNamed = Boolean(candidateNorm) && tokenNorm === candidateNorm && tokenNorm === expectedBindingNorm;
              const validUnnamed = !candidateNorm && token.trimmedName === '表情' && explicit.name === '表情';
              if (validNamed || validUnnamed) {
                chosenRow = candidate;
              }
            }
          }
        }

        // 2. If user edited surrounding text of an existing message without changing this token's raw_token
        if (!chosenRow && prevStickersByRawToken.has(token.rawToken)) {
          const prevQueue = prevStickersByRawToken.get(token.rawToken)!;
          while (prevQueue.length > 0) {
            const prevId = prevQueue.shift()!;
            const candidate = byId.get(prevId);
            if (!candidate) continue;
            const candidateNorm = String(candidate.normalized_name ?? '');
            const tokenNorm = normalizeStickerName(token.trimmedName);
            if ((candidateNorm && candidateNorm === tokenNorm) || (!candidateNorm && token.trimmedName === '表情')) {
              chosenRow = candidate;
              break;
            }
          }
        }

        // 3. 4-Stage Matching Pipeline (Exact -> Alias -> Lexical -> Optional Dedicated Embedding)
        if (!chosenRow) {
          const localMatch = matchStickerCandidates(token.trimmedName, matchable, {
            rng: this.rng,
          });
          if (localMatch.matched) {
            chosenRow = localMatch.matched.row;
          } else if (hasReadyEmbeddings) {
            const normQuery = normalizeStickerName(token.trimmedName);
            if (normQuery) {
              if (!queryEmbeddingCache.has(normQuery)) {
                queryEmbeddingCache.set(normQuery, await this.embedQueryPhrase(userId, normQuery));
              }
              const qEmb = queryEmbeddingCache.get(normQuery);
              if (qEmb) {
                const vecMatch = matchStickerCandidates(token.trimmedName, matchable, {
                  queryEmbedding: qEmb.vector,
                  expectedFingerprint: qEmb.fingerprint,
                  rng: this.rng,
                });
                if (vecMatch.matched) {
                  chosenRow = vecMatch.matched.row;
                }
              }
            }
          }
        }

        if (chosenRow) {
          usedStickerIds.add(String(chosenRow.id));
          resolutions.set(token.occurrenceIndex, {
            sticker_id: String(chosenRow.id),
            name: String(chosenRow.name || token.trimmedName),
            mime_type: String(chosenRow.mime_type),
            content_url: `/api/v1/stickers/${encodeURIComponent(String(chosenRow.id))}/content`,
            available: true,
          });
        } else {
          resolutions.set(token.occurrenceIndex, null);
        }
      }

      const segments = buildMessageStickerSegments(content, resolutions);
      if (!segments.some((s) => s.kind === 'sticker')) {
        return [];
      }

      await client.execute(sql`
        INSERT INTO message_sticker_v1 (
          message_id, content_hash, conversation_id, generation_id, role, segments
        ) VALUES (
          ${input.messageId},
          ${contentHash},
          ${input.conversationId},
          ${input.generationId ?? null},
          ${input.role},
          ${JSON.stringify(segments)}::jsonb
        )
        ON CONFLICT (message_id, content_hash) DO UPDATE
        SET segments = excluded.segments,
            generation_id = COALESCE(excluded.generation_id, message_sticker_v1.generation_id),
            updated_at = now()
      `);

      if (usedStickerIds.size > 0) {
        const idsSql = sql.join([...usedStickerIds].map((id) => sql`${id}`), sql`,`);
        await client.execute(sql`
          UPDATE sticker_asset_v1
          SET last_used_at = now()
          WHERE id IN (${idsSql})
        `);
      }

      return segments;
    } catch (err) {
      if (isUndefinedTableError(err)) return [];
      throw err;
    }
  }

  private async hydrateSegmentsAvailability(
    segments: MessageStickerSegment[],
    client: DbClient = this.db,
  ): Promise<MessageStickerSegment[]> {
    const stickerIds = [
      ...new Set(
        segments
          .filter((s): s is Extract<MessageStickerSegment, { kind: 'sticker' }> => s.kind === 'sticker')
          .map((s) => s.sticker_id),
      ),
    ];
    if (stickerIds.length === 0) return segments;

    const rows = (
      await client.execute<StickerAssetRow>(sql`
        SELECT id, storage_key, mime_type FROM sticker_asset_v1
        WHERE id IN (${sql.join(stickerIds.map((id) => sql`${id}`), sql`,`)})
      `)
    ).rows;
    const byId = new Map(rows.map((r) => [String(r.id), r]));

    const availability = new Map<string, boolean>();
    for (const id of stickerIds) {
      const row = byId.get(id);
      if (!row || !row.storage_key) {
        availability.set(id, false);
        continue;
      }
      const filePath = path.join(this.directory, path.basename(String(row.storage_key)));
      try {
        const info = await stat(filePath);
        availability.set(id, info.isFile() && info.size > 0);
      } catch {
        availability.set(id, false);
      }
    }

    return segments.map((s) => {
      if (s.kind !== 'sticker') return s;
      const ok = availability.get(s.sticker_id) === true;
      return {
        ...s,
        available: ok,
        content_url: ok ? `/api/v1/stickers/${encodeURIComponent(s.sticker_id)}/content` : null,
      };
    });
  }

  /**
   * Batch loads persisted sticker segments for a page of messages, matching each message's current content hash.
   */
  async views(
    messages: ReadonlyArray<{ id: string; content: string; deletedAt?: Date | null }>,
    client: DbClient = this.db,
  ): Promise<Map<string, MessageStickerSegment[]>> {
    const map = new Map<string, MessageStickerSegment[]>();
    const active = messages.filter((m) => !m.deletedAt && m.content && hasAnyStickerHint(m.content));
    if (active.length === 0) return map;

    try {
      const idsSql = sql.join(active.map((m) => sql`${m.id}`), sql`,`);
      const rows = (
        await client.execute<{
          message_id: string;
          content_hash: string;
          segments: MessageStickerSegment[];
        }>(sql`
          SELECT message_id, content_hash, segments
          FROM message_sticker_v1
          WHERE message_id IN (${idsSql})
        `)
      ).rows;

      if (rows.length === 0) return map;
      const byKey = new Map(rows.map((r) => [`${r.message_id}:${r.content_hash}`, r.segments]));

      for (const m of active) {
        const hash = sha256Hex(m.content);
        const segs = byKey.get(`${m.id}:${hash}`);
        if (Array.isArray(segs) && segs.some((s) => s.kind === 'sticker')) {
          map.set(m.id, await this.hydrateSegmentsAvailability(segs, client));
        }
      }
      return map;
    } catch (err) {
      if (isUndefinedTableError(err)) return map;
      throw err;
    }
  }
}
