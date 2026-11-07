import { createHash } from 'node:crypto';
import { detectAttachmentType } from '../attachment/mime.js';
import { AppError } from '../errors/AppError.js';
import type { ExternalImageInput } from '../external/protocol.js';
import type { NormalizedInputMessage } from '../runtime/types.js';

// Application transport limits, not claims about a model's context window.
export const CC_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const CC_MAX_TOTAL_IMAGE_BYTES = 30 * 1024 * 1024;
export const CC_MAX_IMAGES = 20;
// 30 MiB of images expands to 40 MiB in base64; retain bounded room for text/JSON.
export const CC_MAX_REQUEST_BYTES = 48 * 1024 * 1024;
export type CcInputBlock = { type: 'text'; text: string } | ExternalImageInput;

export function ccSupportsImages(model: string): boolean {
  return model === 'claude-opus-5-5' || model === 'claude-sonnet-4-5-20250929';
}
function invalid(): never {
  throw new AppError('attachment_invalid', { message: 'Invalid Claude P image input', userMessage: '图片内容或格式无效，请重新上传 PNG、JPEG 或 WebP 图片' });
}
function tooLarge(): never {
  throw new AppError('attachment_too_large', { message: 'Claude P image transport limit exceeded', userMessage: 'Claude P 每张图片最多 5 MiB，每次最多 20 张、合计 30 MiB，请减少图片后重试' });
}
/** No URLs, paths or arbitrary content blocks cross this boundary. */
export function validateCcImages(value: unknown): ExternalImageInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid();
  if (value.length > CC_MAX_IMAGES) tooLarge();
  let total = 0;
  return value.map((item: unknown) => {
    if (!item || typeof item !== 'object') invalid();
    const image = item as ExternalImageInput;
    const source = image.source;
    if (image.type !== 'image' || !source || source.type !== 'base64'
      || !['image/png','image/jpeg','image/webp'].includes(source.media_type) || typeof source.data !== 'string') invalid();
    if (source.data.length > 4 * Math.ceil(CC_MAX_IMAGE_BYTES / 3)) tooLarge();
    if (source.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(source.data)) invalid();
    const bytes = Buffer.from(source.data, 'base64');
    if (bytes.toString('base64') !== source.data || detectAttachmentType(bytes)?.mimeType !== source.media_type) invalid();
    total += bytes.length;
    if (bytes.length > CC_MAX_IMAGE_BYTES || total > CC_MAX_TOTAL_IMAGE_BYTES) tooLarge();
    return { type: 'image', source: { type: 'base64', media_type: source.media_type, data: source.data } };
  });
}
export function ccMessageImages(message: NormalizedInputMessage): ExternalImageInput[] {
  return validateCcImages((message.parts ?? []).flatMap(part => {
    if (part.type !== 'image') return [];
    const match = /^data:(image\/(?:png|jpeg|webp));base64,(.*)$/.exec(part.dataUrl ?? '');
    if (!match || match[1] !== part.mimeType) invalid();
    const bytes = Buffer.from(match[2]!, 'base64');
    if ((part.sizeBytes !== undefined && bytes.length !== part.sizeBytes)
      || (part.sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== part.sha256)) invalid();
    return [{ type: 'image' as const, source: { type: 'base64' as const, media_type: match[1] as ExternalImageInput['source']['media_type'], data: match[2]! } }];
  }));
}
