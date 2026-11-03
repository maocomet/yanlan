import {readFileSync,existsSync} from 'node:fs';
import {dirname,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SourceMap} from 'node:module';
import {AppError} from './AppError.js';
import {ERROR_CODES} from './codes.js';

// Only developer-owned static explanations are promoted to diagnostic guidance.
// Never pass arbitrary exception messages, provider bodies, SQL or local variables.
export const DIAGNOSTIC_REASONS={
 reading_text_encoding:['书籍文本编码无法识别，请使用 UTF-8、GBK/GB18030 或带 BOM 的 UTF-16','TXT 编码无法识别或文件已损坏','请转换为 UTF-8 后重新导入；原文件未被修改。'],
 reading_text_binary:['TXT 包含二进制内容','文件不是可读取的纯文本','请选择真正的 TXT 或 EPUB 文件，不要仅修改扩展名。'],
 rotation_memory_disabled:['需要先为伙伴开启新记忆系统','这位伙伴尚未开启记忆系统','前往伙伴→记忆开启，再保存上下文轮换设置。'],
 rotation_conversation_invalid:['请选择这位伙伴的有效聊天','尚未绑定这位伙伴的有效对话','选择属于当前伙伴的对话并保存。'],
 rotation_skill_unavailable:['整理 Skill 未启用或尚未授权给当前伙伴','整理 Skill 不可用或未授权','安装并启用 Skill，授权给当前伙伴后重新选择。'],
 rotation_tools_disabled:['整理模型必须已配置并支持工具调用','整理模型未配置或工具功能未开启','检查伙伴模型及其他设置中的工具开关。'],
 rotation_busy:['整理进行中，请先取消或等待完成后再更换绑定','后台正在整理，暂时不能更换绑定','等待当前任务结束，或在记录中取消任务。'],
 rotation_binding_changed:['已保存的绑定版本发生变化，请重新读取','绑定设置已被更新','重新进入页面，核对绑定后再保存。'],
 rotation_auto_only:['Manual rotation retired','上下文轮换已改为自动触发','保存绑定与 Skill 后开启自动轮换。'],
 rotation_attachment_unsupported:['整理模型不支持范围内的附件，原周期保留','整理模型不支持本周期中的附件','检查模型的实际附件能力；原聊天和周期仍保留。'],
 rotation_attachment_missing:['冻结附件缺少完整派生文本，未声称整理成功','历史附件缺少可恢复的完整文本','保留原文件，检查附件处理状态；未执行轮换。'],
 rotation_context_exceeded:['当前周期完整上下文无法安全装入维护模型窗口；未分段、未丢弃历史或轮换。','完整整理输入超过安全上下文预算','检查模型的可信窗口设置；原历史和周期仍保留。'],
} as const;
export type DiagnosticReason=keyof typeof DIAGNOSTIC_REASONS;
export interface SafeDiagnostic{version:1;reason?:DiagnosticReason;release?:string;errorType?:string;frames?:string[];originCodes?:string[]}
const types=new Set(['AppError','Error','TypeError','RangeError','SyntaxError','ReferenceError','AbortError','TimeoutError']);
const originCodes=new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','EPIPE','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','model_not_found','context_length_exceeded','rate_limit_exceeded']);
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const maps=new Map<string,SourceMap|null>();
function mappedFrame(file:string,line:number,column:number):string|undefined{
 const path=relative(root,file).replaceAll('\\','/');
 if(!/^(src|dist)\/[a-zA-Z0-9_/-]+\.(ts|js)$/.test(path)||path.split('/').includes('..')||!existsSync(file))return;
 if(path.startsWith('dist/')){
  try{
   if(!maps.has(file)){if(maps.size>128)maps.clear();maps.set(file,new SourceMap(JSON.parse(readFileSync(file+'.map','utf8'))));}
   const entry=maps.get(file)?.findEntry(line-1,column-1);
   if(entry&&'originalSource' in entry&&entry.originalSource){const source=relative(root,resolve(dirname(file),entry.originalSource)).replaceAll('\\','/');if(/^src\/[a-zA-Z0-9_/-]+\.ts$/.test(source)&&!source.split('/').includes('..'))return `${source}:${Number(entry.originalLine)+1}:${Number(entry.originalColumn)+1}`;}
  }catch{maps.set(file,null);}
 }
 return `${path}:${line}:${column}`;
}
export function safeDiagnostic(value:unknown):SafeDiagnostic|undefined{
 if(!value||typeof value!=='object')return;
 const v=value as Record<string,unknown>;if(v.version!==1)return;
 const out:SafeDiagnostic={version:1};
 if(typeof v.reason==='string'&&Object.hasOwn(DIAGNOSTIC_REASONS,v.reason))out.reason=v.reason as DiagnosticReason;
 if(typeof v.release==='string'&&/^[a-f0-9]{40}$/.test(v.release))out.release=v.release;
 if(typeof v.errorType==='string'&&types.has(v.errorType))out.errorType=v.errorType;
 if(Array.isArray(v.frames))out.frames=v.frames.filter((f):f is string=>typeof f==='string'&&/^(src|dist)\/[a-zA-Z0-9_/-]+\.(ts|js):[1-9][0-9]{0,6}:[1-9][0-9]{0,6}$/.test(f)&&!f.split('/').includes('..')).slice(0,6);
 if(Array.isArray(v.originCodes))out.originCodes=v.originCodes.filter((c):c is string=>typeof c==='string'&&(Object.hasOwn(ERROR_CODES,c)||originCodes.has(c)||/^[0-9][0-9A-Z]{4}$/.test(c))).slice(0,3);
 return out;
}
export function describeDiagnostic(value:SafeDiagnostic):{summary:string;action:string}|undefined{
 const reason=value.reason&&DIAGNOSTIC_REASONS[value.reason];return reason?{summary:reason[1],action:reason[2]}:undefined;
}
export function captureDiagnostic(error:unknown,release=process.env.BUILD_ID):SafeDiagnostic{
 try{
 const e=error instanceof Error?error:undefined;const out:SafeDiagnostic={version:1,errorType:e&&types.has(e.name)?e.name:'Error'};
 if(release&&/^[a-f0-9]{40}$/.test(release))out.release=release;
 if(e instanceof AppError){const reason=(Object.keys(DIAGNOSTIC_REASONS) as DiagnosticReason[]).find(k=>DIAGNOSTIC_REASONS[k][0]===e.message);if(reason)out.reason=reason;}
 const frames:string[]=[];
 for(const line of(e?.stack??'').split('\n').slice(1,20)){
  const match=/^\s*at (?:.*?\()?((?:file:\/\/)?\/[^()\r\n]+):(\d+):(\d+)\)?$/.exec(line);if(!match)continue;
  try{const file=match[1]!.startsWith('file:')?fileURLToPath(match[1]!):match[1]!;const frame=mappedFrame(file,Number(match[2]),Number(match[3]));if(frame&&!/^(src|dist)\/errors\/AppError\./.test(frame)&&!frames.includes(frame))frames.push(frame);}catch{/* Drop unmappable or external frames. */}
  if(frames.length>=6)break;
 }
 if(frames.length)out.frames=frames;
 const codes:string[]=[];let cause:unknown=error;
 for(let i=0;i<3&&cause&&typeof cause==='object';i++){
  const c=cause as {code?:unknown;cause?:unknown};if(typeof c.code==='string'&&(Object.hasOwn(ERROR_CODES,c.code)||originCodes.has(c.code)||/^[0-9][0-9A-Z]{4}$/.test(c.code))&&!codes.includes(c.code))codes.push(c.code);cause=c.cause;
 }
 if(codes.length)out.originCodes=codes;
 return safeDiagnostic(out)!;
 }catch{return{version:1};}
}
