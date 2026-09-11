import type { AvatarService } from '../avatar/index.js';
import type { AvatarAssetRow } from '../repository/index.js';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import type { ToolHandler } from './types.js';

/**
 * 7.2 内置 avatar 工具（ToolRegistry `builtin` 注册；经统一 Tool Runtime 接线，7-1）。
 *
 * 职责：
 * - `list_avatar_gallery`：返回当前 Agent 可选头像列表（active 资源元数据 + content_url 相对路径）；
 *   无资源 → 空列表（**非失败**）；
 * - `set_my_avatar`：**只改调用者自己**（7-2 身份边界）——只消费 `ctx.agentId`，**不接收 agent_id
 *   参数**（模型传 `agent_id` 也会被忽略）；`ctx.agentId` 缺失 → `tool_error`（"调用者身份缺失"）；
 *   校验 `avatar_asset_id` 存在且 `status='active'`（否则 `tool_error`）；调
 *   `AvatarService.setCurrentAvatar`（state + history **同事务**，changed_by='ai'，reason='set_my_avatar'）。
 *
 * Secret 边界（6-7）：不接触 Secret；返回元数据无密钥；错误 message 无敏感信息。
 * 不接真实 Provider（7.4 门禁）；本关经 6.2 既有 tool-loop（本地 Mock / fake 流）验证。
 */

/** 7.2 内置 avatar 工具名（7-8：加入 `BUILTIN_RESERVED_TOOL_NAMES`，MCP 不得占用）。 */
export const LIST_AVATAR_GALLERY_TOOL_NAME = 'list_avatar_gallery';
/** 7.2 内置 avatar 工具名（7-8：加入 `BUILTIN_RESERVED_TOOL_NAMES`，MCP 不得占用）。 */
export const SET_MY_AVATAR_TOOL_NAME = 'set_my_avatar';

/** 内置 `list_avatar_gallery` 工具声明（OpenAI 兼容 parameters；list 无参数）。 */
export const LIST_AVATAR_GALLERY_DECLARATION: RuntimeToolDeclaration = {
  name: LIST_AVATAR_GALLERY_TOOL_NAME,
  // CC private bridge only auto-runs declarations that are explicitly read-only.
  read_only_hint: true,
  description:
    '查看头像图库：返回当前 Agent 可选的头像资源列表（id / 名称 / 类型 / 大小 / 尺寸 / content_url），供 set_my_avatar 选择。',
  parameters: {
    type: 'object',
    properties: {},
  },
};

/** 内置 `set_my_avatar` 工具声明（OpenAI 兼容 parameters；只接收 avatar_asset_id，**不接收 agent_id**）。 */
export const SET_MY_AVATAR_DECLARATION: RuntimeToolDeclaration = {
  name: SET_MY_AVATAR_TOOL_NAME,
  // Deliberately not read-only: CC must obtain the narrow one-shot approval below.
  read_only_hint: false,
  description:
    '把当前 Agent 的头像设为图库中指定资源（只能修改调用者自己的头像；每次变更都会记录到头像变更历史）。',
  parameters: {
    type: 'object',
    properties: {
      avatar_asset_id: { type: 'string', description: '头像图库资源 id（list_avatar_gallery 返回的 id）' },
    },
    required: ['avatar_asset_id'],
  },
};

/** list_avatar_gallery 返回的单条资源元数据（DTO 不含 storage_key / checksum——磁盘细节不暴露）。 */
export interface ListAvatarGalleryItem {
  id: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  /** 相对路径（7.1 已提供 `GET /api/v1/avatar-assets/:id/content` 内容端点，§16 §12 ②）。 */
  content_url: string;
}

/** list_avatar_gallery 归一化结果。 */
export interface ListAvatarGalleryResult {
  avatar_assets: ListAvatarGalleryItem[];
}

/** 单页图库上限（v0.1 单用户图库一次取满单页上限；超量场景属第八/九关）。 */
export const LIST_AVATAR_GALLERY_LIMIT = 200;

/**
 * 创建 `list_avatar_gallery` ToolHandler（registered as `builtin`）。
 * 返回 active 资源元数据（id / original_name / mime_type / size_bytes / width / height / content_url）；
 * 无资源 → `{ avatar_assets: [] }`（completed，**非失败**）；查询失败 → `tool_error`（6-5，不终结 Generation）。
 */
export function createListAvatarGalleryHandler(service: AvatarService): ToolHandler {
  // 无参数工具：不消费 req/ctx（图库为共享 active 资源池，非 per-agent）。
  return async () => {
    try {
      const page = await service.listActive({ limit: LIST_AVATAR_GALLERY_LIMIT });
      const avatar_assets: ListAvatarGalleryItem[] = page.items.map((a) => ({
        id: a.id,
        original_name: a.originalName,
        mime_type: a.mimeType,
        size_bytes: a.sizeBytes,
        width: a.width,
        height: a.height,
        content_url: `/api/v1/avatar-assets/${a.id}/content`,
      }));
      const result: ListAvatarGalleryResult = { avatar_assets };
      return { status: 'completed', result };
    } catch {
      return { status: 'failed', error: { code: 'tool_error', message: '头像图库读取失败' } };
    }
  };
}

/**
 * 创建 `set_my_avatar` ToolHandler（registered as `builtin`）。
 *
 * 身份边界（7-2，安全核心）：
 * - **只消费 `ctx.agentId`**（执行归属 Agent，executor 注入）——不接收 / 不使用 `agent_id` 参数，
 *   模型传 `agent_id` 也被忽略，**无法越权改别的 Agent**；
 * - `ctx.agentId` 缺失 → `tool_error`（"调用者身份缺失"）；
 * - 校验 `avatar_asset_id` 存在且 `status='active'`（不存在 / 已软删 → `tool_error`）；
 * - 通过 `AvatarService.setCurrentAvatar` 落 `agent_avatar_state`（agent_id = ctx.agentId）+
 *   `agent_avatar_history`（changed_by='ai'，reason='set_my_avatar'）**同事务**。
 */
export function createSetMyAvatarHandler(service: AvatarService): ToolHandler {
  return async (req, ctx) => {
    const agentId = ctx.agentId;
    if (agentId === undefined || agentId === '') {
      return { status: 'failed', error: { code: 'tool_error', message: '调用者身份缺失' } };
    }
    // 只取 avatar_asset_id；显式忽略任何 agent_id 入参（7-2 禁止越权，无 agent_id 参数通道）。
    const args = (req.arguments ?? {}) as { avatar_asset_id?: unknown };
    const avatarAssetId = typeof args.avatar_asset_id === 'string' ? args.avatar_asset_id.trim() : '';
    if (avatarAssetId === '') {
      return { status: 'failed', error: { code: 'tool_error', message: 'set_my_avatar 缺少 avatar_asset_id 参数' } };
    }
    // 资源校验（7.1 服务层只做 state+history 同事务；存在性 + active 校验归工具 handler）。
    let asset: AvatarAssetRow | undefined;
    try {
      asset = await service.findAssetById(avatarAssetId);
    } catch {
      return { status: 'failed', error: { code: 'tool_error', message: '头像资源校验失败' } };
    }
    if (asset === undefined) {
      return { status: 'failed', error: { code: 'tool_error', message: `头像资源不存在: ${avatarAssetId}` } };
    }
    if (asset.status !== 'active') {
      return { status: 'failed', error: { code: 'tool_error', message: `头像资源已删除或不可用: ${avatarAssetId}` } };
    }
    try {
      await service.setCurrentAvatar({
        agentId,
        avatarAssetId,
        changedBy: 'ai',
        reason: 'set_my_avatar',
      });
    } catch {
      return { status: 'failed', error: { code: 'tool_error', message: '头像设置失败' } };
    }
    return {
      status: 'completed',
      result: { ok: true, agent_id: agentId, avatar_asset_id: avatarAssetId },
    };
  };
}
