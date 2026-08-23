import type { FastifyInstance } from 'fastify';
import { TransactionManager } from '../db/db.js';
import { isPgUniqueViolation } from '../db/pg-errors.js';
import { AppError } from '../errors/AppError.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import {
  ActorRepository,
  AgentProfileRepository,
  AuditLogRepository,
  ExternalRuntimeConfigRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { parseIntQuery, toAgentDto, toAgentProfileDto, toRuntimeConfigDto } from './dto.js';

export interface AgentRouteDeps {
  tx: TransactionManager;
  actorRepo: ActorRepository;
  profileRepo: AgentProfileRepository;
  auditRepo: AuditLogRepository;
  runtimeConfigRepo: RuntimeConfigRepository;
  providerConnectionRepo: ProviderConnectionRepository;
  externalRuntimeConfigRepo: ExternalRuntimeConfigRepository;
  /** v0.2 Gate 6 §8.4：Agent 摘要变更 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
}

/** `ai_actor.slug` 唯一约束名（4.5 schema）。 */
const AI_ACTOR_SLUG_UQ = 'ai_actor_slug_uq';

/**
 * Agent API 最小集（顺序书 5.7 · 配置管理）：
 * - POST /api/v1/agents（slug/name）→ 201；slug 冲突 → 409；原子创建 ai_actor + agent_profile（空 system_prompt）；
 * - GET /api/v1/agents（游标列表）；GET /api/v1/agents/:id（含 profile / runtime_config）；
 * - PATCH /api/v1/agents/:id/profile（含 system_prompt，用户可管；partial 合并不覆盖未提字段）。
 * 写操作记 AuditLog（脱敏在 AuditLogRepository 集中完成，Secret 不入审计）。
 */
export function registerAgentRoutes(app: FastifyInstance, deps: AgentRouteDeps): void {
  app.post(
    '/api/v1/agents',
    {
      schema: {
        body: {
          type: 'object',
          required: ['slug', 'name'],
          additionalProperties: false,
          properties: {
            slug: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-z0-9-]+$' },
            name: { type: 'string', minLength: 1, maxLength: 100 },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { slug: string; name: string };
      const slug = body.slug.trim();
      const name = body.name.trim();
      if (await deps.actorRepo.existsBySlugOrFuxiaId(slug)) {
        throw new AppError('conflict', { message: `slug 已存在: ${slug}` });
      }
      const now = new Date();
      let actorId = '';
      try {
        await deps.tx.tx(async (client) => {
          const actorRepo = new ActorRepository(client);
          const profileRepo = new AgentProfileRepository(client);
          const actor = await actorRepo.create({
            id: ulid(),
            slug,
            name,
            kind: 'ai',
            status: 'active',
            createdAt: now,
            updatedAt: now,
          });
          actorId = actor.id;
          // 建 Agent 即建空 profile（ContextAssembler 读 system_prompt；last_edited_by='system'）。
          await profileRepo.upsert({
            agentId: actor.id,
            systemPrompt: '',
            lastEditedBy: 'system',
            updatedAt: now,
          });
        });
      } catch (err) {
        // 并发兜底：slug 唯一约束冲突（不暴露 PG 原始错误）。
        if (isPgUniqueViolation(err, AI_ACTOR_SLUG_UQ)) {
          throw new AppError('conflict', { message: `slug 已存在: ${slug}` });
        }
        throw err;
      }
      const actor = await deps.actorRepo.findById(actorId);
      await deps.auditRepo.create({
        actor: 'user',
        action: 'agent.create',
        targetType: 'agent',
        targetId: actorId,
        after: { slug, name },
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(201);
      return { agent: toAgentDto(actor!) };
    },
  );

  app.get('/api/v1/agents', async (req) => {
    const query = req.query as { limit?: string; cursor?: string };
    const limit = parseIntQuery(query.limit, 50);
    const page = await deps.actorRepo.list({ limit, cursor: query.cursor });
    return { agents: page.items.map(toAgentDto), next_cursor: page.next_cursor };
  });

  app.get('/api/v1/agents/:id', async (req) => {
    const { id } = req.params as { id: string };
    const actor = await deps.actorRepo.findById(id);
    if (actor === undefined) {
      throw new AppError('not_found', { message: `agent not found: ${id}` });
    }
    const profile = await deps.profileRepo.getByAgent(id);
    const runtime = await deps.runtimeConfigRepo.findByAgent(id);
    return {
      agent: toAgentDto(actor),
      profile: profile !== undefined ? toAgentProfileDto(profile) : null,
      runtime_config: runtime !== undefined ? toRuntimeConfigDto(runtime) : null,
    };
  });

  app.patch(
    '/api/v1/agents/:id/profile',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            system_prompt: { type: 'string', maxLength: 20000 },
            tagline: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
            about: { anyOf: [{ type: 'string', maxLength: 5000 }, { type: 'null' }] },
            avatar_emoji: { anyOf: [{ type: 'string', maxLength: 64 }, { type: 'null' }] },
            // 7.0：user_managed 预留字段可写（jsonb 部分合并）；不允许 null（列 NOT NULL，见 schema）。
            user_managed: { type: 'object' },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as {
        system_prompt?: string;
        tagline?: string | null;
        about?: string | null;
        avatar_emoji?: string | null;
        user_managed?: Record<string, unknown>;
      };
      const actor = await deps.actorRepo.findById(id);
      if (actor === undefined) {
        throw new AppError('not_found', { message: `agent not found: ${id}` });
      }
      if (Object.keys(body).length === 0) {
        throw new AppError('validation_error', { message: '至少提供一项要更新的字段' });
      }
      // partial 合并：未提字段保留既有值（upsert 是全行覆盖，先读后并）。
      const existing = await deps.profileRepo.getByAgent(id);
      // 7.0：user_managed 同语义——只更新传入的顶层键，未提顶层键保留（jsonb 部分合并）。
      const existingUserManaged = (existing?.userManaged as Record<string, unknown> | undefined) ?? {};
      const merged = {
        agentId: id,
        tagline: body.tagline !== undefined ? body.tagline : (existing?.tagline ?? null),
        about: body.about !== undefined ? body.about : (existing?.about ?? null),
        avatarEmoji: body.avatar_emoji !== undefined ? body.avatar_emoji : (existing?.avatarEmoji ?? null),
        systemPrompt: body.system_prompt !== undefined ? body.system_prompt : (existing?.systemPrompt ?? ''),
        userManaged:
          body.user_managed !== undefined ? { ...existingUserManaged, ...body.user_managed } : existingUserManaged,
        lastEditedBy: 'user' as const,
        updatedAt: new Date(),
      };
      const row = await deps.profileRepo.upsert(merged);
      await deps.auditRepo.create({
        actor: 'user',
        action: 'agent.profile_update',
        targetType: 'agent_profile',
        targetId: id,
        before:
          existing !== undefined
            ? { system_prompt: existing.systemPrompt, user_managed: existing.userManaged }
            : undefined,
        after: { system_prompt: row.systemPrompt, user_managed: row.userManaged },
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(200);
      return { profile: toAgentProfileDto(row) };
    },
  );
}
