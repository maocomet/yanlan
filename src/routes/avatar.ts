import {requireSession} from './session-guard.js';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import { AuditLogRepository, UserAccountRepository } from '../repository/index.js';
import { type AvatarService } from '../avatar/index.js';
import { guardCursor, parseIntQuery, toAvatarAssetDto, toCurrentAvatarDto } from './dto.js';

export interface AvatarRouteDeps {
  service: AvatarService;
  auditRepo: AuditLogRepository;
  accountRepo: UserAccountRepository;
}

/**
 * Avatar 图库 API（顺序书 7.1 · 数据面）：
 * - POST /api/v1/avatar-assets：base64 JSON（§16 §13 ③；受 maxRequestBodyBytes 限制）→ 201；
 *   8.0（8-1）正式校验：大小上限 413 → 声明白名单 → 魔数与声明一致 → 尺寸解析 → 填充 width/height；
 *   **checksum 去重** → 同 checksum 已有 active → 200 + 既有 id（不重复写盘）；
 * - GET /api/v1/avatar-assets：active 资源游标分页（元数据，不含文件字节）；
 * - DELETE /api/v1/avatar-assets/:id：软删未使用资源（7-5）——active 且未被 agent_avatar_state/user_account
 *   引用（引用 → 409 avatar_in_use）；已 deleted → 幂等 204（历史保留）；不存在 → 404；
 * - GET /api/v1/agents/:id/avatar：当前头像状态 + 关联资源元数据；无 → null（§16 §12 ⑦，非 404）；
 * - GET /api/v1/avatar-assets/:id/content：从磁盘流式返回（§16 §12 ②：本关提供；active/deleted 均可读）。
 * 用户可通过已登录的 PUT /agents/:id/avatar 指定头像，复用状态与历史同事务写入。
 */
export function registerAvatarRoutes(app: FastifyInstance, deps: AvatarRouteDeps): void {
  const meAvatarDto = async () => {
    const account = await deps.accountRepo.getPrimary();
    if (account === undefined || account.avatarAssetId === null) return null;
    const asset = await deps.service.findAssetById(account.avatarAssetId);
    return {
      avatar_asset_id: account.avatarAssetId,
      updated_at: account.avatarUpdatedAt?.toISOString() ?? account.updatedAt.toISOString(),
      avatar_asset: asset === undefined ? null : toAvatarAssetDto(asset),
    };
  };

  app.get('/api/v1/me/avatar', async () => ({ avatar: await meAvatarDto() }));

  app.put('/api/v1/me/avatar', {
    schema: { body: { type: 'object', required: ['avatar_asset_id'], additionalProperties: false,
      properties: { avatar_asset_id: { type: 'string', minLength: 1, maxLength: 64 } } } },
  }, async (req) => {
    const { avatar_asset_id: avatarAssetId } = req.body as { avatar_asset_id: string };
    await deps.service.setUserAvatar(avatarAssetId, { requestId: req.id, ip: req.ip });
    return { avatar: await meAvatarDto() };
  });

  app.delete('/api/v1/me/avatar', async (req, reply) => {
    await deps.service.clearUserAvatar({ requestId: req.id, ip: req.ip });
    reply.code(204);
    return reply.send();
  });
  app.post(
    '/api/v1/avatar-assets',
    {
      bodyLimit: Math.ceil(deps.service.maxUploadBytes / 3) * 4 + 64 * 1024,
      schema: {
        body: {
          type: 'object',
          required: ['data_base64', 'mime_type'],
          additionalProperties: false,
          properties: {
            data_base64: { type: 'string', minLength: 1 },
            original_name: { type: 'string', maxLength: 255 },
            mime_type: { type: 'string', minLength: 1, maxLength: 100 },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { data_base64: string; original_name?: string; mime_type: string };
      const { created, asset } = await deps.service.upload({
        dataBase64: body.data_base64,
        originalName: body.original_name,
        mimeType: body.mime_type,
      });
      if (created) {
        await deps.auditRepo.create({
          actor: 'user',
          action: 'avatar_asset.upload',
          targetType: 'avatar_asset',
          targetId: asset.id,
          after: toAvatarAssetDto(asset),
          requestId: req.id,
          ip: req.ip,
        });
        reply.code(201);
        return { avatar_asset: toAvatarAssetDto(asset) };
      }
      // checksum 去重（§16 确认 §12 ④）：返回既有资源 200 + 既有 id，不重复写盘。
      reply.code(200);
      return { avatar_asset: toAvatarAssetDto(asset), deduped: true };
    },
  );

  app.get('/api/v1/avatar-assets', async (req) => {
    const query = req.query as { limit?: string; cursor?: string };
    const limit = parseIntQuery(query.limit, 50);
    guardCursor(query.cursor, 'conv');
    const page = await deps.service.listActive({ limit, cursor: query.cursor });
    return { avatar_assets: page.items.map(toAvatarAssetDto), next_cursor: page.next_cursor };
  });

  app.delete('/api/v1/avatar-assets/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await deps.service.softDelete(id, { requestId: req.id, ip: req.ip });
    switch (result.status) {
      case 'not_found':
        throw new AppError('not_found', { message: `avatar_asset not found: ${id}` });
      case 'in_use':
        // 7-5：被助手或本人头像引用（FK restrict）→ 409 avatar_in_use。
        throw new AppError('avatar_in_use', { message: `avatar_asset ${id} 正在被头像状态引用，不能删除` });
      case 'already_deleted':
        // 已 deleted → 幂等 204（历史保留；本关选择幂等而非 404，见报告）。
        reply.code(204);
        return reply.send();
      case 'deleted': {
        reply.code(204);
        return reply.send();
      }
    }
  });

  // 7-3：当前头像只读（不提供设置端点）；无状态 → null（§16 §12 ⑦）。
  app.get('/api/v1/agents/:id/avatar', async (req) => {
    const { id } = req.params as { id: string };
    const current = await deps.service.getCurrentAvatar(id);
    return { avatar: current !== undefined ? toCurrentAvatarDto(current) : null };
  });

  app.put('/api/v1/agents/:id/avatar', {
    schema:{body:{type:'object',required:['avatar_asset_id'],additionalProperties:false,properties:{avatar_asset_id:{type:'string',minLength:1,maxLength:64}}}},
  },async req=>{
    requireSession(req);
    const {id}=req.params as {id:string};
    const {avatar_asset_id}=req.body as {avatar_asset_id:string};
    await deps.service.setCurrentAvatar({agentId:id,avatarAssetId:avatar_asset_id,changedBy:'system',initiatedByUser:true,reason:'user_selected'});
    const current=await deps.service.getCurrentAvatar(id);
    return {avatar:current?toCurrentAvatarDto(current):null};
  });

  // §16 §12 ②：本关提供内容读取；active / deleted 均可读（历史头像可显示）；文件缺失 → 404。
  app.get('/api/v1/avatar-assets/:id/content', async (req, reply) => {
    const { id } = req.params as { id: string };
    const r = await deps.service.readContent(id);
    if (r === 'not_found') {
      throw new AppError('not_found', { message: `avatar_asset not found: ${id}` });
    }
    // 认证头像字节不得进入共享缓存、Service Worker 或跨账号复用缓存。
    reply.type(r.asset.mimeType).header('cache-control', 'private, no-store');
    return r.stream;
  });
}
