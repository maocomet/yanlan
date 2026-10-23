export const ROTATION_TIME_ZONE='Asia/Shanghai';
const dayFormatter=new Intl.DateTimeFormat('en-CA',{timeZone:ROTATION_TIME_ZONE,year:'numeric',month:'2-digit',day:'2-digit'});
export function beijingDay(now:Date):string{const p=Object.fromEntries(dayFormatter.formatToParts(now).map(v=>[v.type,v.value]));return `${p.year}-${p.month}-${p.day}`;}
export function shiftDay(day:string,offset:number):string{
 if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw Error('Invalid Beijing day');
 const d=new Date(day+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+offset);return d.toISOString().slice(0,10);
}
export function dayBounds(day:string):{start:Date;end:Date}{
 // Intl/IANA is authoritative; solve local midnight without relying on the server TZ.
 function midnight(value:string){const guess=new Date(value+'T00:00:00Z');const parts=new Intl.DateTimeFormat('en-GB',{timeZone:ROTATION_TIME_ZONE,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}).formatToParts(guess);const p=Object.fromEntries(parts.map(v=>[v.type,v.value]));const wall=Date.UTC(+p.year!,+p.month!-1,+p.day!,+p.hour!,+p.minute!,+p.second!);return new Date(guess.getTime()-(wall-guess.getTime()));}
 return{start:midnight(day),end:midnight(shiftDay(day,1))};
}
export const DEFAULT_MIDNIGHT_PROMPT='当前北京时间的一个自然日已经结束。请按照指定整理 Skill，仅回顾本次自然日范围内的有效聊天，识别值得长期保存的新事实、经历、关系变化和观点修正，避免重复记忆，将结构化记忆修改建议写入待审核队列。不得直接修改正式记忆，不得编造经历，不得向用户聊天框发送总结或告别消息。若该自然日没有新增有效聊天，则无需整理、无需修改记忆，返回正常完成状态。';
export const DEFAULT_MANUAL_PROMPT='当前只是一次进行中的对话上下文整理，不代表一天结束。请按照指定 Skill，仅回顾上一次成功轮换以来新增的有效聊天，特别关注正在进行的话题、未完成任务、重要信息和必要的长期记忆变更，生成结构化待审核建议。不要错误地宣称一天结束，不要输出用户可见的告别或总结，也不要直接修改正式记忆。';
