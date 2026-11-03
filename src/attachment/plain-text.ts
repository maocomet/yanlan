import { createHash } from 'node:crypto';
import type { AttachmentAssetRow } from '../repository/index.js';
import type { AttachmentStorage } from './storage.js';
import { AppError } from '../errors/AppError.js';
export const MAX_PLAIN_TEXT_BYTES = 256 * 1024;
const extensions = /\.(txt|md|markdown|csv|tsv|json|jsonl|log|yaml|yml|xml|html|css|js|ts|py|sh|sql|toml|ini)$/i;
/** Local bounded UTF-8 decoding only. No Office/zip execution, remote fetch, OCR or model request. */
export function createPlainTextLoader(storage: Pick<AttachmentStorage,'readBytes'>) {
  return async (asset:AttachmentAssetRow,inlineLimit=MAX_PLAIN_TEXT_BYTES):Promise<string|null> => {
    if(asset.kind!=='other' || asset.status!=='ready' || !asset.ownerUserId ||
       !extensions.test(asset.originalName)) return null;
    const limit=Math.min(2*1024*1024,Math.max(MAX_PLAIN_TEXT_BYTES,Number.isFinite(inlineLimit)?Math.floor(inlineLimit):MAX_PLAIN_TEXT_BYTES));
    if(asset.sizeBytes>limit)return plainTextReference(asset,'over-'+limit+'-byte-inline-limit');
    const bytes=await storage.readBytes(asset.storageKey,limit);
    if(!bytes || bytes.length!==asset.sizeBytes || createHash('sha256').update(bytes).digest('hex')!==asset.sha256)
      throw new AppError('attachment_invalid',{message:'text attachment integrity verification failed',userMessage:'附件完整性检查失败，请重新上传'});
    if(bytes.length>limit)return null;
    try {
      const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))return plainTextReference(asset,'binary-control-characters; not parsed as text');
      return text.trim()?text:null;
    }catch{return plainTextReference(asset,'invalid-utf8; content not parsed');}
  };
}

export function plainTextReference(asset:Pick<AttachmentAssetRow,'id'|'originalName'|'sha256'>,reason:string):string{return '[ATTACHMENT_REFERENCE '+JSON.stringify({attachment_id:asset.id,filename:asset.originalName,sha256:asset.sha256,content_not_loaded:true,recovery:'Advanced history recovery or a smaller excerpt is required',reason})+']';}
