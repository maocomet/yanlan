/**
 * 7.1 Avatar 领域层统一出口：本地磁盘存储 + 服务层（仓储/路由只依赖本层接口）。
 * 依赖方向：本层可 import repository（数据访问）；被 routes（管理 API）与 server（组合根）消费；
 * **不反向依赖 Runtime / Provider 协议**；不存 Secret。
 */
export { AvatarStorage } from './storage.js';
export { AvatarService, AVATAR_MAX_UPLOAD_BYTES } from './service.js';
export {
  detectImageType,
  isAllowedImageType,
  parseImageDimensions,
  ALLOWED_IMAGE_TYPES,
} from './mime.js';
export type { AllowedImageType, ImageDimensions } from './mime.js';
export type {
  AvatarAuditContext,
  AvatarMutationOperation,
  AvatarMutationTestHooks,
  AvatarServiceDeps,
  AvatarUploadInput,
  AvatarUploadResult,
} from './service.js';
export type { SoftDeleteResult, CurrentAvatarResult } from './types.js';
