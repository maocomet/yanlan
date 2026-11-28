import type { RuntimeToolDeclaration } from '../runtime/types.js';
import { AppError } from '../errors/AppError.js';

export const MEMORY_SECTIONS=['AI_PROFILE','USER_PROFILE','ANNIVERSARIES','AGREEMENTS','INTIMACY','AI_OPINIONS','USER_OPINIONS','DAILY'];
const ordinary=MEMORY_SECTIONS.filter(s=>!['AI_PROFILE','USER_PROFILE','ANNIVERSARIES'].includes(s));

type Schema={type:string;description?:string;properties?:Record<string,Schema>;required?:string[];additionalProperties?:boolean;items?:Schema;enum?:unknown[];minimum?:number;maximum?:number;minLength?:number;maxLength?:number;maxItems?:number;minItems?:number;pattern?:string};
const string=(description:string,maxLength=20000):Schema=>({type:'string',description,maxLength});
const enumeration=(description:string,values:string[]):Schema=>({...string(description),enum:values});
const id:Schema={...string('当前助手记录的 ULID',26),minLength:26,pattern:'^[0-9A-HJKMNP-TV-Z]{26}$'};
const version:Schema={type:'integer',minimum:1,description:'兼容旧客户端的显式 version'};
const limit:Schema={type:'integer',minimum:1,maximum:50,description:'最多50条，默认20条'};
const keys:Schema={type:'array',maxItems:30,items:{...string('字面关键词',100),minLength:1}};
const policy=enumeration('自动读取规则',['ALWAYS','RECALL','MANUAL']);
const metadata={title:string('简短标题',200),keywords:keys,read_policy:policy};

const editItem:Schema={
  type:'object',
  description:'单条精确局部编辑：支持 old_text+new_text（替换或传空字符串删除）、insert_before+text、insert_after+text、append_to_body，或针对已有追加记录的 append_id（搭配 delete:true、content 或 old_text/insert_*）。',
  properties:{
    old_text:string('需要精确匹配的原文（逐字匹配，不修剪空白）'),
    new_text:string('替换后的新文本；传空字符串""表示删除 old_text'),
    insert_before:string('锚点原文：在此文本前插入 text'),
    insert_after:string('锚点原文：在此文本后插入 text'),
    text:string('配合 insert_before 或 insert_after 插入的文本'),
    append_to_body:string('直接补充到正文末尾的文本（自动处理分隔换行）'),
    append_id:id,
    delete:{type:'boolean',description:'配合 append_id 使用，设为 true 删除该条有效追加'},
    content:string('配合 append_id 使用，整条替换该条有效追加内容'),
  },
  additionalProperties:false,
};
const editsField:Schema={type:'array',minItems:1,maxItems:50,description:'精确局部编辑列表（与 content/new_content 互斥）',items:editItem};
const noChangeField:Schema={type:'boolean',description:'读取最新卡片后确认无需修改时设为 true，明确放弃本次改写'};
const reasonOptional=string('修改、关联或放弃改写的原因',2000);

const publicRelated:Schema={type:'array',minItems:1,maxItems:8,items:{type:'object',properties:{id,kind:enumeration('新记忆指向旧记忆的关系',['same_topic','continues','revises','split_from'])},required:['id','kind'],additionalProperties:false}};
const legacyRelated:Schema={type:'array',minItems:1,maxItems:8,items:{type:'object',properties:{id,expected_version:version,kind:enumeration('新记忆指向旧记忆的关系',['same_topic','continues','revises','split_from'])},required:['id','kind'],additionalProperties:false}};

const entry:Schema={type:'object',properties:{...metadata,content:string('独立主题的完整正文')},required:['title','content','keywords','read_policy'],additionalProperties:false};
const person={name:string('人物姓名',100),aliases:keys,first_impression:string('第一印象',2000),opinion:string('对人物的看法',2000),met_how:string('认识方式',2000),contact:string('联系方式',2000)};
const event={title:string('事件标题',200),content:string('事件正文'),keywords:keys,occurred_at:{type:'integer',description:'已知事件发生时间，Unix毫秒'} as Schema};
const owner=enumeration('ASSISTANT是助手认识的人；USER是用户认识的人',['ASSISTANT','USER']);

const specs:Array<[string,string,Record<string,Schema>,string[]]>= [
 ['memory_search','摘要搜索或浏览当前助手的记忆；完整内容通过 memory_get 读取。',{query:string('匹配标题、当前正文、关键词和有效追加内容',200),space:enumeration('记忆空间',['LINK','EXISTENCE','DAILY']),section:enumeration('分类',MEMORY_SECTIONS),limit},[]],
 ['memory_get','读取当前完整记忆及有效追加、最多20条关联元数据（不展开邻居正文）；仅AI_OPINIONS、USER_OPINIONS返回最近三次正文修订。长卡截断时可传 offset 继续读取完整内容。',{id,view:enumeration('默认current；仅观点支持history（最近3次正文修订）和append_history（追加历史）',['current','history','append_history']),before:id,history_id:id,limit,offset:{type:'integer',minimum:0,description:'超长正文分片读取起始字符偏移'},max_chars:{type:'integer',minimum:500,maximum:48000,description:'单次返回最大字符数'}},['id']],
 ['memory_create','创建非固定记忆；可用related_to原子新建并关联已有记忆。850字符仅软参考，不强制拆分。空间及类型由分类派生，RECALL需关键词。',{section:enumeration('非固定分类',ordinary),...metadata,content:string('正文'),related_to:publicRelated,reason:reasonOptional},['section','title','content']],
 ['memory_update','更新记忆。支持 edits 精确局部修改（或 content 完整替换，两者互斥），元数据可单独改。未读目标时会自动返回最新卡片；确认无需修改可传 no_change:true。固定资料仅更新正文。观点请使用 memory_change_opinion。',{id,...metadata,content:string('完整新正文（与 edits 互斥）'),edits:editsField,section:enumeration('非固定分类',ordinary),no_change:noChangeField,reason:reasonOptional},['id']],
 ['memory_append','追加补充内容。普通记忆保留独立带时间追加记录；四张重要固定资料直接补充到正文末尾（自动换行）。',{id,content:string('补充正文')},['id','content']],
 ['memory_delete','删除非固定记忆并保留审计；四张重要资料卡不可删除。',{id,reason:reasonOptional},['id']],
 ['memory_clear','清空重要资料当前正文和有效追加，保留卡片及完整历史。',{id,reason:reasonOptional},['id']],
 ['memory_change_opinion','修订AI_OPINIONS或USER_OPINIONS并长期保留历史。支持 edits 局部编辑或 new_content 完整替换（互斥），需说明 reason 和 change_kind；确认无需修改可传 no_change:true。',{id,new_content:string('替换观点（与 edits 互斥）；撤回时可为空'),edits:editsField,reason:string('具体变更或放弃原因',2000),change_kind:enumeration('事实更新、文字修正、观点改变或观点撤回',['fact_update','correction','change','withdrawal']),...metadata,no_change:noChangeField},['id']],
 ['memory_link','建立或移除当前助手两条记忆之间的真实关系；只关联，不自动读取或召回相邻正文。',{from_id:id,to_id:id,kind:enumeration('方向为from指向to；same_topic无方向',['same_topic','continues','revises','split_from']),remove:{type:'boolean'},relation_id:id,reason:reasonOptional,group_id:string('可选主题组',100),position:{type:'integer',minimum:0,maximum:10000}},['from_id','to_id','kind']],
 ['memory_split','按语义边界原子拆分当前助手的一条非固定记忆；850 Unicode字符仅为软参考，可保留原样而不调用。保留全部来源及历史，retain_sources=false时原记录标为被取代。',{id,parts:{type:'array',minItems:2,maxItems:8,items:entry},retain_sources:{type:'boolean'},reason:string('拆分的具体原因',2000)},['id','parts','retain_sources','reason']],
 ['memory_merge','原子合并当前助手同分类的2到8条非固定记忆；完整原文和追加保留在来源与历史，不自动展开全部关联。',{sources:{type:'array',minItems:2,maxItems:8,items:{type:'object',properties:{id},required:['id'],additionalProperties:false}},result:entry,retain_sources:{type:'boolean'},reason:string('合并的具体原因',2000)},['sources','result','retain_sources','reason']],
 ['social_person_search','按姓名或别名搜索当前助手认识的人，返回摘要。',{query:string('查询',200),owner,limit},[]],
 ['social_person_get','读取当前助手的人物详情及有界事件；event_id按需读取某个完整事件。',{id,event_id:id,limit,before:id},['id']],
 ['social_person_create','创建属于当前助手的人物，owner区分助手与用户的社交资料。',{owner,...person},['owner','name']],
 ['social_person_update','修改指定人物的已提供字段，空字符串或空列表清除可选资料；无需修改可传 no_change:true。',{id,...person,no_change:noChangeField,reason:reasonOptional},['id']],
 ['social_person_delete','软删除当前助手的人物；其事件不再自动召回，历史保留。',{id,reason:reasonOptional},['id']],
 ['social_event_create','为当前助手的指定人物添加事件。',{person_id:id,...event},['person_id','title','content']],
 ['social_event_update','修改当前助手的已有事件中已提供的字段；无需修改可传 no_change:true。',{id,...event,no_change:noChangeField,reason:reasonOptional},['id']],
 ['social_event_delete','软删除当前助手的指定事件，历史保留。',{id,reason:reasonOptional},['id']],
 ['social_event_search','摘要搜索当前助手的人物事件，完整事件通过 social_person_get 按需读取。',{query:string('查询',200),person_id:id,limit},[]],
];

export const MEMORY_TOOL_NAMES=specs.map(([name])=>name);
export const MEMORY_DECLARATIONS:RuntimeToolDeclaration[]=specs.map(([name,description,properties,required])=>({
  name,
  description,
  tool_kind:'builtin',
  read_only_hint:name.endsWith('_search')||name.endsWith('_get'),
  parameters:{type:'object',properties,required,additionalProperties:false},
}));

const LEGACY_EXTRA_PROPS:Record<string,Record<string,Schema>>={
  memory_create:{operation_key:string('旧操作标识',100),related_to:legacyRelated},
  memory_update:{expected_version:version},
  memory_append:{expected_version:version},
  memory_delete:{expected_version:version},
  memory_clear:{expected_version:version},
  memory_change_opinion:{expected_version:version},
  memory_link:{operation_key:string('旧操作标识',100),from_version:version,to_version:version,relation_version:version},
  memory_split:{operation_key:string('旧操作标识',100),expected_version:version},
  memory_merge:{operation_key:string('旧操作标识',100),sources:{type:'array',minItems:2,maxItems:8,items:{type:'object',properties:{id,expected_version:version},required:['id'],additionalProperties:false}}},
  social_person_update:{expected_version:version},
  social_person_delete:{expected_version:version},
  social_event_update:{expected_version:version},
  social_event_delete:{expected_version:version},
};

export function validateMemoryArguments(
  name:string,
  value:unknown,
  options:{strictPublic?:boolean}={},
):Record<string,unknown>{
 const pub=MEMORY_DECLARATIONS.find(d=>d.name===name)?.parameters as Schema|undefined;
 const fail=(message='记忆工具参数不符合独立Schema'):never=>{throw new AppError('validation_error',{message});};
 if(!pub)fail();
 const root:Schema=options.strictPublic
   ? pub!
   : {...pub!,properties:{...(pub!.properties??{}),...(LEGACY_EXTRA_PROPS[name]??{})}};

 function check(s:Schema,v:unknown):void{
  if(s.type==='object'){
   if(!v||typeof v!=='object'||Array.isArray(v))fail();
   const o=v as Record<string,unknown>;
   if(Object.keys(o).some(k=>!Object.hasOwn(s.properties??{},k))||(s.required??[]).some(k=>!Object.hasOwn(o,k)))fail();
   for(const [k,x]of Object.entries(o))check(s.properties![k]!,x);
  }else if(s.type==='string'){if(typeof v!=='string'||v.length<(s.minLength??0)||v.length>(s.maxLength??Infinity)||(s.pattern&&!new RegExp(s.pattern).test(v)))fail();}
  else if(s.type==='integer'){if(typeof v!=='number'||!Number.isSafeInteger(v)||v<(s.minimum??-Infinity)||v>(s.maximum??Infinity))fail();}
  else if(s.type==='array'){if(!Array.isArray(v)||v.length>(s.maxItems??Infinity)||v.length<(s.minItems??0))fail();for(const x of v as unknown[])check(s.items!,x);}
  else if(s.type==='boolean'){if(typeof v!=='boolean')fail();}
  if(s.enum&&!s.enum.includes(v))fail();
 }
 check(root,value);
 const args=value as Record<string,unknown>;
 if(name==='memory_update'){
  if(args.content!==undefined&&args.edits!==undefined)fail('content 与 edits 不能同时传入');
  if(args.no_change===true&&(args.content!==undefined||args.edits!==undefined||args.title!==undefined||args.keywords!==undefined||args.read_policy!==undefined||args.section!==undefined))fail('no_change:true 时不能同时传入修改字段');
 }
 if(name==='memory_change_opinion'){
  if(args.new_content!==undefined&&args.edits!==undefined)fail('new_content 与 edits 不能同时传入');
  if(args.no_change===true){
   if(args.new_content!==undefined||args.edits!==undefined||args.change_kind!==undefined||args.title!==undefined||args.keywords!==undefined||args.read_policy!==undefined)fail('no_change:true 时不能同时传入观点修改字段');
  }else{
   if(typeof args.reason!=='string'||!args.reason.trim()||typeof args.change_kind!=='string')fail('观点修订必须说明 reason 和 change_kind');
   if(args.change_kind!=='withdrawal'&&args.new_content===undefined&&args.edits===undefined)fail('非撤回观点修订必须提供 new_content 或 edits');
  }
 }
 if((name==='social_person_update'||name==='social_event_update')&&args.no_change===true){
  if(Object.keys(args).some(k=>!['id','no_change','reason','expected_version'].includes(k)))fail('no_change:true 时不能同时传入修改字段');
 }
 return args;
}
