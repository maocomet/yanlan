import{sql}from'drizzle-orm';
import type{RuntimeToolDeclaration}from'../runtime/types.js';
import type{ToolRegistry}from'../tools/registry.js';
import type{RotationService}from'./service.js';
import{MemoryReviewService,record,boundedText}from'./review.js';
const schema=(properties:Record<string,unknown>,required:string[])=>({type:'object',properties,required,additionalProperties:false});
export const MAINTENANCE_TOOLS:RuntimeToolDeclaration[]=[
 {name:'maintenance_propose',description:'仅供内部整理任务：提交待用户审核的记忆建议，不写正式记忆。source_ids 必须来自本任务的冻结消息。可一次提交多条；用户观点必须由用户审核。',parameters:schema({proposals:{type:'array',minItems:1,maxItems:20,items:schema({kind:{type:'string',enum:['create','append','modify','delete']},target_id:{type:'string'},target_version:{type:'integer',minimum:1},source_ids:{type:'array',minItems:1,maxItems:50,items:{type:'string'}},payload:schema({entity:{type:'string',enum:['memory','person','event'],description:'默认 memory 为星空/天空；person/event 为海洋社交资料与事件。人物 content 对应第一印象，追加只追加该字段。'},name:{type:'string',maxLength:100},owner:{type:'string',enum:['ASSISTANT','USER']},aliases:{type:'array',items:{type:'string'}},opinion:{type:'string'},met_how:{type:'string'},contact:{type:'string'},person_id:{type:'string'},occurred_at:{type:'integer'},content:{type:'string',maxLength:20000},title:{type:'string',maxLength:200},section:{type:'string',enum:['AGREEMENTS','INTIMACY','AI_OPINIONS','USER_OPINIONS','DAILY']},keywords:{type:'array',maxItems:30,items:{type:'string',maxLength:100}},read_policy:{type:'string',enum:['MANUAL','RECALL','ALWAYS']},reason:{type:'string',maxLength:2000},change_kind:{type:'string',enum:['fact_update','correction','change','withdrawal']}},[])},['kind','source_ids','payload'])}},['proposals']),tool_kind:'builtin',read_only_hint:false},
 {name:'maintenance_finish',description:'持久化本段内部摘要及来源，或报告最终整理完成。没有聊天时 no_new_chat=true，不能虚构提案。summary 只属于本维护任务，不进入正式记忆或聊天。',parameters:schema({summary:{type:'string',maxLength:6000},source_ids:{type:'array',items:{type:'string'},maxItems:5000},no_new_chat:{type:'boolean'}},['summary','source_ids','no_new_chat']),tool_kind:'builtin',read_only_hint:false},
];
export function registerMaintenanceTools(registry:ToolRegistry,service:RotationService){
 const review=new MemoryReviewService(service.db);
 for(const declaration of MAINTENANCE_TOOLS)registry.registerBuiltin(declaration.name,async(req,ctx)=>{
  try{
   const row=(await service.db.execute(sql`SELECT g.id AS generation_id,g.runtime_snapshot,p.id AS part_id,p.task_id,p.phase,p.source_ids FROM tool_call c JOIN generation g ON g.id=c.generation_id JOIN rotation_part_v1 p ON p.generation_id=g.id JOIN rotation_task_v1 t ON t.id=p.task_id WHERE c.id=${ctx.toolCallId} AND c.tool_name=${req.toolName} AND c.status='running' AND g.agent_id=${ctx.agentId??''} AND g.status IN ('pending','running','streaming') AND t.status='running' AND NOT t.cancel_requested`)).rows[0];
   const snapshot=row?.runtime_snapshot as {tools?:RuntimeToolDeclaration[];maintenance_task_id?:string}|undefined;
   if(!row||snapshot?.maintenance_task_id!==row.task_id||!snapshot?.tools?.some(t=>t.name===req.toolName))throw Error('unauthorized maintenance tool');
   const args=record(req.arguments);
   if(req.toolName==='maintenance_propose'){
    if(row.phase!=='final'||Object.keys(args).some(k=>k!=='proposals')||!Array.isArray(args.proposals)||!args.proposals.length||args.proposals.length>20)throw Error('invalid proposal batch');
    const count=Number((await service.db.execute(sql`SELECT count(*)::int AS n FROM memory_review_v1 WHERE task_id=${String(row.task_id)}`)).rows[0]?.n??0);if(count+args.proposals.length>100)throw Error('proposal safety limit');
    const results=[];for(const p of args.proposals)results.push(await review.stage(String(row.task_id),p));return{status:'completed',result:{staged:true,formal_memory_modified:false,proposals:results}};
   }
   if(Object.keys(args).some(k=>!['summary','source_ids','no_new_chat'].includes(k))||typeof args.no_new_chat!=='boolean'||!Array.isArray(args.source_ids)||args.source_ids.some(id=>typeof id!=='string'||!(row.source_ids as string[]).includes(id)))throw Error('invalid task completion');
   const task=await service.task(String(row.task_id));
   if(task.range_snapshot!.source_ids.length){
    const selected=String(record(task.snapshot.skill).id);
    const read=await service.db.execute(sql`SELECT id FROM tool_call WHERE generation_id=${String(row.generation_id)} AND tool_name='skill_read' AND status='completed' AND arguments->>'skill_id'=${selected} LIMIT 1`);
    if(!read.rows.length)return{status:'failed',error:{code:'tool_error',message:'尚未读取本阶段指定整理 Skill。请先调用 skill_read，参数 skill_id="'+selected+'"；读取成功后再调用 maintenance_finish。当前完成状态未保存，也未轮换。'}};
   }
   const summary=args.summary===''&&args.no_new_chat?'':boundedText(args.summary,6000);
   if(args.no_new_chat!==(task.range_snapshot!.source_ids.length===0))throw Error('no-new-chat must match frozen input');
   await service.db.execute(sql`UPDATE rotation_part_v1 SET result=${JSON.stringify({summary,source_ids:args.source_ids,no_new_chat:args.no_new_chat})}::jsonb WHERE id=${String(row.part_id)}`);
   return{status:'completed',result:{saved:true,formal_memory_modified:false}};
  }catch{return{status:'failed',error:{code:'tool_error',message:'维护参数、来源或权限不符合冻结任务；未写入正式记忆。请核对任务范围与工具声明。'}};}
 });
}
