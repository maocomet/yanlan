import{sql}from'drizzle-orm';
import type{DbClient}from'../db/db.js';
import type{AttachmentStorage}from'../attachment/storage.js';
import type{ToolRegistry}from'../tools/registry.js';
import type{NormalizedContentPart}from'../runtime/types.js';
export function registerAttachmentReader(registry:ToolRegistry,db:DbClient,storage:AttachmentStorage):void{
 registry.registerBuiltin('read_attachment',async(req,ctx)=>{try{
  const p=req.arguments as Record<string,unknown>|undefined,fail=(message:string)=>({status:'failed' as const,error:{code:'tool_error',message}});
  if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!['attachment_id','source_generation_id','offset','limit'].includes(k))||!ctx.agentId||(p.attachment_id!==undefined&&typeof p.attachment_id!=='string')||(p.source_generation_id!==undefined&&typeof p.source_generation_id!=='string'))return fail('Invalid attachment read');
  const offset=Number(p.offset??0),limit=Number(p.limit??1200);if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>1600)return fail('Invalid attachment page');
  const rows=(await db.execute(sql`SELECT source.generation_id,source.attachment_id,source.snapshot,a.storage_key,a.sha256,a.size_bytes,a.status
   FROM generation_attachment_link source JOIN generation old ON old.id=source.generation_id JOIN attachment_asset a ON a.id=source.attachment_id JOIN user_account owner ON owner.id=a.owner_user_id
   JOIN tool_call call ON call.id=${ctx.toolCallId} JOIN generation current ON current.id=call.generation_id JOIN conversation c ON c.id=current.conversation_id
   WHERE c.deleted_at IS NULL AND old.conversation_id=current.conversation_id AND old.agent_id=${ctx.agentId} AND current.agent_id=${ctx.agentId} AND old.created_at<=current.created_at
    AND (${!p.attachment_id} OR source.attachment_id=${String(p.attachment_id??'')}) AND (${!p.source_generation_id} OR source.generation_id=${String(p.source_generation_id??'')})
   ORDER BY old.created_at DESC,source.id LIMIT 21 OFFSET ${p.attachment_id?0:offset}`)).rows;
  if(!p.attachment_id)return{status:'completed',result:{historical:true,next_offset:rows.length>20?offset+20:null,items:rows.slice(0,20).map(row=>{const part=(row.snapshot as {content_part:NormalizedContentPart}).content_part;return{attachment_id:row.attachment_id,source_generation_id:row.generation_id,filename:'filename'in part?part.filename:null,sha256:'sha256'in part?part.sha256:null,content_loaded:false};})}};
  if(!p.source_generation_id)return fail('source_generation_id is required for an immutable read');
  const row=rows[0];if(!row)return fail('Frozen attachment is not accessible in this conversation');
  const part=(row.snapshot as {content_part:NormalizedContentPart}).content_part;
  if(!part||part.type==='text')return fail('No frozen attachment part');
  const frozen=part.type==='derived_text'?(part.sourceText??(!part.metadata?.raw_file_reference&&!part.metadata?.content_omitted?part.text:undefined)):undefined;
  const metadata={historical:true,read_only:true,attachment_id:row.attachment_id,source_generation_id:row.generation_id,sha256:part.sha256,offset,unit:'unicode_codepoints'};
  if(frozen!==undefined&&part.type==='derived_text'&&part.source!=='placeholder'){const chars=Array.from(frozen);return{status:'completed',result:{...metadata,text:chars.slice(offset,offset+limit).join(''),total_chars:chars.length,next_offset:offset+limit<chars.length?offset+limit:null,source:'frozen-derived-text'}};}
  if(row.status!=='ready')return fail('Original file is unavailable; no complete frozen text exists');
  if(!/\.(txt|md|markdown|csv|tsv|json|jsonl|log|yaml|yml|xml|html|css|js|ts|py|sh|sql|toml|ini)$/i.test(part.filename??''))return fail('No frozen text derivative for this binary file; native provider capability is required');
  try{const actual=await storage.hashFinal(String(row.storage_key));if(actual.sha256!==part.sha256||actual.bytes!==Number(part.sizeBytes??row.size_bytes))return fail('Immutable file integrity mismatch');
    const page=await storage.readUtf8Page(String(row.storage_key),offset,limit,ctx.signal);return{status:'completed',result:{...metadata,...page,source:'hash-verified-original',encoding_validation:'through_returned_page'}};
  }catch{return fail('Original file cannot be decoded as UTF-8 or is unavailable; no content was invented');}
 }catch{return{status:'failed',error:{code:'tool_error',message:'Historical attachment could not be read safely'}};} });
}
