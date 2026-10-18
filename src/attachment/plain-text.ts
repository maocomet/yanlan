import { createHash } from 'node:crypto';
import type { AttachmentAssetRow } from '../repository/index.js';
import type { AttachmentStorage } from './storage.js';
import { AppError } from '../errors/AppError.js';
export const MAX_PLAIN_TEXT_BYTES = 256 * 1024;
const extensions = /\.(txt|md|markdown|csv|tsv|json|jsonl|log|yaml|yml|xml|html|css|js|ts|py|sh|sql|toml|ini)$/i;
/** Local bounded UTF-8 decoding only. No Office/zip execution, remote fetch, OCR or model request. */
export function createPlainTextLoader(storage: Pick<AttachmentStorage,'readBytes'>) {
  return async (asset:AttachmentAssetRow):Promise<string|null> => {
    if(asset.kind!=='other' || asset.status!=='ready' || !asset.ownerUserId ||
       asset.sizeBytes>MAX_PLAIN_TEXT_BYTES || !extensions.test(asset.originalName)) return null;
    const bytes=await storage.readBytes(asset.storageKey,MAX_PLAIN_TEXT_BYTES);
    if(!bytes || bytes.length!==asset.sizeBytes || createHash('sha256').update(bytes).digest('hex')!==asset.sha256)
      throw new AppError('attachment_invalid',{message:'text attachment integrity verification failed',userMessage:'附件完整性检查失败，请重新上传'});
    if(bytes.length>MAX_PLAIN_TEXT_BYTES)return null;
    try {
      const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))return null;
      return text.trim()?text:null;
    }catch{return null;}
  };
}
