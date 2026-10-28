import type { RuntimeToolDeclaration } from '../runtime/types.js';
import { AppError } from '../errors/AppError.js';
export const MEMORY_SECTIONS=['AI_PROFILE','USER_PROFILE','ANNIVERSARIES','AGREEMENTS','INTIMACY','AI_OPINIONS','USER_OPINIONS','DAILY'];
const ordinary=MEMORY_SECTIONS.filter(s=>!['AI_PROFILE','USER_PROFILE','ANNIVERSARIES'].includes(s));
type Schema={type:string;description?:string;properties?:Record<string,Schema>;required?:string[];additionalProperties?:boolean;items?:Schema;enum?:unknown[];minimum?:number;maximum?:number;minLength?:number;maxLength?:number;maxItems?:number;pattern?:string};
const string=(description:string,maxLength=20000):Schema=>({type:'string',description,maxLength});
const enumeration=(description:string,values:string[]):Schema=>({...string(description),enum:values});
const id:Schema={...string('当前助手记录的 ULID',26),minLength:26,pattern:'^[0-9A-HJKMNP-TV-Z]{26}$'};
const version:Schema={type:'integer',minimum:1,description:'最近读取的 version；冲突必须重新读取，不能覆盖新版本'};
const limit:Schema={type:'integer',minimum:1,maximum:50,description:'最多50条，默认20条'};
const keys:Schema={type:'array',maxItems:30,items:{...string('字面关键词',100),minLength:1}};
const policy=enumeration('自动读取规则',['ALWAYS','RECALL','MANUAL']);
const metadata={title:string('简短标题',200),keywords:keys,read_policy:policy};
const person={name:string('人物姓名',100),aliases:keys,first_impression:string('第一印象',2000),opinion:string('对人物的看法',2000),met_how:string('认识方式',2000),contact:string('联系方式',2000)};
const event={title:string('事件标题',200),content:string('事件正文'),keywords:keys,occurred_at:{type:'integer',description:'已知事件发生时间，Unix毫秒'} as Schema};
const owner=enumeration('ASSISTANT是助手认识的人；USER是用户认识的人',['ASSISTANT','USER']);
const specs:Array<[string,string,Record<string,Schema>,string[]]>= [
 ['memory_search','摘要搜索或浏览当前助手的记忆；完整内容通过 memory_get 读取。',{query:string('匹配标题、当前正文、关键词和有效追加内容',200),space:enumeration('记忆空间',['LINK','EXISTENCE','DAILY']),section:enumeration('分类',MEMORY_SECTIONS),limit},[]],
 ['memory_get','读取当前完整记忆及有效追加；仅AI_OPINIONS、USER_OPINIONS返回最近三次正文修订。非观点历史仅供用户查看。',{id,view:enumeration('默认current；仅观点支持history（最近3次正文修订）和append_history（追加历史）',['current','history','append_history']),before:id,history_id:id,limit},['id']],
 ['memory_create','创建非固定记忆；空间及类型由分类派生。固定资料应更新，RECALL需关键词。',{section:enumeration('非固定分类',ordinary),...metadata,content:string('正文')},['section','title','content']],
 ['memory_update','更新普通记忆；固定资料仅更新正文和保留稳定元数据。观点使用 memory_change_opinion。',{id,expected_version:version,...metadata,content:string('新正文'),section:enumeration('非固定分类',ordinary)},['id','expected_version']],
 ['memory_append','向非固定记忆追加补充记录，时间由服务器提供。四张固定资料必须使用 memory_update 编辑完整原文。',{id,expected_version:version,content:string('补充正文')},['id','expected_version','content']],
 ['memory_delete','删除非固定记忆并保留审计；四张重要资料卡不可删除。',{id,expected_version:version},['id','expected_version']],
 ['memory_clear','清空重要资料当前正文和有效追加，保留卡片及完整历史。',{id,expected_version:version},['id','expected_version']],
 ['memory_change_opinion','修订AI_OPINIONS或USER_OPINIONS并长期保留历史。普通聊天中可直接修订；仍需版本校验和改变原因。',{id,expected_version:version,new_content:string('替换观点；撤回时可为空'),reason:string('具体变更原因',2000),change_kind:enumeration('事实更新、文字修正、观点改变或观点撤回',['fact_update','correction','change','withdrawal']),...metadata},['id','expected_version','new_content','reason','change_kind']],
 ['social_person_search','按姓名或别名搜索当前助手认识的人，返回摘要。',{query:string('查询',200),owner,limit},[]],
 ['social_person_get','读取当前助手的人物详情及有界事件；event_id按需读取某个完整事件。',{id,event_id:id,limit,before:id},['id']],
 ['social_person_create','创建属于当前助手的人物，owner区分助手与用户的社交资料。',{owner,...person},['owner','name']],
 ['social_person_update','修改指定人物的已提供字段，空字符串或空列表清除可选资料。',{id,expected_version:version,...person},['id','expected_version']],
 ['social_person_delete','软删除当前助手的人物；其事件不再自动召回，历史保留。',{id,expected_version:version},['id','expected_version']],
 ['social_event_create','为当前助手的指定人物添加事件。',{person_id:id,...event},['person_id','title','content']],
 ['social_event_update','修改当前助手的已有事件中已提供的字段。',{id,expected_version:version,...event},['id','expected_version']],
 ['social_event_delete','软删除当前助手的指定事件，历史保留。',{id,expected_version:version},['id','expected_version']],
 ['social_event_search','摘要搜索当前助手的人物事件，完整事件通过 social_person_get 按需读取。',{query:string('查询',200),person_id:id,limit},[]],
];
export const MEMORY_TOOL_NAMES=specs.map(([name])=>name);
export const MEMORY_DECLARATIONS:RuntimeToolDeclaration[]=specs.map(([name,description,properties,required])=>({name,description,tool_kind:'builtin',read_only_hint:name.endsWith('_search')||name.endsWith('_get'),parameters:{type:'object',properties,required,additionalProperties:false}}));
export function validateMemoryArguments(name:string,value:unknown):Record<string,unknown>{
 const root=MEMORY_DECLARATIONS.find(d=>d.name===name)?.parameters as Schema|undefined;
 const fail=():never=>{throw new AppError('validation_error',{message:'记忆工具参数不符合独立Schema'});};
 function check(s:Schema,v:unknown):void{
  if(s.type==='object'){
   if(!v||typeof v!=='object'||Array.isArray(v))fail();
   const o=v as Record<string,unknown>;
   if(Object.keys(o).some(k=>!Object.hasOwn(s.properties??{},k))||(s.required??[]).some(k=>!Object.hasOwn(o,k)))fail();
   for(const [k,x]of Object.entries(o))check(s.properties![k]!,x);
  }else if(s.type==='string'){if(typeof v!=='string'||v.length<(s.minLength??0)||v.length>(s.maxLength??Infinity)||(s.pattern&&!new RegExp(s.pattern).test(v)))fail();}
  else if(s.type==='integer'){if(typeof v!=='number'||!Number.isSafeInteger(v)||v<(s.minimum??-Infinity)||v>(s.maximum??Infinity))fail();}
  else if(s.type==='array'){if(!Array.isArray(v)||v.length>(s.maxItems??Infinity))fail();for(const x of v as unknown[])check(s.items!,x);}
  if(s.enum&&!s.enum.includes(v))fail();
 }
 if(!root)fail();check(root!,value);return value as Record<string,unknown>;
}
