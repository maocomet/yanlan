import type { AvatarAssetRow } from '../repository/index.js';

/**
 * 7.1 Avatar 服务层共享类型。
 * 上传为 base64 JSON（§16 确认 §13 #3：零新依赖，受 maxRequestBodyBytes 限制）；
 * 上传输入/结果类型定义在 service.ts（`AvatarUploadInput` / `AvatarUploadResult`）。
 */

/** 软删结果（7-5 / 7-6）。 */
export type SoftDeleteResult =
  | { status: 'deleted'; asset: AvatarAssetRow }
  | { status: 'already_deleted' }
  | { status: 'in_use' }
  | { status: 'not_found' };

/** 当前头像读取结果（agent_avatar_state + 关联资源元数据；无 → undefined）。 */
export interface CurrentAvatarResult {
  agentId: string;
  avatarAssetId: string | null;
  /** DB 列 CHECK ('ai','system')；$inferSelect 推断为 string，此处保持 string。 */
  changedBy: string;
  changedAt: Date;
  asset?: AvatarAssetRow;
}
