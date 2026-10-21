import type{NormalizedContentPart,NormalizedInputMessage}from'../runtime/types.js';
import{estimateTokens,estimateMessageTokens}from'./truncation.js';
export function referenceAttachment(part:Extract<NormalizedContentPart,{type:'derived_text'}>,gid:string,reason:string):typeof part{
 const source=String(part.metadata?.source_generation_id??gid);
 return {...part,sourceText:part.metadata?.raw_file_reference?undefined:part.sourceText??part.text,text:'[Frozen attachment reference; content is omitted from this input, not deleted. '+JSON.stringify({filename:part.filename,attachment_id:part.attachmentId,source_generation_id:source,sha256:part.sha256,read_tool:'read_attachment',reason})+']',metadata:{...part.metadata,source_generation_id:source,content_omitted:true,omission_reason:reason}};
}
/** Keep original immutable text on the frozen part; wire adapters emit only the explicit reference. */
export function fitAttachmentMessages(messages:NormalizedInputMessage[],gid:string,budget:number,force=false):NormalizedInputMessage[]{
 const exceeds=force||messages.reduce((n,m)=>n+estimateMessageTokens(m),0)>budget;
 const maxInline=Math.max(128,Math.floor(budget/4));
 return messages.map(m=>({...m,...(m.parts?{parts:m.parts.map(p=>p.type==='derived_text'?((exceeds&&p.source!=='placeholder'&&estimateTokens(p.text)>maxInline)||p.metadata?.raw_file_reference?referenceAttachment(p,gid,p.metadata?.raw_file_reference?'inline-parser-limit':'context-budget'):{...p,metadata:{...p.metadata,source_generation_id:p.metadata?.source_generation_id??gid}}):p)}:{})}));
}
