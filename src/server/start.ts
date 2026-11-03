import{sql}from'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { loadConfig, type AppConfig } from '../config/index.js';
import { createDb, type Database } from '../db/db.js';
import { createSecretStore, type SecretStore } from '../secret/index.js';
import { getAndroidPush, getWakeupRunner, getRotationRunner, buildApp, getAvatarToolApprovals, getHydrateMcpTools, getRecoverOrphans } from './app.js';
import { AuditLogRepository } from '../repository/audit-log.js';
import { BridgeGenerationRegistry, PrivateToolRuntimeServer, PrivateToolRuntimeService } from '../mcp-bridge/index.js';

export interface StartAppOptions {
  config?: AppConfig;
  logger?: boolean;
  /** 注入 Drizzle（测试用 chat_backend_test 等）；缺省从 config.databaseUrl 建业务池。 */
  db?: Database;
  /** 注入 SecretStore（测试用 InMemorySecretStore）；缺省从 config.secretMasterKey 构造。 */
  secretStore?: SecretStore;
  /** 跳过启动恢复（注入 db 但不需要 boot 恢复语义的测试）。缺省 false。 */
  skipRecovery?: boolean;
}

/**
 * 应用启动路径（生产 `server/index.ts` 与"接近真实 boot"的集成测试共用，5.4 Review B）：
 * 1. 装配 db（注入或从 `config.databaseUrl` 建业务连接池）+ secretStore（注入或从
 *    `config.secretMasterKey` 构造）；
 * 2. `buildApp`（DB 业务路由 + 生命周期编排就绪）；
 * 3. `app.ready()`（boot 完成）；
 * 4. **启动恢复 recoverOrphans 执行一次**——在 DB ready 后、**正式接受业务请求前**：
 *    遗留 active Generation（pending/running/streaming）→ `failed`(stream_interrupted)，
 *    释放 active 锁、Trigger 保持未回答，**不调用 Runtime、不重放旧 outbound**；
 *    恢复失败 → 抛错（启动 fail-fast / unhealthy，**不静默忽略**）。
 * 返回已 ready 的 app，由调用方 `listen`。
 */
export async function startApp(opts: StartAppOptions = {}): Promise<FastifyInstance> {
  const config = opts.config ?? loadConfig();

  let pool: pg.Pool | null = null;
  let db = opts.db;
  if (db === undefined && config.databaseUrl !== undefined) {
    pool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 10,
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: 10_000,
    });
    db = createDb(pool);
  }
  const secretStore =
    opts.secretStore ?? (config.secretMasterKey !== undefined ? createSecretStore(config.secretMasterKey) : undefined);

  const checkPools:pg.Pool[]=[];
  if(!!config.memoryCheckReaderDatabaseUrl!==!!config.memoryCheckWorkerDatabaseUrl)throw new Error('Memory checkup requires both restricted database connections');
  const checkDb=(url:string)=>{const p=new pg.Pool({connectionString:url,max:2,connectionTimeoutMillis:3000});checkPools.push(p);return createDb(p);};
  const checkDbs=config.memoryCheckReaderDatabaseUrl&&config.memoryCheckWorkerDatabaseUrl?{reader:checkDb(config.memoryCheckReaderDatabaseUrl),writer:checkDb(config.memoryCheckWorkerDatabaseUrl),close:async()=>{for(const p of checkPools)await p.end();}}:undefined;
  // Keep pool handles for lifecycle cleanup; never log connection strings.
  const bridgeRegistry = new BridgeGenerationRegistry();
  const app = buildApp({
    config,
    logger: opts.logger ?? true,
    db,
    secretStore,
    bridgeRegistry,
    memoryCheckDatabases:checkDbs,
  });
  if (pool !== null) {
    app.addHook('onClose', async () => {
      await pool!.end();
    });
  }
  if ((config.toolRuntimeSocket === undefined) !== (config.toolRuntimeToken === undefined)) {
    throw new Error('YANLAN_TOOL_RUNTIME_SOCKET and YANLAN_TOOL_RUNTIME_TOKEN must be configured together');
  }
  let privateServer: PrivateToolRuntimeServer | undefined;
  if (config.toolRuntimeSocket !== undefined && config.toolRuntimeToken !== undefined) {
    if (db === undefined) throw new Error('private Tool Runtime requires the application database');
    const auditRepo = new AuditLogRepository(db);
    privateServer = new PrivateToolRuntimeServer({
      serviceToken: config.toolRuntimeToken,
      service: new PrivateToolRuntimeService({
        registry: bridgeRegistry,
        approvals: getAvatarToolApprovals(app),
        audit: async (record) => {
          await auditRepo.create({
            actor: 'ai', actorAgentId: record.agentId, action: 'cc_bridge.tool_call',
            targetType: 'tool_call', targetId: record.toolCallId,
            after: { generation_id: record.generationId, tool_name: record.toolName, status: record.status, error_code: record.errorCode },
          });
        },
      }),
    });
    const serverToClose = privateServer;
    app.addHook('onClose', async () => { await serverToClose.close(); });
  }

  await app.ready();
  if (privateServer !== undefined && config.toolRuntimeSocket !== undefined) {
    await privateServer.listen(config.toolRuntimeSocket);
  }

  if (!(opts.skipRecovery ?? false)) {
    const recover = getRecoverOrphans(app);
    if (recover !== undefined) {
      const n = await recover(); // 失败 → 抛错 → fail-fast
      app.log.info({ recovered: n }, 'startup orphan generation recovery complete');
    }
  }

  // 6.5（点 8）：启动 MCP 工具 Registry 水合——从 enabled server cached_tools 恢复 handler（无真实出站）。
  // 在 DB ready 后、接受请求前执行；失败 → fail-fast（与孤儿恢复一致）。
  const hydrate = getHydrateMcpTools(app);
  if (hydrate !== undefined) {
    const h = await hydrate();
    app.log.info({ servers: h.servers, toolsSeen: h.toolsSeen }, 'startup MCP tool registry hydration complete');
  }

  if(!config.readOnlyMode&&db){await db.execute(sql`UPDATE rotation_task_v1 SET cancel_requested=true,status='cancelled',stage='legacy_schedule_retired',finished_at=now(),updated_at=now(),events=events||jsonb_build_array(jsonb_build_object('stage','legacy_schedule_retired','at',now())) WHERE mode IN ('midnight','manual') AND status IN ('queued','waiting','retry_wait','running')`);getRotationRunner(app)?.start();getWakeupRunner(app)?.start();getAndroidPush(app)?.loop.start();}
  return app;
}
