import{sql}from'drizzle-orm';
import type{DbClient}from'../db/db.js';
/** The existing diary preference is the authoritative custom display title; no cache or migration. */
export async function conversationTitles<T extends{id:string;title:string|null}>(db:DbClient,userId:string|undefined,rows:T[]):Promise<T[]>{
 const data=userId?(await db.execute(sql`SELECT data->'diary_v1'->'conversations' AS titles FROM user_preferences WHERE user_id=${userId}`)).rows[0]?.titles:undefined;
 const titles=data&&typeof data==='object'?data as Record<string,{title?:unknown}>:{};
 return rows.map(row=>({...row,title:typeof titles[row.id]?.title==='string'&&titles[row.id]!.title?String(titles[row.id]!.title):row.title||'新的一页'}));
}
