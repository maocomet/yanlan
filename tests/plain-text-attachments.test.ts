import {it,expect,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {createPlainTextLoader,MAX_PLAIN_TEXT_BYTES} from '../src/attachment/plain-text.js';
import {loadTriggerAttachments,buildTriggerPartsByMessage,buildPartsFromFrozenLinks} from '../src/context/attachment-parts.js';
import type {AttachmentAssetRow,GenerationAttachmentLinkRow} from '../src/repository/index.js';
import {parseDeepSeekModels} from '../src/provider-model/parsers.js';
const bytes=Buffer.from('这是虚构文件。\nfictional CSV,1,2');
const asset={id:'fictional-a',storageKey:'fictional-store',ownerUserId:'fictional-u',originalName:'fictional.txt',mimeType:'application/octet-stream',kind:'other',status:'ready',sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')} as AttachmentAssetRow;
it('decodes bounded UTF8 without trusting browser MIME and verifies bytes',async()=>{
 const readBytes=vi.fn(async()=>bytes),load=createPlainTextLoader({readBytes});
 expect(await load(asset)).toBe(bytes.toString());expect(readBytes).toHaveBeenCalledWith(asset.storageKey,MAX_PLAIN_TEXT_BYTES);
 await expect(load({...asset,sha256:'fictional-mismatch'})).rejects.toThrow();
});
it('does not read deleted, ownerless, oversized or unknown binary formats',async()=>{
 const readBytes=vi.fn(async()=>bytes),load=createPlainTextLoader({readBytes});
 for(const change of [{status:'deleted'},{ownerUserId:null},{originalName:'fictional.docx'}])expect(await load({...asset,...change} as AttachmentAssetRow)).toBeNull();
 expect(await load({...asset,sizeBytes:MAX_PLAIN_TEXT_BYTES+1})).toContain('over-262144-byte-inline-limit');
 expect(readBytes).not.toHaveBeenCalled();
});
it('rejects binary and invalid UTF8 disguised as .txt rather than sending them as text',async()=>{
 for(const data of [Buffer.from([0,1,2]),Buffer.from([255,254,255])]){
  const load=createPlainTextLoader({readBytes:async()=>data});
  const result=await load({...asset,sizeBytes:data.length,sha256:createHash('sha256').update(data).digest('hex')});expect(result).toContain('content_not_loaded');expect(result).toMatch(/invalid-utf8|binary-control/);
 }
});
it('freezes extracted text in ordered parts and restores the original snapshot without re-reading a file',async()=>{
 const link={messageId:'fictional-message',attachmentId:asset.id,ordinal:0};
 const loadPlainText=vi.fn(createPlainTextLoader({readBytes:async()=>bytes}));
 const deps={messageAttachments:{listByMessages:async()=>[link]},assets:{listByIds:async()=>[asset]},derivatives:{listByAttachments:async()=>[]},loadPlainText};
 const data=await loadTriggerAttachments(deps as never,['fictional-message'],true);
 const parts=buildTriggerPartsByMessage(data,{image:false,file:false,audio:false},'deepseek-chat',true).get('fictional-message')!;
 expect(parts[0]).toMatchObject({type:'derived_text',source:'text_file',text:bytes.toString()});
 const frozen={direction:'input',snapshot:{message_id:'fictional-message',ordinal:0,content_part:structuredClone(parts[0])}} as GenerationAttachmentLinkRow;
 expect(buildPartsFromFrozenLinks([frozen]).get('fictional-message')).toEqual(parts);
 const disabled=await loadTriggerAttachments(deps as never,['fictional-message']);expect(disabled.plainTexts?.size).toBe(0);expect(loadPlainText).toHaveBeenCalledTimes(1);
});
it('discovery publishes only documented Flash image modality without model alias rewriting',()=>{
 const rows=parseDeepSeekModels({data:[{id:'deepseek-flash'},{id:'deepseek-v4-pro'}]});
 expect(rows[0]).toMatchObject({id:'deepseek-flash',inputModalities:['text','image']});
 expect(rows[1].inputModalities).toEqual([]);
});

it('a trusted larger context budget can inline a verified text file above 256KiB, without unbounded reads',async()=>{
 const bytes=Buffer.from('<html>'+('fictional '.repeat(40000))+'</html>');const a={...asset,sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};const reads:number[]=[];const loader=createPlainTextLoader({readBytes:async(key,limit)=>{void key;reads.push(Number(limit));return bytes;}});expect(await loader(a)).toContain('content_not_loaded');expect(reads).toHaveLength(0);expect(await loader(a,65536*8)).toBe(bytes.toString());expect(reads).toEqual([65536*8]);
});
