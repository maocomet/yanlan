import{sql}from'drizzle-orm';
import type{DbClient}from'../db/db.js';
import{AppError}from'../errors/AppError.js';
import{ManagedMemoryService}from'../managed-memory/service.js';
import type{ReviewRow,ProposalKind}from'./review.js';
const invalid=(message:string):never=>{throw new AppError('validation_error',{message});};
export function socialEntity(payload:Record<string,unknown>):'person'|'event'|undefined{
 if(payload.entity===undefined||payload.entity==='memory'||payload.entity==='memory_relation')return;
 if(payload.entity==='person'||payload.entity==='event')return payload.entity;
 return invalid('未知记忆归属');
}
export function validateSocial(kind:ProposalKind,p:Record<string,unknown>):boolean{
 const entity=socialEntity(p);if(!entity)return false;
 const allowed=entity==='person'?['entity','name','owner','aliases','content','opinion','met_how','contact','reason']:['entity','person_id','title','content','keywords','occurred_at','reason'];
 if(Object.keys(p).some(k=>!allowed.includes(k)))invalid('社交提案包含不支持的字段');
 for(const k of ['content','opinion','met_how','contact','reason'])if(p[k]!==undefined&&(typeof p[k]!=='string'||String(p[k]).length>20000))invalid('社交文字不合法');
 if(kind!=='delete'&&(typeof p.content!=='string'||(entity!=='person'&&!p.content.trim())))invalid('社交提案需要明确正文');
 if(p.owner!==undefined&&!['USER','ASSISTANT'].includes(String(p.owner)))invalid('社交归属不合法');
 if(p.occurred_at!==undefined&&!Number.isSafeInteger(p.occurred_at))invalid('事件时间必须为 Unix 毫秒');
 for(const k of ['aliases','keywords'])if(p[k]!==undefined&&(!Array.isArray(p[k])||(p[k] as unknown[]).length>30||(p[k] as unknown[]).some(v=>typeof v!=='string'||v.length>100)))invalid('社交关键词不合法');
 if(kind==='create'){const key=entity==='person'?'name':'title';if(typeof p[key]!=='string'||!String(p[key]).trim()||String(p[key]).length>200)invalid('需要人物名称或事件标题');if(entity==='event'&&typeof p.person_id!=='string')invalid('社交事件需要已存在的人物');}
 return true;
}
export async function socialBase(db:DbClient,agent:string,id:string,entity:'person'|'event'):Promise<Record<string,unknown>>{
 const row=(await db.execute(sql`SELECT * FROM ${entity==='person'?sql`social_person_v03`:sql`social_event_v03`} WHERE id=${id} AND agent_id=${agent} AND deleted_at IS NULL`)).rows[0];
 if(!row)throw new AppError('not_found',{message:'社交记录不存在或不属于当前伙伴'});
 return row;
}
export function socialBody(row:Record<string,unknown>|null):string{
 if(!row)return'';
 const data=row.data as Record<string,unknown>|undefined;
 return data?[['姓名',data.name],['第一印象',data.first_impression],['观点',data.opinion],['认识方式',data.met_how],['联系',data.contact]].filter(v=>v[1]).map(v=>v.join('：')).join('\n'):String(row.content??'');
}
export function socialPreview(p:ReviewRow):string{
 if(p.kind==='delete')return'（建议删除此社交记录；旧版本保留）';
 const entity=socialEntity(p.payload)!;
 const original=entity==='person'?String((p.base_snapshot?.data as Record<string,unknown>|undefined)?.first_impression??''):String(p.base_snapshot?.content??'');
 const content=p.kind==='append'?[original,String(p.payload.content)].filter(Boolean).join('\n'):String(p.payload.content);
 return entity==='person'?socialBody({data:{...(p.base_snapshot?.data as object??{}),...p.payload,first_impression:content}}):content;
}
export async function applySocial(db:DbClient,agent:string,p:ReviewRow,source:string):Promise<string>{
 const entity=socialEntity(p.payload)!,service=new ManagedMemoryService(db),args={...p.payload} as Record<string,unknown>;delete args.entity;
 if(entity==='event'&&p.kind==='create'){const ref=(await db.execute(sql`SELECT applied_memory_id,status FROM memory_review_v1 WHERE id=${String(args.person_id)} AND agent_id=${agent} AND payload->>'entity'='person'`)).rows[0];if(ref){if(ref.status!=='approved'||!ref.applied_memory_id)throw new AppError('version_conflict',{message:'请先通过关联人物的新增提案，再审核事件'});args.person_id=ref.applied_memory_id;}}
 if(p.kind==='create'){
  // Serialize approvals at the actor lock; same fact from overlapping scopes reuses its identity.
  const same=entity==='person'?(await db.execute(sql`SELECT id FROM social_person_v03 WHERE agent_id=${agent} AND deleted_at IS NULL AND owner=${String(args.owner??'ASSISTANT')} AND data->>'name'=${String(args.name)} AND data->>'first_impression'=${String(args.content)} LIMIT 1`)).rows[0]:(await db.execute(sql`SELECT id FROM social_event_v03 WHERE agent_id=${agent} AND deleted_at IS NULL AND person_id=${String(args.person_id)} AND title=${String(args.title)} AND content=${String(args.content)} LIMIT 1`)).rows[0];
  if(same)return String(same.id);
 }else{
  const old=await socialBase(db,agent,p.target_id!,entity);
  if(old.version!==p.target_version)throw new AppError('version_conflict',{message:'社交资料已更新，请重新查看提案'});
  if(p.kind==='append')args.content=[entity==='person'?String((old.data as Record<string,unknown>).first_impression??''):String(old.content??''),String(args.content)].filter(Boolean).join('\n');
 }
 if(entity==='person'){args.first_impression=args.content;delete args.content;}
 const result=await service.social(agent,entity+'_'+(p.kind==='create'?'create':p.kind==='delete'?'delete':'update'),{...args,id:p.target_id,expected_version:p.target_version},source)as Record<string,unknown>;
 return String(result.id??p.target_id);
}
