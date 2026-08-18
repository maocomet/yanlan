import Fastify, { type FastifyInstance } from 'fastify';
import {
  GenerationAbortService,
  GenerationCreateService,
  GenerationLifecycleService,
  GenerationRetryService,
  GenerationRunRegistry,
} from '../chat/index.js';
import { ContextAssembler, HistoryBuilder, TriggerSelector } from '../context/index.js';
import { loadConfig, type AppConfig } from '../config/index.js';
import { type Database, TransactionManager } from '../db/db.js';
import { checkDatabase, createDbPool } from '../db/client.js';
import { registerHealthRoutes } from '../health/routes.js';
import { applyIdempotency, IdempotencyService } from '../idempotency/index.js';
import { loggerOptions } from '../log/logger.js';
import {
  ActorRepository,
  AgentProfileRepository,
  AuditLogRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  IdempotencyRecordRepository,
  MessageRepository,
  MessageRevisionRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  SettingsRepository,
} from '../repository/index.js';
import {
  ChatRuntimeError,
  createExternalRuntimeChatRuntimeFromConfig,
  createGlmRuntimeFromSnapshot,
  createOpenRouterRuntimeFromSnapshot,
  RuntimeRegistry,
  type GlmSnapshotInput,
  type OpenRouterSnapshotInput,
} from '../runtime/index.js';
import type { SecretStore } from '../secret/SecretStore.js';
import { ProviderConnectionSecretService } from '../secret/index.js';
import { registerAgentRoutes } from '../routes/agent.js';
import { registerConversationRoutes } from '../routes/conversation.js';
import { registerGenerationRoutes } from '../routes/generation.js';
import { registerMessageEditRoutes } from '../routes/message-edit.js';
import { registerMessageRoutes } from '../routes/message.js';
import { registerProviderConnectionRoutes } from '../routes/provider-connection.js';
import { registerRuntimeConfigRoutes } from '../routes/runtime-config.js';
import { GenerationEventBus, registerSseRoutes } from '../sse/index.js';
import { ulid } from '../types/ulid.js';
import { applyAuth } from './plugins/auth.js';
import { applyErrorHandler } from './plugins/error-handler.js';
import { applyRequestId } from './plugins/request-id.js';
import { registerTestRoutes } from './__test/routes.js';

/** 启动恢复（orphan Generation）handle 挂在 app 上的 key（5.4 Review B：接入真实启动路径）。 */
export const APP_RECOVER_ORPHANS = Symbol.for('yanlan.app.recoverOrphans');

/** 从 FastifyInstance 取启动恢复 handle（未启用生命周期 → undefined）。 */
export function getRecoverOrphans(app: FastifyInstance): (() => Promise<number>) | undefined {
  return (app as unknown as Record<symbol, unknown>)[APP_RECOVER_ORPHANS] as
    | (() => Promise<number>)
    | undefined;
}

/**
 * 5.4 snapshot 感知 RuntimeRegistry：external 工厂按 Generation `runtime_snapshot` 冻结值
 * （base_url / auth_token_ref）+ SecretStore(ref) 构造 runtime，**不重读 mutable config**。
 * 5.8：注册 `openrouter` 工厂（需 `resolveOpenRouterApiKey` 回调，见 buildApp）；
 * 5.9：注册 `glm` 工厂（需 `resolveGlmApiKey` 回调，见 buildApp）；
 * 提供回调才注册，否则 registry.get('openrouter'/'glm') 抛 provider_unconfigured fail-closed。
 */
export function createSnapshotRuntimeRegistry(
  secretStore: SecretStore,
  opts: {
    resolveOpenRouterApiKey?: (ref: string) => Promise<string>;
    resolveGlmApiKey?: (ref: string) => Promise<string>;
  } = {},
): RuntimeRegistry {
  const registry = new RuntimeRegistry();
  registry.register('external', (config) => {
    const snapshot = config as { base_url?: string | null; auth_token_ref?: string | null } | undefined;
    if (snapshot === undefined) {
      throw new ChatRuntimeError('runtime_unavailable', 'external runtime requires generation runtime_snapshot');
    }
    return createExternalRuntimeChatRuntimeFromConfig(
      { name: 'external-runtime', baseUrl: snapshot.base_url ?? null, authTokenRef: snapshot.auth_token_ref ?? null },
      secretStore,
    );
  });
  if (opts.resolveOpenRouterApiKey !== undefined) {
    registry.register('openrouter', (config) => {
      const snapshot = config as OpenRouterSnapshotInput | undefined;
      if (snapshot === undefined) {
        throw new ChatRuntimeError('runtime_unavailable', 'openrouter runtime requires generation runtime_snapshot');
      }
      // 5.7 Final Review：resolveApiKeyByRefOrThrow 对非法/已撤销 ref fail-closed（provider_unconfigured），
      // factory 包装为 ChatRuntimeError('runtime_unavailable')（同一信封），零 outbound。
      return createOpenRouterRuntimeFromSnapshot(snapshot, { resolveApiKey: opts.resolveOpenRouterApiKey! });
    });
  }
  if (opts.resolveGlmApiKey !== undefined) {
    registry.register('glm', (config) => {
      const snapshot = config as GlmSnapshotInput | undefined;
      if (snapshot === undefined) {
        throw new ChatRuntimeError('runtime_unavailable', 'glm runtime requires generation runtime_snapshot');
      }
      // 5.7 Final Review fail-closed 同 openrouter：resolveApiKeyByRefOrThrow 对非法/已撤销 ref
      // 抛 provider_unconfigured，factory 包装为 ChatRuntimeError('runtime_unavailable')，零 outbound。
      return createGlmRuntimeFromSnapshot(snapshot, { resolveApiKey: opts.resolveGlmApiKey! });
    });
  }
  return registry;
}

export interface BuildAppOptions {
  /** 未提供时从 process.env 加载 */
  config?: AppConfig;
  /** logger=false 关闭 pino（测试静音）；默认按 config 开启 */
  logger?: boolean;
  /** 覆盖 readyz DB 检查（测试注入 mock；默认用真实 pg pool `SELECT 1`） */
  dbCheck?: () => Promise<boolean>;
  /** 注入 Drizzle 实例（4.7+：Idempotency 持久化 / Repository 使用）。测试注入 chat_backend_test。 */
  db?: Database;
  /** 幂等保留窗口（小时），默认 24（第二关 §5.23）。 */
  idempotencyRetentionHours?: number;
  /** SSE ping 心跳间隔（ms），默认 15000（测试注入缩短）。 */
  ssePingIntervalMs?: number;
  /** 5.4 SSE live 空闲轮询（ms），默认 2000。 */
  sseChannelIdleMs?: number;
  /** 5.4 in-process per-generation 实时总线（缺省新建）。 */
  bus?: GenerationEventBus;
  /** 5.4 SecretStore（提供时启用生命周期编排；缺省不启用，external 无法解析 token）。 */
  secretStore?: SecretStore;
  /** 5.4 snapshot 感知 RuntimeRegistry（缺省按 secretStore 构造 external）。 */
  runtimeRegistry?: RuntimeRegistry;
  /** 5.3+ 生成创建后的调度入口（优先显式注入；缺省用 5.4 生命周期 executor）。 */
  generationExecutor?: (generationId: string) => void | Promise<void>;
  /** 5.7 ProviderConnectionSecretService（优先显式注入；缺省按 secretStore + fetch 构造）。 */
  providerConnectionService?: ProviderConnectionSecretService;
  /** 5.7 连接测试 fetch（测试注入 fake 端点模拟成功/失败；缺省用 global fetch）。 */
  providerConnectionFetch?: typeof fetch;
  /** 5.7 连接测试超时（ms），缺省 10s。 */
  providerConnectionTestTimeoutMs?: number;
}

/**
 * 构建 Fastify 应用实例（不含启动监听）。
 * 4.1：配置加载、结构化日志（脱敏）、request_id 贯穿、统一错误信封、healthz/readyz/meta。
 * 4.4：DATABASE_URL 存在时创建最小 pg 连接池供 readyz `SELECT 1` 使用。
 * 4.7：注入 `db` 时启用 Idempotency 基础设施；`nodeEnv === 'test'` 时注册 `/__test/*` fixture 路由。
 */
export function buildApp(opts: BuildAppOptions = {}): FastifyInstance {
  const config = opts.config ?? loadConfig();
  const startedAt = new Date();

  const app = Fastify({
    logger: opts.logger === false ? false : loggerOptions(config),
    genReqId: () => ulid(),
    requestIdHeader: false,
    bodyLimit: config.maxRequestBodyBytes,
  });

  const dbPool = createDbPool(config.databaseUrl);
  const checkDb = opts.dbCheck ?? (dbPool !== null ? () => checkDatabase(dbPool) : undefined);

  applyRequestId(app);
  applyErrorHandler(app);
  applyAuth(app, config);

  registerHealthRoutes(app, { config, startedAt, checkDb });

  // 4.7 Idempotency：仅在注入 db 时启用（测试注入 chat_backend_test；生产未接业务路由不使用）
  if (opts.db !== undefined) {
    const idempotencyService = new IdempotencyService(
      new IdempotencyRecordRepository(opts.db),
      opts.idempotencyRetentionHours ?? 24,
    );
    applyIdempotency(app, { service: idempotencyService });

    // 5.4 in-process per-generation 实时总线（SSE live 订阅 + 编排发布共用）
    const bus = opts.bus ?? new GenerationEventBus();
    const tx: TransactionManager = new TransactionManager(opts.db);
    const conversationRepo = new ConversationRepository(opts.db);
    const messageRepo = new MessageRepository(opts.db);
    const revisionRepo = new MessageRevisionRepository(opts.db);
    const actorRepo = new ActorRepository(opts.db);
    const settingsRepo = new SettingsRepository(opts.db);
    const generationRepo = new GenerationRepository(opts.db);
    const linkRepo = new GenerationMessageLinkRepository(opts.db);
    const usageRepo = new GenerationUsageRepository(opts.db);
    const eventRepo = new GenerationEventRepository(opts.db);
    // 5.7 / 5.8：ProviderConnection 仓储 + 通用 Secret persistence service（5.8 OpenRouter factory 解析 key_ref 用）。
    const providerConnRepo = new ProviderConnectionRepository(opts.db);
    const providerConnectionService =
      opts.providerConnectionService ??
      (opts.secretStore !== undefined
        ? new ProviderConnectionSecretService(providerConnRepo, opts.secretStore, {
            fetchImpl: opts.providerConnectionFetch,
            timeoutMs: opts.providerConnectionTestTimeoutMs,
          })
        : undefined);

    // 4.8 SSE 基础设施路由 + 5.4 live 实时接线（transport / replay / seamless handoff）。
    // bus 仅在实际发布方存在（生命周期已启用 / 显式注入）时启用 live；否则退化 4.8 重放+ping
    // （保持 4.8 既有 fixture 测试语义：事件经 append 落库、不依赖 bus 发布）。
    registerSseRoutes(app, {
      generationRepo,
      eventRepo,
      pingIntervalMs: opts.ssePingIntervalMs,
      bus: opts.secretStore !== undefined || opts.bus !== undefined ? bus : undefined,
      channelIdleMs: opts.sseChannelIdleMs,
    });

    // 5.1 会话 / 消息 API（Chat Core 主链路输入侧）
    registerConversationRoutes(app, { conversationRepo, messageRepo, actorRepo });
    registerMessageRoutes(app, { conversationRepo, messageRepo, revisionRepo, tx });
    registerMessageEditRoutes(app, { conversationRepo, messageRepo, revisionRepo, settingsRepo, tx });

    // 5.3 Generation 创建（Chat Core：Trigger 选择 + 快照 + single-active + Idempotency）
    const triggerSelector = new TriggerSelector({ messages: messageRepo });
    const historyBuilder = new HistoryBuilder({ generations: generationRepo, links: linkRepo });
    const assembler = new ContextAssembler({
      agentProfile: new AgentProfileRepository(opts.db),
      triggerSelector,
      historyBuilder,
    });

    // 5.4 生命周期编排：提供 secretStore 时启用（external runtime 经 snapshot + SecretStore(ref) 解析）。
    // 5.5 Review A/B：generation-scoped run control——executor 与 abort 共享**同一** GenerationRunRegistry。
    const runRegistry = new GenerationRunRegistry();
    let lifecycle: GenerationLifecycleService | undefined;
    let registry: RuntimeRegistry | undefined;
    if (opts.secretStore !== undefined) {
      // 5.8：注册 openrouter 工厂；5.9：注册 glm 工厂。均经 ProviderConnectionSecretService.
      // resolveApiKeyByRefOrThrow 解析 snapshot 冻结的 key_ref，fail-closed（非法/已撤销 → provider_unconfigured，
      // 零 outbound）。
      const resolveKeyByRef = (ref: string): Promise<string> => {
        if (providerConnectionService === undefined) {
          throw new ChatRuntimeError('runtime_unavailable', 'no provider connection service available');
        }
        return providerConnectionService.resolveApiKeyByRefOrThrow(ref);
      };
      registry =
        opts.runtimeRegistry ??
        createSnapshotRuntimeRegistry(opts.secretStore, {
          resolveOpenRouterApiKey: resolveKeyByRef,
          resolveGlmApiKey: resolveKeyByRef,
        });
      lifecycle = new GenerationLifecycleService({
        tx,
        generationRepo,
        linkRepo,
        messageRepo,
        usageRepo,
        eventRepo,
        bus,
        registry,
        secretStore: opts.secretStore,
        runRegistry,
        log: app.log,
      });
      // 5.4 Review B：启动恢复 handle 挂到 app（startApp / 生产启动在 DB ready 后、接受请求前调用）。
      (app as unknown as Record<symbol, unknown>)[APP_RECOVER_ORPHANS] = () => lifecycle!.recoverOrphans();
    }
    const executor = opts.generationExecutor ?? lifecycle?.executor;

    const generationCreateService = new GenerationCreateService({
      tx,
      conversationRepo,
      generationRepo,
      runtimeConfigRepo: new RuntimeConfigRepository(opts.db),
      providerConnectionRepo: new ProviderConnectionRepository(opts.db),
      externalRuntimeConfigRepo: new ExternalRuntimeConfigRepository(opts.db),
      messageRepo,
      assembler,
      executor,
      log: app.log,
    });
    // 5.5 abort：与生命周期共用 runRegistry（取消 executor 注册的同一 handle）+ bus。
    const abortService =
      lifecycle !== undefined
        ? new GenerationAbortService({
            tx,
            generationRepo,
            bus,
            runRegistry,
            log: app.log,
          })
        : undefined;
    // 5.6 retry：复用原 Generation 快照创建子 Generation（executor 缺省同上，commit 后调度）。
    const retryService = new GenerationRetryService({
      tx,
      generationRepo,
      conversationRepo,
      messageRepo,
      linkRepo,
      executor,
      log: app.log,
    });
    registerGenerationRoutes(app, {
      createService: generationCreateService,
      retryService,
      generationRepo,
      linkRepo,
      messageRepo,
      usageRepo,
      abortService,
    });

    // 5.7 配置管理与通用 Secret persistence adapter（Agent / RuntimeConfig / ProviderConnection）。
    // 写操作记 AuditLog；ProviderConnection 需 SecretStore 才能加密落库（未提供则不注册该组路由）。
    const auditRepo = new AuditLogRepository(opts.db);
    const profileRepo = new AgentProfileRepository(opts.db);
    const runtimeConfigRepo = new RuntimeConfigRepository(opts.db);
    const externalRuntimeConfigRepo = new ExternalRuntimeConfigRepository(opts.db);
    registerAgentRoutes(app, {
      tx,
      actorRepo,
      profileRepo,
      auditRepo,
      runtimeConfigRepo,
      providerConnectionRepo: providerConnRepo,
      externalRuntimeConfigRepo,
    });
    registerRuntimeConfigRoutes(app, {
      actorRepo,
      runtimeConfigRepo,
      providerConnectionRepo: providerConnRepo,
      externalRuntimeConfigRepo,
      auditRepo,
    });
    if (providerConnectionService !== undefined) {
      registerProviderConnectionRoutes(app, { service: providerConnectionService, auditRepo });
    }

    // test-only fixture 路由：仅 NODE_ENV=test 注册；production 不可达（4.7 验收项）
    if (config.nodeEnv === 'test') {
      registerTestRoutes(app, { idempotencyService });
    }
  }

  if (dbPool !== null) {
    app.addHook('onClose', async () => {
      await dbPool.end();
    });
  }

  return app;
}
