import {Temporal} from '@js-temporal/polyfill';
import {AppError} from '../errors/AppError.js';
export const KINDS=['stale_review','too_long','possible_conflict','possible_duplicate','mixed_events'] as const;
export const STATES=['pending','deferred','handled','kept','expired'] as const;
export type Kind=typeof KINDS[number];
export interface CheckConfig extends Record<string,unknown>{agent_id:string;version:number;enabled:boolean;timezone:string;old_quota:number;long_quota:number;pair_quota:number;daily_cap:number;active_cap:number;request_limit:number;token_limit:number;output_limit:number;next_due_at:Date|null}
export const DEFAULTS={version:0,enabled:false,timezone:'Asia/Shanghai',old_quota:5,long_quota:5,pair_quota:2,daily_cap:10,active_cap:10,request_limit:1,token_limit:12000,output_limit:2000,next_due_at:null};
export const bad=(message:string):never=>{throw new AppError('validation_error',{message,userMessage:message});};
export const conflict=():never=>{throw new AppError('version_conflict',{message:'记录或记忆版本已变化，请重新查看',userMessage:'记录或记忆版本已变化，请重新查看'});};
export function object(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))return bad('参数必须为对象');return v as Record<string,unknown>;}
export function localDay(now:Date,zone:string):string{return Temporal.Instant.from(now.toISOString()).toZonedDateTimeISO(zone).toPlainDate().toString();}
export function previousDay(day:string,days:number):string{return Temporal.PlainDate.from(day).subtract({days}).toString();}
export function midnight(day:string,zone:string):Date{return new Date(Temporal.PlainDate.from(day).toZonedDateTime({timeZone:zone,plainTime:'00:00'}).epochMilliseconds);}
export function nextMidnight(now:Date,zone:string):Date{return midnight(Temporal.PlainDate.from(localDay(now,zone)).add({days:1}).toString(),zone);}
export function validateConfig(raw:unknown){const x=object(raw);const allowed=['version','enabled','timezone','old_quota','long_quota','pair_quota','daily_cap','active_cap','request_limit','token_limit','output_limit'];if(Object.keys(x).some(k=>!allowed.includes(k)))bad('未知体检设置');
 if(!Number.isInteger(x.version)||Number(x.version)<0||typeof x.enabled!=='boolean'||typeof x.timezone!=='string'||x.timezone.length>80||/^[+-]/.test(x.timezone))bad('体检设置无效');try{localDay(new Date(),x.timezone as string);}catch{bad('请填写有效 IANA 时区');}
 for(const [key,min,max]of[['old_quota',0,5],['long_quota',0,5],['pair_quota',0,2],['daily_cap',1,10],['active_cap',1,10],['request_limit',1,3],['token_limit',1000,12000],['output_limit',256,4000]]as const)if(!Number.isInteger(x[key])||Number(x[key])<min||Number(x[key])>max)bad('检查或费用配额超出范围');return x;
}
export interface Source extends Record<string,unknown>{id:string;title:string;section:string;fixed_slot?:string|null;version:number;append_epoch:number;content_hash:string;char_count:number;body:string;keywords:string[];created_at:Date;updated_at:Date;lifecycle_state:string;deleted_at:Date|null}
export interface Ref {id:string;title:string;version:number;content_hash:string}
export interface Candidate {kinds:Kind[];refs:Ref[];evidence:Record<string,unknown>;check_kind:'stale_review'|'too_long'|'semantic'}
export interface CheckRun extends Record<string,unknown>{id:string;agent_id:string;target_day:string;timezone:string;config_version:number;status:string;snapshot:{config:CheckConfig;model_fingerprint?:string;consent_version?:number};candidates:Candidate[];cursor:number;attempts:number;requests:number;reserved_tokens:number;lease_token:string|null;lease_until:Date|null;outbound_started_at:Date|null;semantic_result:unknown;metrics:Record<string,unknown>}
export const ref=(s:Source):Ref=>({id:s.id,title:s.title,version:s.version,content_hash:s.content_hash});
