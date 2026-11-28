import {createHash} from 'node:crypto';
import {sql} from 'drizzle-orm';
import type {DbClient} from '../db/db.js';
export const digest=(value:unknown)=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
export async function projection(db:DbClient,agent:string,id:string){
 const row=(await db.execute<{id:string;title:string;section:string;content:string;version:number;append_epoch:number;keywords:string[]}>(sql`SELECT m.id,m.title,m.section,m.content,m.version,m.append_epoch,m.keywords FROM managed_memory m WHERE m.agent_id=${agent} AND m.id=${id} AND m.deleted_at IS NULL AND m.lifecycle_state='active' AND m.read_policy='RECALL' AND m.fixed_slot IS NULL AND NOT(m.section='INTIMACY' AND m.keywords @> '["__yanlan_intimacy_preferences"]'::jsonb)`)).rows[0];
 if(!row)return null;
 const appends=(await db.execute<{content:string}>(sql`SELECT a.content FROM memory_append_v03 a WHERE a.memory_id=${id} AND a.append_epoch=${row.append_epoch} AND a.deleted_at IS NULL AND (a.append_epoch>0 OR NOT EXISTS(SELECT 1 FROM memory_mutation_v03 c WHERE c.memory_id=a.memory_id AND c.action='clear' AND c.before_state->>'format' IS DISTINCT FROM '2' AND c.created_at>=a.created_at)) ORDER BY a.created_at,a.id`)).rows;
 const content=[row.content,...appends.map(a=>a.content)].filter(Boolean).join('\n');
 if(!content.trim())return null;
 const text=[row.title,row.keywords.join('、'),content].join('\n');
 return{...row,text,hash:digest(text)};
}
export function fuse(keyword:string[],vector:string[],limit=4){
 const scores=new Map<string,number>();
 for(const list of[keyword,vector])for(const[id,rank]of list.map((id,i)=>[id,i] as const))scores.set(id,(scores.get(id)??0)+1/(61+rank));
 return [...scores].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,Math.min(20,limit)).map(([id])=>id);
}
