import Fastify, { type FastifyInstance } from 'fastify';
import { GenerationCreateService } from '../chat/index.js';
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
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  IdempotencyRecordRepository,
  MessageRepository,
  MessageRevisionRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  SettingsRepository,
} from '../repository/index.js';
import { registerConversationRoutes } from '../routes/conversation.js';
import { registerGenerationRoutes } from '../routes/generation.js';
import { registerMessageEditRoutes } from '../routes/message-edit.js';
import { registerMessageRoutes } from '../routes/message.js';
import { registerSseRoutes } from '../sse/index.js';
import { ulid } from '../types/ulid.js';
import { applyAuth } from './plugins/auth.js';
import { applyErrorHandler } from './plugins/error-handler.js';
import { applyRequestId } from './plugins/request-id.js';
import { registerTestRoutes } from './__test/routes.js';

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
  /** 5.3+ 生成创建后的调度入口（5.4 编排注入；缺省 stub，本阶段只证明被调用）。 */
  generationExecutor?: (generationId: string) => void | Promise<void>;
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

    // 4.8 SSE 基础设施路由（transport / replay；正式 Generation API 属后续关卡）
    registerSseRoutes(app, {
      generationRepo: new GenerationRepository(opts.db),
      eventRepo: new GenerationEventRepository(opts.db),
      pingIntervalMs: opts.ssePingIntervalMs,
    });

    // 5.1 会话 / 消息 API（Chat Core 主链路输入侧）
    const tx: TransactionManager = new TransactionManager(opts.db);
    const conversationRepo = new ConversationRepository(opts.db);
    const messageRepo = new MessageRepository(opts.db);
    const revisionRepo = new MessageRevisionRepository(opts.db);
    const actorRepo = new ActorRepository(opts.db);
    const settingsRepo = new SettingsRepository(opts.db);

    registerConversationRoutes(app, { conversationRepo, messageRepo, actorRepo });
    registerMessageRoutes(app, { conversationRepo, messageRepo, revisionRepo, tx });
    registerMessageEditRoutes(app, { conversationRepo, messageRepo, revisionRepo, settingsRepo, tx });

    // 5.3 Generation 创建（Chat Core：Trigger 选择 + 快照 + single-active + Idempotency）
    const generationRepo = new GenerationRepository(opts.db);
    const triggerSelector = new TriggerSelector({ messages: messageRepo });
    const historyBuilder = new HistoryBuilder({
      generations: generationRepo,
      links: new GenerationMessageLinkRepository(opts.db),
    });
    const assembler = new ContextAssembler({
      agentProfile: new AgentProfileRepository(opts.db),
      triggerSelector,
      historyBuilder,
    });
    const generationCreateService = new GenerationCreateService({
      tx,
      conversationRepo,
      generationRepo,
      runtimeConfigRepo: new RuntimeConfigRepository(opts.db),
      providerConnectionRepo: new ProviderConnectionRepository(opts.db),
      externalRuntimeConfigRepo: new ExternalRuntimeConfigRepository(opts.db),
      messageRepo,
      assembler,
      executor: opts.generationExecutor,
      log: app.log,
    });
    registerGenerationRoutes(app, { createService: generationCreateService });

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
