import{validateContextConfiguration}from'../context/budget.js';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import {
  ActorRepository,
  AuditLogRepository,
  ExternalRuntimeConfigRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  RuntimeConfigRepository,
  type RuntimeConfigRow,
} from '../repository/index.js';
import type { KiroProcessManager } from '../kiro-acp/index.js';
import { KiroAcpError } from '../kiro-acp/index.js';
import { ulid } from '../types/ulid.js';
import { toRuntimeConfigDto } from './dto.js';

export interface RuntimeConfigRouteDeps {
  actorRepo: ActorRepository;
  runtimeConfigRepo: RuntimeConfigRepository;
  providerConnectionRepo: ProviderConnectionRepository;
  externalRuntimeConfigRepo: ExternalRuntimeConfigRepository;
  auditRepo: AuditLogRepository;
  /** 校验 model 在 provider_connection 下存在且 available（任务书 §2.2）。 */
  providerModelRepo: ProviderModelRepository;
  /**
   * 管理员显式使用未知自定义模型（ALLOW_CUSTOM_MODELS）——跳过存在/可用校验。
   * 缺省 false（严格校验）；仅管理员显式开启。
   */
  allowCustomModels: boolean;
  /** P1：Kiro CLI 受管运行时管理器（缺省或 disabled 时绑定 kiro-cli 一律 fail-closed）。 */
  kiroProcessManager?: KiroProcessManager;
  /** v0.2 Gate 6 §8.4：Agent runtime 变更 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
}

const RUNTIME_TYPES = ['openrouter', 'glm', 'external', 'deepseek', 'openai-compatible', 'kiro-cli'] as const;
type RuntimeType = (typeof RUNTIME_TYPES)[number];

/**
 * RuntimeConfig API（顺序书 5.7 · 配置管理）：
 * `PUT /api/v1/agents/:id/runtime`（upsert，`runtime_config_agent_id_uq` 每 Agent 至多一条）——
 * `runtime_type` / `provider_connection_id`（openrouter/glm/deepseek）或 `external_runtime_config_id`（external）/
 * `model` / `params` / `capabilities`。
 *
 * 语义（顺序书 5.7）：**更换 Runtime 不影响 AI 身份 / 聊天记录 / Profile / System Prompt**——
 * 本路由只写 `runtime_config`，不触碰 ai_actor / agent_profile / conversation / message。
 * 绑定的 provider_connection 必须存在且 `provider === runtime_type`（错配 → 409，防误绑）。
 */
export function registerRuntimeConfigRoutes(app: FastifyInstance, deps: RuntimeConfigRouteDeps): void {
  app.put(
    '/api/v1/agents/:id/runtime',
    {
      schema: {
        body: {
          type: 'object',
          required: ['runtime_type', 'model'],
          additionalProperties: false,
          properties: {
            runtime_type: { type: 'string', enum: [...RUNTIME_TYPES] },
            provider_connection_id: { type: 'string' },
            external_runtime_config_id: { type: 'string' },
            model: { type: 'string', minLength: 1 },
            params: { type: 'object' },
            capabilities: { type: 'object' },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as {
        runtime_type: string;
        provider_connection_id?: string;
        external_runtime_config_id?: string;
        model: string;
        params?: Record<string, unknown>;
        capabilities?: Record<string, unknown>;
      };
      const actor = await deps.actorRepo.findById(id);
      if (actor === undefined) {
        throw new AppError('not_found', { message: `agent not found: ${id}` });
      }
      const runtimeType = body.runtime_type as RuntimeType;
      if (!RUNTIME_TYPES.includes(runtimeType)) {
        throw new AppError('validation_error', { message: `runtime_type 非法：${body.runtime_type}` });
      }
      const model = body.model.trim();
      if (model === '') {
        throw new AppError('validation_error', { message: 'model 不能为空' });
      }
      const params = body.params ?? {};
      const capabilities = body.capabilities ?? {};
      if (typeof params !== 'object' || params === null || Array.isArray(params)) {
        throw new AppError('validation_error', { message: 'params 必须是对象' });
      }
      if (typeof capabilities !== 'object' || capabilities === null || Array.isArray(capabilities)) {
        throw new AppError('validation_error', { message: 'capabilities 必须是对象' });
      }
      // External Runtime remains generic when adapter is omitted. When explicitly present, only the
      // audited Claude Code adapter is accepted; typos must not silently skip cc_generation_run planning.
      if (
        runtimeType === 'external' &&
        Object.hasOwn(params, 'adapter') &&
        params.adapter !== 'claude-code'
      ) {
        throw new AppError('validation_error', {
          message: 'external runtime params.adapter 仅允许 claude-code 或省略',
          userMessage: 'External Runtime adapter 配置无效',
        });
      }

      // 绑定校验：provider-based（openrouter/glm/deepseek）↔ external ↔ kiro-cli 互斥。
      let providerConnectionId: string | null = null;
      let externalRuntimeConfigId: string | null = null;
      if (runtimeType === 'kiro-cli') {
        if (!deps.kiroProcessManager?.isEnabled()) {
          throw new AppError('provider_unconfigured', {
            message: 'kiro-cli provider is disabled',
            userMessage: 'Kiro CLI 提供商当前未启用',
          });
        }
        if (body.provider_connection_id !== undefined || body.external_runtime_config_id !== undefined) {
          throw new AppError('validation_error', {
            message: 'runtime_type=kiro-cli 不接受 provider_connection_id 或 external_runtime_config_id',
          });
        }
        if (capabilities.tools === true && !deps.kiroProcessManager.isToolsEnabled()) {
          throw new AppError('validation_error', {
            message: 'kiro-cli P1 does not support tools or MCP',
            userMessage: 'Kiro CLI 当前版本暂不支持工具或 MCP 调用',
          });
        }
        try {
          await deps.kiroProcessManager.validateModel(model);
        } catch (err) {
          if (err instanceof KiroAcpError) {
            throw new AppError(err.kind === 'disabled' || err.kind === 'auth' ? 'provider_unconfigured' : 'validation_error', {
              message: err.message,
              userMessage: err.userMessage,
            });
          }
          throw err;
        }
      } else if (runtimeType === 'external') {
        if (body.external_runtime_config_id === undefined) {
          throw new AppError('validation_error', { message: 'runtime_type=external 需要 external_runtime_config_id' });
        }
        if (body.provider_connection_id !== undefined) {
          throw new AppError('validation_error', { message: 'runtime_type=external 不接受 provider_connection_id' });
        }
        const ext = await deps.externalRuntimeConfigRepo.findById(body.external_runtime_config_id);
        if (ext === undefined) {
          throw new AppError('not_found', { message: `external_runtime_config not found: ${body.external_runtime_config_id}` });
        }
        externalRuntimeConfigId = body.external_runtime_config_id;
      } else {
        if (body.provider_connection_id === undefined) {
          throw new AppError('validation_error', { message: `runtime_type=${runtimeType} 需要 provider_connection_id` });
        }
        if (body.external_runtime_config_id !== undefined) {
          throw new AppError('validation_error', { message: `runtime_type=${runtimeType} 不接受 external_runtime_config_id` });
        }
        const conn = await deps.providerConnectionRepo.findById(body.provider_connection_id);
        if (conn === undefined) {
          throw new AppError('not_found', { message: `provider_connection not found: ${body.provider_connection_id}` });
        }
        if (conn.provider !== runtimeType) {
          throw new AppError('conflict', {
            message: `provider_connection.provider (${conn.provider}) 与 runtime_type (${runtimeType}) 不匹配`,
            userMessage: 'Provider 连接与 Runtime 类型不匹配，请检查配置',
          });
        }
        // 任务书 §2.2：保存 runtime_config 时校验 model_id 在该 connection 下存在且 available。
        // 管理员显式使用未知自定义模型需打开 ALLOW_CUSTOM_MODELS（单独开关，缺省关）；开关关闭时
        // 未知 / 已不可用模型 → 400 validation_error（fail-closed，防止前端用显示名或停用模型）。
        if (!deps.allowCustomModels && runtimeType !== 'openai-compatible') {
          const pm = await deps.providerModelRepo.findByConnectionAndModel(conn.id, model);
          if (pm === undefined || pm.available === 0) {
            throw new AppError('validation_error', {
              message: `model "${model}" 在 connection ${conn.id} 下不存在或不可用`,
              userMessage: '所选模型在该 Provider 连接下不可用，请先刷新模型列表',
            });
          }
        }
        providerConnectionId = body.provider_connection_id;
      }

      validateContextConfiguration(capabilities);
      if(params.generation_timeout_ms!==undefined&&(!Number.isSafeInteger(params.generation_timeout_ms)||Number(params.generation_timeout_ms)<1000||Number(params.generation_timeout_ms)>1800000))throw new AppError('validation_error',{message:'generation_timeout_ms must be 1000..1800000'});
      if(params.api_mode!==undefined&&!['chat-completions','responses'].includes(String(params.api_mode)))throw new AppError('validation_error',{message:'Unsupported API protocol'});
      if(params.api_mode==='responses'&&runtimeType!=='openai-compatible')throw new AppError('validation_error',{message:'Responses must use an explicitly configured compatible provider',userMessage:'Responses 协议请使用明确支持该接口的通用提供商'});
      const existing = await deps.runtimeConfigRepo.findByAgent(id);
      let row: RuntimeConfigRow | undefined;
      if (existing !== undefined) {
        row = await deps.runtimeConfigRepo.update(existing.id, {
          runtimeType,
          providerConnectionId,
          externalRuntimeConfigId,
          model,
          params,
          capabilities,
        });
      } else {
        const now = new Date();
        row = await deps.runtimeConfigRepo.create({
          id: ulid(),
          agentId: id,
          runtimeType,
          providerConnectionId,
          externalRuntimeConfigId,
          model,
          params,
          capabilities,
          createdAt: now,
          updatedAt: now,
        });
      }

      await deps.auditRepo.create({
        actor: 'user',
        action: 'agent.runtime_update',
        targetType: 'runtime_config',
        targetId: row!.id,
        before: existing !== undefined ? toRuntimeConfigDto(existing) : undefined,
        after: toRuntimeConfigDto(row!),
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(200);
      return { runtime_config: toRuntimeConfigDto(row!) };
    },
  );
}
