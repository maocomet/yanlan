/**
 * v0.2 Gate 3 附件领域层统一出口：磁盘存储 + 服务层（仓储/路由只依赖本层接口）。
 * 依赖方向：本层可 import repository（数据访问）；被 routes（Gate 3b）与 server（组合根）消费；
 * 不存 Secret；不暴露磁盘绝对路径 / storage_key 之外的布局细节。
 */
export { AttachmentStorage, MIME_PROBE_HEADER_BYTES } from './storage.js';
export { AttachmentService, sanitizeFilename } from './service.js';
export type {
  AttachmentServiceDeps,
  AttachmentUploadInput,
  AttachmentUploadResult,
  AttachmentDeleteResult,
  AttachmentDeleteContext,
  AttachmentMutationTestHooks,
} from './service.js';
export {
  detectAttachmentType,
  isSupportedAttachmentType,
  SUPPORTED_ATTACHMENT_TYPES,
} from './mime.js';
export type { DetectedAttachmentType } from './mime.js';
export { probeImageDimensions, probePdfPages, probeAudioDuration } from './probe.js';
export type { ProbeOptions } from './probe.js';
export type { AttachmentKind, AttachmentStatus, DerivativeKind, DerivativeStatus, AttachmentLimits } from './types.js';
