import { purgeConversation } from '../chat/conversation-purge.js';
import { requireSession } from './session-guard.js';
import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import {
  hasConfigurationStatePatch,
  readAgentConfigurationState,
  setAgentConfigurationState,
} from '../agent/configuration-state.js';
import { TransactionManager } from '../db/db.js';
import { isPgUniqueViolation } from '../db/pg-errors.js';
import { AppError } from '../errors/AppError.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import { hashRequestBody, IdempotencyService } from '../idempotency/index.js';
import {
  ActorRepository,
  UserAccountRepository,
  SyncTombstoneRepository,
  AgentProfileRepository,
  AuditLogRepository,
  ExternalRuntimeConfigRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  IdempotencyRecordRepository,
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
  /** Gate 7.5 R1：仅供隔离 PostgreSQL 测试精确控制 profile 行锁交错；生产不注入。 */
  testHooks?: AgentRouteTestHooks;
}

export type AgentProfileLockOperation = 'profile_update' | 'configuration_complete';

export interface AgentRouteTestHooks {
  beforeProfileLock?: (operation: AgentProfileLockOperation, agentId: string) => Promise<void>;
  afterProfileLock?: (operation: AgentProfileLockOperation, agentId: string) => Promise<void>;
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
  // Applies to all nested memory/tool/settings routes, not just this module.
  app.addHook('preHandler', async req => {
    if (!req.routeOptions.url?.startsWith('/api/v1/agents/:')) return;
    const params=req.params as { id?:string;agentId?:string };
    const id=params.agentId??params.id;
    if(id && !await deps.actorRepo.findById(id)) {
      // DELETE is idempotent, but never bypass its device-session check.
      if(req.method==='DELETE' && req.routeOptions.url==='/api/v1/agents/:id') return;
      throw new AppError('not_found',{message:'agent not found'});
    }
  });
  app.delete('/api/v1/agents/:id', {
    schema:{body:{type:'object',required:['confirmation'],additionalProperties:false,
      properties:{confirmation:{type:'string',minLength:1,maxLength:128}}}},
  }, async(req,reply)=>{
    const session=requireSession(req),id=(req.params as {id:string}).id;
    if((req.body as {confirmation:string}).confirmation!==id)
      throw new AppError('validation_error',{message:'agent confirmation mismatch'});
    await deps.tx.tx(async client=>{
      const owner=await new UserAccountRepository(client).getPrimary();
      if(owner?.id!==session.userId)throw new AppError('forbidden',{message:'owner required'});
      await client.execute(sql`SELECT id FROM ai_actor WHERE id=${id} FOR UPDATE`);
      if((await client.execute(sql`SELECT id FROM memory_review_v1 WHERE agent_id=${id} AND status='pending' LIMIT 1`)).rows.length)throw new AppError('invalid_state',{message:'请先审核湖泊中的待处理提案，再删除伙伴'});
      const actor=await new ActorRepository(client).findById(id);
      if(!actor)return;
      const chats=await client.execute<{id:string}>(sql`SELECT id FROM conversation WHERE agent_id=${id} ORDER BY id FOR UPDATE`);
      for(const chat of chats.rows)await purgeConversation(client,chat.id,session.userId,
        {requireArchived:false,requestId:req.id,ip:req.ip});
      // Keep protected memory revisions and native CLI files, never reuse this identity.
      await client.execute(sql`UPDATE ai_actor SET status='archived',updated_at=now() WHERE id=${id}`);
      await new SyncTombstoneRepository(client).record('agent',id);
      await client.execute(sql`UPDATE idempotency_record SET response_status=410,
        response_snapshot='{"error":{"code":"not_found","user_message":"伙伴已删除"}}'::jsonb
        WHERE resource_id=${id}`);
      await client.execute(sql`UPDATE user_preferences SET data=data #- ARRAY['diary_v1','partners',${id}],
        version=version+1,updated_at=now() WHERE user_id=${session.userId}`);
      await new AuditLogRepository(client).create({actor:'user',action:'agent.delete',targetType:'agent',targetId:id,
        after:{deleted:true,conversations_deleted:chats.rows.length},requestId:req.id,ip:req.ip});
    });
    deps.syncNotifier?.bump();return reply.code(204).send();
  });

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
            tagline: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
            about: { anyOf: [{ type: 'string', maxLength: 5000 }, { type: 'null' }] },
            system_prompt: { type: 'string', maxLength: 20000 },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { slug: string; name: string; tagline?: string | null; about?: string | null; system_prompt?: string };
      const slug = body.slug.trim();
      const name = body.name.trim();
      if (name === '') {
        throw new AppError('validation_error', { message: 'name 不能为空', userMessage: '助手名称不能为空' });
      }
      const rawKey = req.headers['idempotency-key'];
      const idemKey = typeof rawKey === 'string' && rawKey.trim() !== '' ? rawKey.trim() : undefined;
      if (idemKey !== undefined && idemKey.length > 200) {
        throw new AppError('validation_error', { message: 'Idempotency-Key 过长' });
      }
      const scope = 'POST /api/v1/agents';
      const requestHash = hashRequestBody({ slug, name, tagline: body.tagline ?? null, about: body.about ?? null, system_prompt: body.system_prompt ?? '' });
      const now = new Date();
      let result:
        | { kind: 'created'; body: Record<string, unknown> }
        | { kind: 'replay'; status: number; body: unknown };
      try {
        result = await deps.tx.tx(async (client) => {
          const actorRepo = new ActorRepository(client);
          const profileRepo = new AgentProfileRepository(client);
          const auditRepo = new AuditLogRepository(client);
          let idem: IdempotencyService | undefined;
          if (idemKey !== undefined) {
            // 同 scope/key 的并发请求在数据库事务内串行；随后读取持久幂等记录，避免双击竞态。
            await client.execute(sql`select pg_advisory_xact_lock(hashtext(${scope}), hashtext(${idemKey}))`);
            idem = new IdempotencyService(new IdempotencyRecordRepository(client));
            const decision = await idem.evaluate(scope, idemKey, requestHash);
            if (decision.kind === 'replay') return { kind: 'replay' as const, status: decision.status, body: decision.snapshot };
            if (decision.kind === 'conflict') {
              throw new AppError('conflict', {
                message: 'Idempotency-Key 已用于不同的助手创建请求',
                userMessage: '这次保存与之前的请求不一致，请重新提交',
              });
            }
          }
          if (await actorRepo.existsBySlugOrFuxiaId(slug)) {
            throw new AppError('conflict', { message: `slug 已存在: ${slug}`, userMessage: '这个助手标识已经被使用' });
          }
          const actor = await actorRepo.create({
            id: ulid(),
            slug,
            name,
            kind: 'ai',
            status: 'active',
            createdAt: now,
            updatedAt: now,
          });
          // 创建后显式处于 pending；后续 Runtime/MCP 任一步失败均可由同一表单安全续配。
          const profile = await profileRepo.upsert({
            agentId: actor.id,
            tagline: body.tagline ?? null,
            about: body.about ?? null,
            systemPrompt: body.system_prompt ?? '',
            userManaged: setAgentConfigurationState({}, 'pending'),
            lastEditedBy: 'user',
            updatedAt: now,
          });
          const responseBody = {
            agent: toAgentDto(actor, profile),
            profile: toAgentProfileDto(profile),
            configuration: { state: 'pending', next_step: 'runtime' },
          };
          await auditRepo.create({
            actor: 'user', action: 'agent.create', targetType: 'agent', targetId: actor.id,
            after: { slug, name, configuration_state: 'pending' }, requestId: req.id, ip: req.ip,
          });
          if (idem !== undefined && idemKey !== undefined) {
            await idem.record({ scope, key: idemKey, requestHash, resourceType: 'agent', resourceId: actor.id, status: 201, snapshot: responseBody });
          }
          return { kind: 'created' as const, body: responseBody };
        });
      } catch (err) {
        // 并发兜底：slug 唯一约束冲突（不暴露 PG 原始错误）。
        if (isPgUniqueViolation(err, AI_ACTOR_SLUG_UQ)) {
          throw new AppError('conflict', { message: `slug 已存在: ${slug}` });
        }
        throw err;
      }
      if (result.kind === 'replay') {
        reply.code(result.status);
        return result.body;
      }
      deps.syncNotifier?.bump();
      reply.code(201);
      return result.body;
    },
  );

  app.get('/api/v1/agents', async (req) => {
    const query = req.query as { limit?: string; cursor?: string };
    const limit = parseIntQuery(query.limit, 50);
    const page = await deps.actorRepo.list({ limit, cursor: query.cursor });
    const profiles = await Promise.all(page.items.map((actor) => deps.profileRepo.getByAgent(actor.id)));
    return { agents: page.items.map((actor, index) => toAgentDto(actor, profiles[index])), next_cursor: page.next_cursor };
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
      agent: toAgentDto(actor, profile),
      profile: profile !== undefined ? toAgentProfileDto(profile) : null,
      runtime_config: runtime !== undefined ? toRuntimeConfigDto(runtime) : null,
    };
  });

  app.patch('/api/v1/agents/:id', {
    schema: { body: { type: 'object', minProperties: 1, additionalProperties: false,
      properties: {
        slug: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-z0-9-]+$' },
        name: { type: 'string', minLength: 1, maxLength: 100 },
      } } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const body = req.body as { slug?: string; name?: string };
    const slug = body.slug?.trim();
    const name = body.name?.trim();
    if (name === '') throw new AppError('validation_error', { message: 'name 不能为空', userMessage: '助手名称不能为空' });
    let row;
    try {
      row = await deps.tx.tx(async (client) => {
        const actors = new ActorRepository(client);
        const audit = new AuditLogRepository(client);
        const existing = await actors.findById(id);
        if (existing === undefined) throw new AppError('not_found', { message: `agent not found: ${id}` });
        const profile = await new AgentProfileRepository(client).getByAgent(id);
        const updated = await actors.update(id, { ...(slug !== undefined ? { slug } : {}), ...(name !== undefined ? { name } : {}) });
        await audit.create({ actor: 'user', action: 'agent.update', targetType: 'agent', targetId: id,
          before: toAgentDto(existing, profile), after: toAgentDto(updated!, profile), requestId: req.id, ip: req.ip });
        return updated!;
      });
    } catch (err) {
      if (isPgUniqueViolation(err, AI_ACTOR_SLUG_UQ)) {
        throw new AppError('conflict', { message: `slug 已存在: ${slug}`, userMessage: '这个助手标识已经被使用' });
      }
      throw err;
    }
    deps.syncNotifier?.bump();
    const profile = await deps.profileRepo.getByAgent(id);
    return { agent: toAgentDto(row, profile) };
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
      if (Object.keys(body).length === 0) {
        throw new AppError('validation_error', { message: '至少提供一项要更新的字段' });
      }
      if (hasConfigurationStatePatch(body.user_managed)) {
        throw new AppError('validation_error', {
          message: 'configuration_state 只能由配置完成接口更新',
          userMessage: '助手配置状态不能直接修改',
        });
      }
      const row = await deps.tx.tx(async (client) => {
        const actors = new ActorRepository(client);
        const profiles = new AgentProfileRepository(client);
        const audit = new AuditLogRepository(client);
        const actor = await actors.findById(id);
        if (actor === undefined) throw new AppError('not_found', { message: `agent not found: ${id}` });

        // 所有配置状态相关写路径共用锁序：事务 → agent_profile 行锁 → 合并/写入 → 审计。
        // 普通 PATCH 必须在锁后读取最新 user_managed，绝不复用事务外快照。
        await deps.testHooks?.beforeProfileLock?.('profile_update', id);
        const existing = await profiles.getByAgentForUpdate(id);
        await deps.testHooks?.afterProfileLock?.('profile_update', id);
        const existingUserManaged = setAgentConfigurationState(
          (existing?.userManaged as Record<string, unknown> | undefined) ?? {},
          readAgentConfigurationState(existing?.userManaged),
        );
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
        const updated = await profiles.upsert(merged);
        await audit.create({
          actor: 'user',
          action: 'agent.profile_update',
          targetType: 'agent_profile',
          targetId: id,
          before:
            existing !== undefined
              ? { system_prompt: existing.systemPrompt, user_managed: existing.userManaged }
              : undefined,
          after: { system_prompt: updated.systemPrompt, user_managed: updated.userManaged },
          requestId: req.id,
          ip: req.ip,
        });
        return updated;
      });
      deps.syncNotifier?.bump();
      reply.code(200);
      return { profile: toAgentProfileDto(row) };
    },
  );

  app.post('/api/v1/agents/:id/configuration/complete', async (req) => {
    const { id } = req.params as { id: string };
    const result = await deps.tx.tx(async (client) => {
      const actors = new ActorRepository(client);
      const profiles = new AgentProfileRepository(client);
      const runtimes = new RuntimeConfigRepository(client);
      const audit = new AuditLogRepository(client);
      const actor = await actors.findById(id);
      if (actor === undefined) throw new AppError('not_found', { message: `agent not found: ${id}` });
      await deps.testHooks?.beforeProfileLock?.('configuration_complete', id);
      const profile = await profiles.getByAgentForUpdate(id);
      await deps.testHooks?.afterProfileLock?.('configuration_complete', id);
      if (profile === undefined) throw new AppError('invalid_state', { message: 'agent profile missing' });
      if (readAgentConfigurationState(profile.userManaged) === 'ready') {
        return { changed: false as const, actor, profile };
      }
      const runtime = await runtimes.findByAgent(id);
      if (runtime === undefined) {
        throw new AppError('invalid_state', {
          message: 'agent runtime is not configured',
          userMessage: '请先完成 Runtime 与模型配置',
        });
      }
      const updated = await profiles.upsert({
        ...profile,
        userManaged: setAgentConfigurationState(profile.userManaged, 'ready'),
        lastEditedBy: 'user',
        updatedAt: new Date(),
      });
      await audit.create({
        actor: 'user',
        action: 'agent.configuration_complete',
        targetType: 'agent_profile',
        targetId: id,
        before: { configuration_state: readAgentConfigurationState(profile.userManaged) },
        after: { configuration_state: 'ready' },
        requestId: req.id,
        ip: req.ip,
      });
      return { changed: true as const, actor, profile: updated };
    });
    if (result.changed) deps.syncNotifier?.bump();
    return {
      agent: toAgentDto(result.actor, result.profile),
      profile: toAgentProfileDto(result.profile),
      configuration: { state: 'ready' },
    };
  });
}
