import { visibleActor } from '../repository/actor.js';
import { and, inArray, isNull, sql } from 'drizzle-orm';
import {
  aiActor,
  agentProfile,
  conversation,
  deviceSession,
  mcpServer,
  message,
  providerConnection,
  syncTombstone,
  userPreferences,
  userAccount,
} from '../db/schema/index.js';
import type { DbClient } from '../db/db.js';
import type { UserPreferencesRow } from '../repository/index.js';
import { readAgentConfigurationState } from '../agent/configuration-state.js';

/**
 * v0.2 Gate 6 §8.4：同步服务——bootstrap 快照 + changes 增量（watermark 游标）。
 *
 * 协议（任务书 §8.4）：
 * - `bootstrap()`：完整快照（Agent 摘要 / 会话列表 + 消息数 / 共享偏好 / Provider·MCP 脱敏状态 / 设备列表），
 *   返回 `wall`（当前服务器最大 watermark）。
 * - `changes(since)`：只返回 `updated_at > since` 的实体（replace-by-id 幂等重放）；
 *   `since` 早于保留窗口（`SYNC_RETENTION_SECONDS`）或非法 → `reset=true`（客户端全量重拉 bootstrap）；
 *   返回 `next_since`（本次看到的 max watermark，客户端下次 `since` 用它）。
 * - 冲突策略（§8.4）：消息只追加（conversation_seq 单调）；偏好按 version + ETag；
 *   删除使用 tombstone（conversation.deleted_at / message.deleted_at / device_session.revoked_at）。
 * - **不返回任何 Secret**：Provider / MCP 只返回 `configured / needs_authorization`（见 dto）。
 */

export interface SyncAgentDto {
  id: string;
  name: string;
  slug: string;
  kind: string;
  status: string;
  updated_at: string;
  system_prompt: string;
  configuration_state: 'pending' | 'ready';
}

export interface SyncConversationDto {
  id: string;
  agent_id: string;
  title: string | null;
  status: string;
  pinned: boolean;
  last_message_at: string | null;
  deleted_at: string | null;
  updated_at: string;
  message_count: number;
}

export interface SyncProviderDto {
  id: string;
  provider: string;
  name: string;
  status: string;
  configured: boolean;
  needs_authorization: boolean;
  updated_at: string;
}

export interface SyncMcpDto {
  id: string;
  name: string;
  description: string | null;
  status: string;
  configured: boolean;
  needs_authorization: boolean;
  updated_at: string;
}

export interface SyncDeviceDto {
  id: string;
  label: string;
  user_agent: string | null;
  ip_address: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
  is_current: boolean;
}

export interface SyncPreferencesDto {
  version: number;
  etag: string;
  data: Record<string, unknown>;
  updated_at: string;
}

export interface SyncSnapshot {
  wall: string;
  agents: SyncAgentDto[];
  conversations: SyncConversationDto[];
  preferences: SyncPreferencesDto | null;
  providers: SyncProviderDto[];
  mcps: SyncMcpDto[];
  devices: SyncDeviceDto[];
  user_avatar: SyncUserAvatarDto;
}

export interface SyncUserAvatarDto {
  avatar_asset_id: string | null;
  updated_at: string | null;
}

export interface SyncDeletedDto {
  entity_type: string;
  entity_id: string;
}

export interface SyncChanges {
  reset: boolean;
  wall: string;
  next_since: string;
  agents: SyncAgentDto[];
  conversations: SyncConversationDto[];
  preferences: SyncPreferencesDto | null;
  providers: SyncProviderDto[];
  mcps: SyncMcpDto[];
  /** 硬删除实体的 tombstone（P1-2）：客户端据此从本地状态删除对应 ID，replace-by-id + deletion 正确收敛。 */
  deleted: SyncDeletedDto[];
  user_avatar: SyncUserAvatarDto | null;
}

export interface SyncServiceDeps {
  db: DbClient;
  /** 保留窗口（秒）；`since` 早于 wall - 窗口 → reset。 */
  retentionSeconds: number;
}

export function preferencesDto(row: UserPreferencesRow | undefined): SyncPreferencesDto | null {
  if (row === undefined) return null;
  return {
    version: row.version,
    etag: `v${row.version}`,
    data: row.data as Record<string, unknown>,
    updated_at: row.updatedAt.toISOString(),
  };
}

export class SyncService {
  constructor(private readonly deps: SyncServiceDeps) {}

  private get db(): DbClient {
    return this.deps.db;
  }

  /** 当前服务器最大 watermark（`max(updated_at)` 跨关键实体；无数据 → now()）。 */
  private async wall(): Promise<Date> {
    const result = await this.db.execute(sql`
      SELECT greatest(
        coalesce((SELECT max(updated_at) FROM ai_actor), 'epoch'::timestamptz),
        coalesce((SELECT max(updated_at) FROM agent_profile), 'epoch'::timestamptz),
        coalesce((SELECT max(updated_at) FROM conversation), 'epoch'::timestamptz),
        coalesce((SELECT max(updated_at) FROM provider_connection), 'epoch'::timestamptz),
        coalesce((SELECT max(updated_at) FROM mcp_server), 'epoch'::timestamptz),
        coalesce((SELECT max(updated_at) FROM user_preferences), 'epoch'::timestamptz),
        coalesce((SELECT max(avatar_updated_at) FROM user_account), 'epoch'::timestamptz),
        coalesce((SELECT max(deleted_at) FROM sync_tombstone), 'epoch'::timestamptz)
      ) AS wall
    `);
    const raw = (result.rows[0] as { wall?: Date } | undefined)?.wall;
    const wall = raw instanceof Date ? raw : new Date();
    return wall.getTime() === 0 || Number.isNaN(wall.getTime()) ? new Date() : wall;
  }

  /** 会话列表 + 每会话未删消息数（单用户数据量小，全量可接受）。 */
  private async conversations(where?: ReturnType<typeof sql>): Promise<SyncConversationDto[]> {
    const convRows = await this.db.select().from(conversation).where(and(sql`${conversation.internalTaskId} IS NULL`,where));
    const ids = convRows.map((c) => c.id);
    const counts = new Map<string, number>();
    if (ids.length > 0) {
      const rows = await this.db
        .select({ conversationId: message.conversationId, n: sql<number>`count(*)::int` })
        .from(message)
        .where(and(inArray(message.conversationId, ids), isNull(message.deletedAt),sql`NOT ${message.hidden}`))
        .groupBy(message.conversationId);
      for (const r of rows) counts.set(r.conversationId, r.n);
    }
    return convRows.map((c) => ({
      id: c.id,
      agent_id: c.agentId,
      title: c.title,
      status: c.status,
      pinned: c.pinned === 1,
      last_message_at: c.lastMessageAt?.toISOString() ?? null,
      deleted_at: c.deletedAt?.toISOString() ?? null,
      updated_at: c.updatedAt.toISOString(),
      message_count: counts.get(c.id) ?? 0,
    }));
  }

  /** Agent 摘要（name + system_prompt；ai_actor.updated_at 为同步 watermark）。 */
  private async agents(where?: ReturnType<typeof sql>): Promise<SyncAgentDto[]> {
    const actors = await this.db.select().from(aiActor).where(and(visibleActor, where));
    const profileRows = actors.length > 0
      ? await this.db
          .select()
          .from(agentProfile)
          .where(inArray(agentProfile.agentId, actors.map((a) => a.id)))
      : [];
    const profiles = new Map(profileRows.map((p) => [p.agentId, p]));
    return actors.map((a) => {
      const p = profiles.get(a.id);
      return {
        id: a.id,
        name: a.name,
        slug: a.slug,
        kind: a.kind,
        status: a.status,
        updated_at: new Date(Math.max(a.updatedAt.getTime(), p?.updatedAt.getTime() ?? 0)).toISOString(),
        system_prompt: p?.systemPrompt ?? '',
        configuration_state: readAgentConfigurationState(p?.userManaged),
      };
    });
  }

  private async providers(where?: ReturnType<typeof sql>): Promise<SyncProviderDto[]> {
    const rows = await this.db.select().from(providerConnection).where(where);
    return rows.map((p) => ({
      id: p.id,
      provider: p.provider,
      name: p.name,
      status: p.status,
      configured: p.enabled === 1,
      needs_authorization: p.status !== 'ok',
      updated_at: p.updatedAt.toISOString(),
    }));
  }

  private async mcps(where?: ReturnType<typeof sql>): Promise<SyncMcpDto[]> {
    const rows = await this.db.select().from(mcpServer).where(where);
    return rows.map((m) => ({
      id: m.id,
      name: m.name,
      description: m.description,
      status: m.status,
      configured: m.enabled === 1,
      // needs_authorization = 需认证（auth_type != none）且**尚未配置凭证**（auth_token_ref 为空）。
      // 已配置 token 的 server 视为「已配置」，不重复要求授权（Codex 审查：语义修正）。
      needs_authorization: m.authType !== 'none' && m.authTokenRef === null,
      updated_at: m.updatedAt.toISOString(),
    }));
  }

  /** 设备列表（metadata only；token_hash 绝不外泄）。 */
  async devices(currentSessionId: string | undefined): Promise<SyncDeviceDto[]> {
    const rows = await this.db.select().from(deviceSession).orderBy(sql`${deviceSession.createdAt} desc`);
    return rows.map((d) => ({
      id: d.id,
      label: d.label,
      user_agent: d.userAgent,
      ip_address: d.ipAddress,
      created_at: d.createdAt.toISOString(),
      last_seen_at: d.lastSeenAt.toISOString(),
      expires_at: d.expiresAt.toISOString(),
      revoked_at: d.revokedAt?.toISOString() ?? null,
      is_current: d.id === currentSessionId,
    }));
  }

  /** 完整快照（`GET /sync/bootstrap`）。 */
  async bootstrap(currentSessionId: string | undefined): Promise<SyncSnapshot> {
    const [wall, agents, conversations, prefsRow, providers, mcps, devices, account] = await Promise.all([
      this.wall(),
      this.agents(),
      this.conversations(),
      this.db.select().from(userPreferences).limit(1).then((r) => r[0]),
      this.providers(),
      this.mcps(),
      this.devices(currentSessionId),
      this.db.select().from(userAccount).limit(1).then((r) => r[0]),
    ]);
    return {
      wall: wall.toISOString(),
      agents,
      conversations,
      preferences: preferencesDto(prefsRow),
      providers,
      mcps,
      devices,
      user_avatar: {
        avatar_asset_id: account?.avatarAssetId ?? null,
        updated_at: account?.avatarUpdatedAt?.toISOString() ?? null,
      },
    };
  }

  /**
   * 增量变更（`GET /sync/changes?since=<ISO>`）。
   * - `since` 非法 / 早于保留窗口 → `reset=true`（客户端应重拉 bootstrap）；
   * - 幂等重放：同一 `since` 返回相同实体集（replace-by-id）。
   */
  async changes(sinceRaw: string | undefined): Promise<SyncChanges> {
    const wall = await this.wall();
    let since: Date;
    if (sinceRaw === undefined || sinceRaw === '') {
      since = new Date(0); // 首次 → 全量
    } else {
      const parsed = new Date(sinceRaw);
      since = Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
    }
    const retentionMs = Math.max(1, this.deps.retentionSeconds) * 1000;
    const reset = wall.getTime() - since.getTime() > retentionMs || since.getTime() > wall.getTime() + 60_000;

    if (reset) {
      const snapshot = await this.bootstrap(undefined);
      return {
        reset: true,
        wall: snapshot.wall,
        next_since: snapshot.wall,
        agents: snapshot.agents,
        conversations: snapshot.conversations,
        preferences: snapshot.preferences,
        providers: snapshot.providers,
        mcps: snapshot.mcps,
        // reset 后客户端全量重拉，无本地删除需收敛。
        deleted: [],
        user_avatar: snapshot.user_avatar,
      };
    }

    const after = since;
    // Agent delta：ai_actor 或 agent_profile 任一 updated_at 推进即视为变更（完整同步游标）。
    const agentDeltaWhere = sql`(${aiActor.updatedAt} > ${after} OR exists (
      select 1 from agent_profile ap where ap.agent_id = ${aiActor.id} and ap.updated_at > ${after}
    ))`;
    const [agents, conversations, providers, mcps] = await Promise.all([
      this.agents(agentDeltaWhere),
      this.conversations(sql`${conversation.updatedAt} > ${after}`),
      this.providers(sql`${providerConnection.updatedAt} > ${after}`),
      this.mcps(sql`${mcpServer.updatedAt} > ${after}`),
    ]);
    const prefsRow = await this.db.select().from(userPreferences).limit(1).then((r) => r[0]);
    const prefsChanged = prefsRow !== undefined && prefsRow.updatedAt > after;
    const account = await this.db.select().from(userAccount).limit(1).then((r) => r[0]);
    const avatarChanged = account?.avatarUpdatedAt !== null && account?.avatarUpdatedAt !== undefined && account.avatarUpdatedAt > after;
    // 硬删除 tombstone（P1-2）：`deleted_at > since` 的记录 → deleted IDs。
    const tombstones = await this.db.select().from(syncTombstone).where(sql`${syncTombstone.deletedAt} > ${after}`);
    const changedWalls = [wall];
    if (agents.length > 0) changedWalls.push(new Date(agents.map((a) => a.updated_at).sort().at(-1)!));
    if (conversations.length > 0) changedWalls.push(new Date(conversations.map((c) => c.updated_at).sort().at(-1)!));
    if (providers.length > 0) changedWalls.push(new Date(providers.map((p) => p.updated_at).sort().at(-1)!));
    if (mcps.length > 0) changedWalls.push(new Date(mcps.map((m) => m.updated_at).sort().at(-1)!));
    if (prefsChanged) changedWalls.push(new Date(prefsRow!.updatedAt));
    if (tombstones.length > 0) changedWalls.push(new Date(tombstones.map((tb) => tb.deletedAt).sort().at(-1)!));
    const nextSince = new Date(Math.max(...changedWalls.map((d) => d.getTime())));

    return {
      reset: false,
      wall: wall.toISOString(),
      next_since: nextSince.toISOString(),
      agents,
      conversations,
      preferences: prefsChanged ? preferencesDto(prefsRow) : null,
      providers,
      mcps,
      deleted: tombstones.map((tb) => ({ entity_type: tb.entityType, entity_id: tb.entityId })),
      user_avatar: avatarChanged ? {
        avatar_asset_id: account?.avatarAssetId ?? null,
        updated_at: account?.avatarUpdatedAt?.toISOString() ?? null,
      } : null,
    };
  }
}
