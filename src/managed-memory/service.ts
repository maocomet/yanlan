import {MemoryRelationService} from './relations.js';
import { buildAlwaysMemoryPrompt, buildRecallMemoryPrompt, type RecallPromptEntry } from "./prompts.js";
import { appendToBody, applyPartialEdits } from './partial-edit.js';
import {
  checkToolIdempotency,
  deriveOperationKey,
  getReadBasis,
  hashJson,
  latestMemoryChangeMeta,
  recordReadBasis,
  resolveToolScope,
  sanitizeMemoryForModel,
  sanitizeSocialForModel,
  saveToolIdempotency,
  type TrustedToolScope,
} from './read-basis.js';
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DbClient } from "../db/db.js";
import { AppError } from "../errors/AppError.js";
import { ulid } from "../types/ulid.js";
import { MAX_RECALL_UNITS } from "../context/recall-epoch-ledger.js";
import { cutoffIso, resolveCutoffRecord } from "../memory-retrieval/cutoff.js";
import type {
  FrozenMemoryDependency,
  MemoryRecallRequest,
  MemoryRecallSnapshot,
} from "../memory-recall/types.js";
import { UserAccountRepository } from "../repository/user-account.js";
import type { ToolRegistry } from "../tools/registry.js";

export const SECTIONS = [
  "AI_PROFILE",
  "USER_PROFILE",
  "ANNIVERSARIES",
  "AGREEMENTS",
  "INTIMACY",
  "AI_OPINIONS",
  "USER_OPINIONS",
  "DAILY",
] as const;
const FIXED = ["AI_PROFILE", "USER_PROFILE", "ANNIVERSARIES"];
const OPINIONS = ["AI_OPINIONS", "USER_OPINIONS"];
export interface AgentSettings {
  memory: "off" | "managed" | "ob";
  tools: Record<string, boolean>;
  toolbox?: Record<string, boolean>;
}
export interface MemoryRecord {
  id: string;
  agent_id: string;
  space: string;
  section: string;
  type: string;
  title: string;
  content: string;
  keywords: string[];
  read_policy: string;
  fixed_slot: string | null;
  append_epoch: number;
  lifecycle_state:'active'|'superseded';
  version: number;
  important?: boolean;
  stored_read_policy?: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}
const fail = (message: string): never => {
  throw new AppError("validation_error", { message });
};
const text = (v: unknown, max = 20000): string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max
    ? v.trim()
    : fail("文本为空或超出长度限制");
const bodyText = (v: unknown, max = 20000): string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max
    ? v
    : fail("文本为空或超出长度限制");
const optionalText = (v: unknown, max = 2000): string =>
  v === undefined
    ? ""
    : typeof v === "string" && v.length <= max
      ? v.trim()
      : fail("文本参数类型或长度非法");
const optionalBody = (v: unknown, max = 20000): string =>
  v === undefined
    ? ""
    : typeof v === "string" && v.length <= max
      ? v
      : fail("文本参数类型或长度非法");
const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : fail("参数必须为对象");
function keywords(v: unknown): string[] {
  if (
    !Array.isArray(v) ||
    v.length > 30 ||
    v.some((x) => typeof x !== "string" || !x.trim() || x.length > 100)
  )
    return fail("关键词必须为不超过 30 项的非空字符串数组");
  return [...new Set(v.map((x) => (x as string).trim()))];
}
function space(section: string): string {
  return [
    "AI_PROFILE",
    "USER_PROFILE",
    "ANNIVERSARIES",
    "AGREEMENTS",
    "INTIMACY",
  ].includes(section)
    ? "LINK"
    : section === "DAILY"
      ? "DAILY"
      : "EXISTENCE";
}
/** Historical sources are immutable until the owner explicitly restores a complete version. */
export function assertActiveMemory(m:Pick<MemoryRecord,'lifecycle_state'>):void {
  if(m.lifecycle_state==='superseded')throw new AppError('invalid_state',{
    message:'被取代的历史记忆只读，请先在完整历史中明确恢复版本',
    userMessage:'这条记忆已被取代，只能查看历史；如需修改，请先恢复历史版本',
  });
}
export function isImportantMemory(m:Pick<MemoryRecord,'fixed_slot'|'section'|'keywords'>):boolean {
  return !!m.fixed_slot || (m.section==='INTIMACY'&&m.keywords.includes('__yanlan_intimacy_preferences'));
}
/** Model-facing projection; ordinary revision bodies remain owner-only. */
export function modelMemoryResult(value:unknown):unknown {
  if(!value||typeof value!=='object'||Array.isArray(value))return value;
  const row=value as Record<string,unknown>;
  if(!row.section||OPINIONS.includes(String(row.section)))return value;
  const {revisions: _revisions,...current}=row;
  void _revisions;return current;
}
function memoryView(row:MemoryRecord):MemoryRecord {
  return isImportantMemory(row)?{...row,important:true,stored_read_policy:row.read_policy,read_policy:'ALWAYS'}:{...row,important:false};
}
// Pre-epoch clear operations still have dated audits. Respect that recorded boundary
// without deleting or rewriting their append rows; ambiguous legacy histories remain labelled.
const legacyAppendLive=sql`(a.deleted_at IS NULL AND (a.append_epoch>0 OR NOT EXISTS(SELECT 1 FROM memory_mutation_v03 c WHERE c.memory_id=a.memory_id AND c.action='clear'
  AND c.before_state->>'format' IS DISTINCT FROM '2' AND c.created_at>=a.created_at)))`;
const legacyRevisions=sql`(SELECT jsonb_agg(jsonb_build_object('old_content',r.old_content,'new_content',r.new_content,'reason',r.reason,'source',r.source))
  FROM memory_revision_v03 r WHERE r.memory_id=memory_mutation_v03.memory_id AND r.created_at=memory_mutation_v03.created_at
  AND memory_mutation_v03.before_state->>'format' IS DISTINCT FROM '2')`;
const hash = (v: string) => createHash("sha256").update(v).digest("hex");

/** Independent PostgreSQL implementation of the documented memory behavior; no Android code or data is copied. */
export class ManagedMemoryService {
  constructor(readonly db: DbClient,private readonly readOnlyReads=false) {}
  async authorizeUser(userId:string):Promise<void> {
    // Yanlan currently has a single owner account. Reject secondary/injected accounts
    // rather than treating a valid device session as ownership of every assistant.
    const owner=await new UserAccountRepository(this.db).getPrimary();
    if(!owner||owner.id!==userId)throw new AppError('not_found',{message:'资料不属于当前账号'});
  }
  async settings(agentId: string): Promise<AgentSettings> {
    await this.agent(agentId);
    const r = await this.db.execute(
      sql`SELECT config FROM agent_settings_v03 WHERE agent_id=${agentId}`,
    );
    const config=(r.rows[0]?.config as AgentSettings) ?? { memory: "off", tools: {} };
    return {...config,memory:config.memory==='managed'?'managed':'off'};
  }
  async saveSettings(agentId: string, raw: unknown, toolboxPatch?: Record<string,boolean>): Promise<AgentSettings> {
    await this.agent(agentId);
    const o = object(raw);
    if (!["off", "managed"].includes(String(o.memory)))
      fail("记忆模式非法");
    let tools = object(o.tools ?? {});
    if (
      Object.keys(tools).length > 500 ||
      Object.entries(tools).some(
        ([k, v]) =>
          !/^[A-Za-z0-9_.:-]{1,200}$/.test(k) || typeof v !== "boolean",
      )
    )
      fail("工具权限非法");
    let config: AgentSettings;
    await this.db.transaction(async db=>{
      await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agentId} FOR UPDATE`);
    const previous=await new ManagedMemoryService(db).settings(agentId);
    if(toolboxPatch){o.memory=previous.memory;tools=previous.tools;}
    const toolbox=object(toolboxPatch?{...previous.toolbox,...toolboxPatch}:o.toolbox??previous.toolbox??{});
    if(Object.keys(toolbox).length>500||Object.entries(toolbox).some(([k,v])=>!/^[A-Za-z0-9_.:-]{1,200}$/.test(k)||typeof v!=="boolean"))fail("工具箱配置非法");
    if(Object.entries(toolbox).some(([k,v])=>v===true&&(tools[k]===false||(k==='get_screen_usage'&&tools[k]!==true))&&previous.toolbox?.[k]!==true))fail("请先启用工具，再放入工具箱");
    if(Object.keys(toolbox).some(k=>k.startsWith("wakeup_")||k.startsWith("maintenance_")||k.startsWith("skill_")||k.startsWith("toolbox_")))fail("控制工具不能放入工具箱");
    config = { memory: o.memory, tools, toolbox } as AgentSettings;
    await db.execute(
      sql`INSERT INTO agent_settings_v03(agent_id,config) VALUES(${agentId},${JSON.stringify(config)}::jsonb) ON CONFLICT(agent_id) DO UPDATE SET config=excluded.config,updated_at=now()`,
    );
    if(o.memory==='off'){
      await db.execute(sql`UPDATE rotation_config_v1 SET enabled=false,updated_at=now() WHERE agent_id=${agentId}`);
      await db.execute(sql`UPDATE rotation_task_v1 SET cancel_requested=true,status=CASE WHEN status='running' THEN status ELSE 'cancelled' END,updated_at=now() WHERE agent_id=${agentId} AND status IN ('queued','waiting','retry_wait','running')`);
    }
    if (o.memory === "managed") await new ManagedMemoryService(db).ensureFixed(agentId);
    });
    return config!;
  }
  private async agent(id: string, db: DbClient = this.db): Promise<void> {
    const r = await db.execute(
      sql`SELECT id FROM ai_actor WHERE id=${id} AND status='active'`,
    );
    if (!r.rows.length)
      throw new AppError("not_found", { message: "助手不存在或已停用" });
  }
  async anchors(agentId:string):Promise<MemoryRecord[]> {
    await this.agent(agentId);
    const rows=await this.db.execute(sql`SELECT * FROM managed_memory WHERE agent_id=${agentId} AND deleted_at IS NULL AND (fixed_slot IS NOT NULL OR (section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb)) ORDER BY id`);
    return (rows.rows as unknown as MemoryRecord[]).map(memoryView);
  }
  async list(agentId: string, query = "", includeDeleted=false): Promise<MemoryRecord[]> {
    await this.agent(agentId);
    if (query.length > 200) fail("查询过长");
    const needle = query.toLowerCase();
    const r = await this.db.execute(
      sql`SELECT m.* FROM managed_memory m WHERE m.agent_id=${agentId} AND (${includeDeleted} OR m.lifecycle_state='active') AND (${includeDeleted} OR m.deleted_at IS NULL) AND (${needle}='' OR position(${needle} in lower(m.title||' '||m.content))>0 OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(m.keywords) k WHERE position(${needle} in lower(k))>0) OR EXISTS(SELECT 1 FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch AND ${legacyAppendLive} AND position(${needle} in lower(a.content))>0)) ORDER BY m.updated_at DESC,m.id LIMIT 500`,
    );
    return (r.rows as unknown as MemoryRecord[]).map(memoryView);
  }


  /** Bounded management pagination; tool search and legacy list semantics remain unchanged. */
  async listPage(agentId:string,after=''){
    await this.agent(agentId);
    if(after&&!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(after))fail('分页位置无效');
    const rows=(await this.db.execute(sql`SELECT m.* FROM managed_memory m WHERE m.agent_id=${agentId} AND m.lifecycle_state='active' AND m.deleted_at IS NULL AND m.id>${after} ORDER BY m.id LIMIT 101`)).rows as unknown as MemoryRecord[];
    return {memories:rows.slice(0,100).map(memoryView),next_cursor:rows.length>100?rows[99]!.id:null};
  }

  async relationsPage(agentId:string,after=''){return new MemoryRelationService(this.db).page(agentId,after);}
  async relations(agentId:string,ids?:string[]){return new MemoryRelationService(this.db).list(agentId,ids);}
  async search(agentId:string,raw:unknown):Promise<unknown[]> {
    await this.agent(agentId);
    const o=object(raw),limit=this.resultLimit(o.limit),q=optionalText(o.query,200).toLowerCase();
    return (await this.db.execute(sql`SELECT id,title,space,section,left(content,180) AS snippet,updated_at FROM managed_memory m
      WHERE agent_id=${agentId} AND deleted_at IS NULL AND lifecycle_state='active'
      AND (${o.space===undefined} OR space=${String(o.space??'')}) AND (${o.section===undefined} OR section=${String(o.section??'')})
      AND (${q}='' OR position(${q} in lower(title||' '||content||' '||keywords::text))>0
        OR EXISTS(SELECT 1 FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch AND ${legacyAppendLive} AND position(${q} in lower(a.content))>0))
      ORDER BY updated_at DESC,id DESC LIMIT ${limit}`)).rows;
  }
  private resultLimit(v:unknown,defaultLimit=20):number {
    if(v===undefined)return defaultLimit;
    if(typeof v!=='number'||!Number.isInteger(v)||v<1||v>50)fail('limit必须为1到50');
    return v as number;
  }
  async socialTool(agentId:string,action:string,raw:Record<string,unknown>,source='tool',scope?:TrustedToolScope|null):Promise<unknown> {
    if(!['person_search','event_search','person_get'].includes(action))return this.social(agentId,action,raw,source,scope);
    await this.agent(agentId);
    const limit=this.resultLimit(raw.limit),q=optionalText(raw.query,200).toLowerCase();
    if(action==='person_search')return (await this.db.execute(sql`SELECT id,owner,data->>'name' AS name,data->'aliases' AS aliases,
      left(coalesce(nullif(data->>'opinion',''),nullif(data->>'first_impression',''),data->>'met_how',''),180) AS summary
      FROM social_person_v03 WHERE agent_id=${agentId} AND deleted_at IS NULL
      AND (${raw.owner===undefined} OR owner=${String(raw.owner??'')})
      AND (${q}='' OR position(${q} in lower((data->>'name')||' '||coalesce((data->'aliases')::text,'')))>0)
      ORDER BY id DESC LIMIT ${limit}`)).rows;
    if(action==='event_search')return (await this.db.execute(sql`SELECT e.id,e.person_id,e.title,left(e.content,180) AS snippet,e.occurred_at
      FROM social_event_v03 e JOIN social_person_v03 p ON p.id=e.person_id AND p.agent_id=e.agent_id
      WHERE e.agent_id=${agentId} AND e.deleted_at IS NULL AND p.deleted_at IS NULL
      AND (${raw.person_id===undefined} OR e.person_id=${String(raw.person_id??'')})
      AND (${q}='' OR position(${q} in lower(e.title||' '||e.content||' '||e.keywords::text))>0)
      ORDER BY e.id DESC LIMIT ${limit}`)).rows;
    const id=text(raw.id,100);
    const person=(await this.db.execute(sql`SELECT * FROM social_person_v03 WHERE id=${id} AND agent_id=${agentId} AND deleted_at IS NULL`)).rows[0] as Record<string,unknown>|undefined;
    if(!person)throw new AppError('not_found',{message:'人物不属于当前助手'});
    const events=(await this.db.execute(sql`SELECT id,version,person_id,title,${raw.event_id?sql`content,keywords`:sql`left(content,180) AS snippet`},occurred_at,created_at,updated_at
      FROM social_event_v03 WHERE person_id=${id} AND agent_id=${agentId} AND deleted_at IS NULL
      AND (${!raw.event_id} OR id=${String(raw.event_id??'')}) AND (${!raw.before} OR id<${String(raw.before??'')})
      ORDER BY id DESC LIMIT ${raw.event_id?1:limit+1}`)).rows as Record<string,unknown>[];
    const sliced=events.slice(0,limit);
    if(scope){
      await recordReadBasis(this.db,scope,'social_person',id,{
        version:Number(person.version??1),
        contentHash:hashJson(person),
        snapshot:person,
        complete:true,
      });
      if(raw.event_id&&sliced.length===1){
        const ev=sliced[0]!;
        await recordReadBasis(this.db,scope,'social_event',String(ev.id),{
          version:Number(ev.version??1),
          contentHash:hashJson(ev),
          snapshot:ev,
          complete:true,
        });
      }
    }
    return sanitizeSocialForModel({...person,events:sliced,has_more:events.length>limit,next_cursor:events.length>limit?events[limit-1]?.id:null});
  }

  async get(
    agentId: string,
    id: string,
    db: DbClient = this.db,
    lock = false,
    includeDeleted=false,
    includeRevisions=true,
  ): Promise<MemoryRecord & { appends?: unknown[]; revisions?: unknown[] }> {
    const r = await db.execute(
      sql`SELECT * FROM managed_memory WHERE agent_id=${agentId} AND id=${id} AND (${includeDeleted} OR deleted_at IS NULL) ${lock && !this.readOnlyReads ? sql`FOR UPDATE` : sql``}`,
    );
    if (!r.rows.length)
      throw new AppError("not_found", {
        message: "记忆不存在或不属于当前助手",
      });
    const row = memoryView(r.rows[0] as unknown as MemoryRecord);
    if (lock) return row;
    const appends = await db.execute(
      sql`SELECT a.id,a.content,a.created_at FROM memory_append_v03 a WHERE a.memory_id=${id} AND a.append_epoch=${row.append_epoch} AND ${legacyAppendLive} ORDER BY created_at,id`,
    );
    if(!includeRevisions&&!OPINIONS.includes(row.section))return {...row,appends:appends.rows};
    const changes = await db.execute(sql`SELECT id,action,before_state,created_at FROM memory_mutation_v03 WHERE memory_id=${id} AND agent_id=${agentId} AND before_state->>'format'='2' AND action<>'create' AND before_state->'before'->>'content' IS DISTINCT FROM before_state->'after'->>'content' AND action NOT LIKE 'user_opinion_%' ORDER BY (before_state->'after'->>'version')::integer DESC,id DESC LIMIT 3`);
    const revisions = changes.rows.length ? changes.rows.map(r=>{
      const p=object(r.before_state),before=p.before as Record<string,unknown>|null,after=p.after as Record<string,unknown>|null;
      return {id:r.id,operation:r.action,change_kind:p.change_kind,old_content:before?.content??'',new_content:after?.content??'',reason:p.reason,source:p.source,created_at:r.created_at};
    }) : (await db.execute(sql`SELECT id,old_content,new_content,reason,source,created_at FROM memory_revision_v03 WHERE memory_id=${id} AND old_content IS DISTINCT FROM new_content ORDER BY id DESC LIMIT 3`)).rows;
    return { ...row, appends: appends.rows, revisions };
  }

  async ensureFixed(agentId: string): Promise<void> {
    await this.agent(agentId);
    for (const section of FIXED)
      await this.db.execute(
        sql`INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy,fixed_slot) VALUES(${ulid()},${agentId},'LINK',${section},'NORMAL',${section},'','[]'::jsonb,'ALWAYS',${section}) ON CONFLICT(agent_id,fixed_slot) DO NOTHING`,
      );
    // A separate ordinary ALWAYS item, not a fourth fixed_slot (the database permits three).
    await this.db.transaction(async db=>{
      await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agentId} FOR UPDATE`);
      await db.execute(sql`INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) SELECT ${ulid()},${agentId},'LINK','INTIMACY','NORMAL','亲密偏好','','["__yanlan_intimacy_preferences"]'::jsonb,'ALWAYS' WHERE NOT EXISTS (SELECT 1 FROM managed_memory WHERE agent_id=${agentId} AND deleted_at IS NULL AND section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb)`);
    });
  }

  async appendHistory(agentId:string,id:string,before?:string,limit=20) {
    const current=await this.get(agentId,id,this.db,true,true);this.resultLimit(limit);
    const rows=(await this.db.execute(sql`SELECT a.id,a.content,a.append_epoch,a.created_at,a.deleted_at,a.superseded_by,a.original_append_id,(a.append_epoch=${current.append_epoch} AND ${legacyAppendLive}) AS currently_active
      FROM memory_append_v03 a WHERE memory_id=${id} AND (${!before} OR a.id<${before??''}) ORDER BY a.id DESC LIMIT ${limit+1}`)).rows;
    return {items:rows.slice(0,limit),next_cursor:rows.length>limit?String(rows[limit-1]!.id):null};
  }
  async history(agentId:string,id:string,before?:string,limit=20) {
    const current=await this.get(agentId,id,this.db,true,true);
    this.resultLimit(limit);
    const rows=(await this.db.execute(sql`SELECT id,action,before_state,created_at,${legacyRevisions} AS legacy_revisions FROM memory_mutation_v03
      WHERE agent_id=${agentId} AND memory_id=${id} AND action NOT LIKE 'user_opinion_%'
      AND (${before===undefined} OR (CASE WHEN before_state->>'format'='2' THEN (before_state->'after'->>'version')::integer ELSE 0 END,id) <
        (SELECT CASE WHEN c.before_state->>'format'='2' THEN (c.before_state->'after'->>'version')::integer ELSE 0 END,c.id FROM memory_mutation_v03 c WHERE c.id=${before??''} AND c.agent_id=${agentId} AND c.memory_id=${id}))
      ORDER BY CASE WHEN before_state->>'format'='2' THEN (before_state->'after'->>'version')::integer ELSE 0 END DESC,id DESC LIMIT ${limit+1}`)).rows;
    return {current_version:current.version,items:rows.slice(0,limit).map(r=>this.historyEntry(r)),next_cursor:rows.length>limit?String(rows[limit-1]!.id):null};
  }
  private historyEntry(r:Record<string,unknown>) {
    const payload=object(r.before_state),modern=payload.format===2;
    const original=Array.isArray(r.legacy_revisions)&&r.legacy_revisions.length===1?object(r.legacy_revisions[0]):null;
    const before=modern?payload.before:original?{...payload,content:original.old_content}:payload;
    const after=modern?payload.after:original?{content:original.new_content}:null;
    return {id:r.id,operation:r.action,created_at:r.created_at,source:payload.source??original?.source??'legacy_unknown',reason:payload.reason??original?.reason??'',
      before,after,change_kind:payload.change_kind,restored_from:payload.restored_from,restorable:modern&&!!after,legacy:!modern};
  }
  async historyDetail(agentId:string,id:string,historyId:string,db:DbClient=this.db) {
    await this.get(agentId,id,db,true,true);
    const r=(await db.execute(sql`SELECT id,action,before_state,created_at,${legacyRevisions} AS legacy_revisions FROM memory_mutation_v03 WHERE id=${historyId} AND agent_id=${agentId} AND memory_id=${id} AND action NOT LIKE 'user_opinion_%'`)).rows[0];
    if(!r)throw new AppError('not_found',{message:'历史版本不存在'});
    return this.historyEntry(r);
  }
  async toolCardPayload(agentId:string,id:string,db:DbClient=this.db){
    const current=await this.get(agentId,id,db,false,false,false);
    return {
      ...modelMemoryResult(current) as object,
      related_memories:(await new MemoryRelationService(db).list(agentId,[id])).map(r=>({
        id:r.from_memory_id===id?r.to_memory_id:r.from_memory_id,
        title:r.from_memory_id===id?r.to_title:r.from_title,
        kind:r.kind,
        relation_id:r.id,
        direction:r.from_memory_id===id?'outgoing':'incoming',
        lifecycle_state:r.from_memory_id===id?r.to_state:r.from_state,
      })),
    };
  }
  async toolGet(agentId:string,o:Record<string,unknown>,scope?:TrustedToolScope|null) {
    const id=text(o.id,100);
    const current=await this.get(agentId,id,this.db,false,false,false);
    if(!OPINIONS.includes(current.section)&&(o.history_id||(o.view&&o.view!=='current')))
      fail('非观点记忆的修订历史仅供用户在记忆页面查看');
    if(o.history_id){
      const revision=current.revisions?.find(r=>(r as {id?:unknown}).id===text(o.history_id,100));
      if(!revision)fail('模型仅可读取最近三次正文修订；更早历史由用户查看');
      return sanitizeMemoryForModel(revision);
    }
    if(o.view==='append_history')return this.appendHistory(agentId,id,o.before?text(o.before,100):undefined,this.resultLimit(o.limit));
    if(o.view==='history'){
      if(o.before)fail('模型仅可读取最近三次正文修订；更早历史由用户查看');
      return {items:(current.revisions??[]).slice(0,Math.min(3,this.resultLimit(o.limit))).map(r=>sanitizeMemoryForModel(r)),next_cursor:null};
    }
    const fullCard=await this.toolCardPayload(agentId,id);
    const offset=o.offset===undefined?0:Number(o.offset);
    const maxChars=o.max_chars===undefined?48000:Number(o.max_chars);
    const totalChars=current.content.length;
    const isSliced=offset>0||totalChars>maxChars;
    const endOffset=Math.min(totalChars,offset+maxChars);
    let complete=!isSliced||(offset===0&&endOffset>=totalChars);
    if(scope&&isSliced&&offset>0&&endOffset>=totalChars){
      const prior=await getReadBasis(this.db,scope,'memory',id);
      if(prior&&prior.read_version===current.version&&Number(prior.snapshot?.delivered_up_to??0)>=offset){
        complete=true;
      }
    }
    if(scope){
      await recordReadBasis(this.db,scope,'memory',id,{
        version:current.version,
        appendEpoch:current.append_epoch,
        contentHash:hashJson({content:current.content,appends:current.appends??[]}),
        snapshot:{...(fullCard as Record<string,unknown>),version:current.version,append_epoch:current.append_epoch,delivered_up_to:endOffset},
        complete,
      });
    }
    const output:Record<string,unknown>={
      ...(sanitizeMemoryForModel(fullCard) as Record<string,unknown>),
      ...(isSliced?{
        content:current.content.slice(offset,endOffset),
        truncated:endOffset<totalChars,
        complete,
        offset,
        total_chars:totalChars,
        ...(endOffset<totalChars?{next_offset:endOffset}:{}),
      }:{}),
    };
    return output;
  }
  private async checkpoint(agentId:string,id:string,db:DbClient,includeDeleted=false) {
    const memory=await this.get(agentId,id,db,true,includeDeleted);
    const appends=(await db.execute(sql`SELECT a.id,a.content,a.created_at FROM memory_append_v03 a WHERE a.memory_id=${id} AND a.append_epoch=${memory.append_epoch} AND ${legacyAppendLive} ORDER BY created_at,id`)).rows;
    return {...memory,appends};
  }
  private async recordChange(db:DbClient,agentId:string,id:string,action:string,before:unknown,after:unknown,source:string,reason='',details:Record<string,unknown>={}) {
    await db.execute(sql`INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state)
      VALUES(${ulid()},${agentId},${id},${action},${JSON.stringify({format:2,before,after,source,reason,...details})}::jsonb)`);
  }
  private conflict():never {throw new AppError('conflict',{message:'记忆版本已变化，请重新读取后再修改',userMessage:'记忆已被更新，请重新读取后再保存'});}
  async proposals(agentId:string) {
    await this.agent(agentId);
    return (await this.db.execute(sql`SELECT p.id,p.before_state,p.created_at FROM memory_mutation_v03 p WHERE p.agent_id=${agentId} AND p.action='user_opinion_proposal' AND p.created_at>now()-interval '1 day'
      AND NOT EXISTS(SELECT 1 FROM memory_mutation_v03 c WHERE c.agent_id=p.agent_id AND c.action='user_opinion_confirmed' AND c.before_state->>'proposal_id'=p.id)
      ORDER BY p.id DESC LIMIT 50`)).rows;
  }
  async rejectProposal(agentId:string,id:string,userId:string) {
    return this.db.transaction(async db=>{
      const p=(await db.execute(sql`SELECT id,memory_id FROM memory_mutation_v03 WHERE id=${id} AND agent_id=${agentId} AND action='user_opinion_proposal' FOR UPDATE`)).rows[0];
      if(!p)throw new AppError('not_found',{message:'观点提案不存在'});
      const existing=(await db.execute(sql`SELECT id FROM memory_mutation_v03 WHERE action='user_opinion_confirmed' AND agent_id=${agentId} AND before_state->>'proposal_id'=${id}`)).rows;
      if(!existing.length)await db.execute(sql`INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES(${ulid()},${agentId},${String(p.memory_id)},'user_opinion_confirmed',${JSON.stringify({proposal_id:id,user_id:userId,outcome:'rejected'})}::jsonb)`);
      return {decided:true};
    });
  }
  async confirmProposal(agentId:string,id:string,userId:string) {
    return this.db.transaction(async db=>{
      await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agentId} FOR UPDATE`);
      const p=(await db.execute(sql`SELECT * FROM memory_mutation_v03 WHERE id=${id} AND agent_id=${agentId} AND action='user_opinion_proposal' AND created_at>now()-interval '1 day' FOR UPDATE`)).rows[0];
      if(!p)throw new AppError('not_found',{message:'待确认观点不存在或已过期'});
      const approved=(await db.execute(sql`SELECT id FROM memory_mutation_v03 WHERE action='user_opinion_confirmed' AND agent_id=${agentId} AND before_state->>'proposal_id'=${id}`)).rows;
      if(approved.length)return {already_confirmed:true};
      const payload=object(p.before_state),result=await this.mutateInTransaction(db,agentId,String(payload.action),object(payload.request),'user:'+userId);
      await db.execute(sql`INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES(${ulid()},${agentId},${String(p.memory_id)},'user_opinion_confirmed',${JSON.stringify({proposal_id:id,user_id:userId})}::jsonb)`);
      return result;
    });
  }
  async mutate(agentId:string,action:string,raw:unknown,source='tool',scope?:TrustedToolScope|null):Promise<unknown> {
    await this.agent(agentId);
    const o=object(raw);
    if(['link','split','merge'].includes(action)||action==='create'&&Object.hasOwn(o,'related_to'))return new MemoryRelationService(this.db).mutate(agentId,action==='create'?'create_related':action,o,source,scope);
    const result=await this.db.transaction(db=>this.mutateInTransaction(db,agentId,action,o,source,scope));
    return source.startsWith('user:')?result:modelMemoryResult(result);
  }
  async mutateInTransaction(db:DbClient,agentId:string,action:string,o:Record<string,unknown>,source:string,scope?:TrustedToolScope|null):Promise<unknown> {
    const assistantMode=!source.startsWith('user:')&&o.expected_version===undefined&&!!scope;
    const opKey=source.startsWith('user:')?undefined:deriveOperationKey(scope,o.operation_key);
    const reqHash=opKey?hashJson(['memory_'+action,o]):undefined;
    if(opKey&&reqHash&&o.no_change!==true){
      const prior=await checkToolIdempotency(db,agentId,opKey,reqHash);
      if(prior!==undefined)return prior;
    }
    if(action==='create'){
      const section=String(o.section??'DAILY');
      if(!SECTIONS.includes(section as typeof SECTIONS[number])||FIXED.includes(section))fail('只能创建非固定分类记忆');
      const policy=String(o.read_policy??'RECALL'),keys=keywords(o.keywords??[]),content=bodyText(o.content),title=text(o.title,200);
      if(keys.some(k=>k.startsWith('__yanlan_')))fail('系统资料标记不能用于新建普通记忆');
      if(!['ALWAYS','RECALL','MANUAL'].includes(policy)||(policy==='RECALL'&&!keys.length))fail('读取规则或关键词非法');
      const id=ulid();
      await db.execute(sql`INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) VALUES(${id},${agentId},${space(section)},${section},${OPINIONS.includes(section)?'OPINION':'NORMAL'},${title},${content},${JSON.stringify(keys)}::jsonb,${policy})`);
      await this.recordChange(db,agentId,id,action,null,await this.checkpoint(agentId,id,db),source);
      const created=await this.get(agentId,id,db);
      if(scope){
        const card=await this.toolCardPayload(agentId,id,db);
        await recordReadBasis(db,scope,'memory',id,{version:created.version,appendEpoch:created.append_epoch,contentHash:hashJson({content:created.content,appends:created.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:created.version,append_epoch:created.append_epoch,delivered_up_to:created.content.length},complete:true});
        const response=assistantMode?{ok:true,status:'applied',memory:sanitizeMemoryForModel(card)}:created;
        if(opKey&&reqHash)await saveToolIdempotency(db,agentId,opKey,'memory_create',reqHash,response);
        return response;
      }
      return created;
    }
    const id=text(o.id,100),old=await this.checkpoint(agentId,id,db,action==='restore');
    if(o.expected_version!==undefined){
      if(!Number.isSafeInteger(o.expected_version)||o.expected_version!==old.version)this.conflict();
    }else{
      if(!scope)throw new AppError('validation_error',{message:'缺少可信执行范围或显式版本号'});
      if(o.no_change===true&&(action==='update'||action==='change_opinion')){
        assertActiveMemory(old);
        const card=await this.toolCardPayload(agentId,id,db);
        await recordReadBasis(db,scope,'memory',id,{version:old.version,appendEpoch:old.append_epoch,contentHash:hashJson({content:old.content,appends:old.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:old.version,append_epoch:old.append_epoch,delivered_up_to:old.content.length},complete:true});
        return {ok:true,status:'skipped',changed:false,id,reason:typeof o.reason==='string'?o.reason:''};
      }
      const basis=await getReadBasis(db,scope,'memory',id);
      if(!basis||!basis.complete){
        const card=await this.toolCardPayload(agentId,id,db);
        await recordReadBasis(db,scope,'memory',id,{version:old.version,appendEpoch:old.append_epoch,contentHash:hashJson({content:old.content,appends:old.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:old.version,append_epoch:old.append_epoch,delivered_up_to:old.content.length},complete:true});
        return {ok:false,status:'needs_read',reason:'修改前尚未读取该记忆的最新完整内容，已为你返回当前最新卡片，请查看后再决定修改或传入 no_change:true 放弃。',next_step:'请查看返回的 memory 后重新调用工具，无需填写版本号。',memory:sanitizeMemoryForModel(card)};
      }
      if(basis.read_version!==old.version){
        const card=await this.toolCardPayload(agentId,id,db),meta=await latestMemoryChangeMeta(db,agentId,id);
        await recordReadBasis(db,scope,'memory',id,{version:old.version,appendEpoch:old.append_epoch,contentHash:hashJson({content:old.content,appends:old.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:old.version,append_epoch:old.append_epoch,delivered_up_to:old.content.length},complete:true});
        return {ok:false,status:'conflict',reason:'目标记忆在读取后已被更新，已为你返回当前最新卡片，请核对变化后重新决定或传入 no_change:true 放弃。',...(meta?{changes:meta}:{}),next_step:'请查看返回的最新 memory 后重新调用工具，无需填写版本号。',memory:sanitizeMemoryForModel(card)};
      }
    }
    if(!['append','update','change_opinion','clear','delete','restore'].includes(action))fail('未知记忆操作');
    if(action!=='restore')assertActiveMemory(old);
    else if(!source.startsWith('user:'))throw new AppError('forbidden',{message:'历史恢复需要用户明确操作'});
    let reason=typeof o.reason==='string'?o.reason:'';
    if(action==='append'){
      if(typeof o.content!=='string'||o.content.trim().length===0||o.content.length>20000)fail('补充正文为空或超出长度限制');
      const rawContent=o.content as string;
      if(isImportantMemory(old)){
        const nextContent=appendToBody(old.content,rawContent);
        const maxLen=Math.max(20000,old.content.length);
        if(nextContent.length>maxLen)fail(`补充后正文超出长度限制（${nextContent.length}/${maxLen}）`);
        await db.execute(sql`UPDATE managed_memory SET content=${nextContent} WHERE id=${id} AND agent_id=${agentId}`);
      }else{
        await db.execute(sql`INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) VALUES(${ulid()},${id},${rawContent},${old.append_epoch})`);
      }
    }else if(action==='change_opinion'){
      if(!OPINIONS.includes(old.section)||old.type!=='OPINION')fail('观点修订仅支持AI_OPINIONS和USER_OPINIONS');
      const kind=String(o.change_kind??'');if(!['fact_update','correction','change','withdrawal'].includes(kind))fail('必须区分事实更新、文字修正、观点改变和撤回');
      reason=text(o.reason,2000);
      const title=text(o.title??old.title,200),keys=keywords(o.keywords??old.keywords),policy=String(o.read_policy??old.read_policy);
      if(!['ALWAYS','RECALL','MANUAL'].includes(policy)||(policy==='RECALL'&&!keys.length))fail('读取规则或关键词非法');
      let content=old.content;
      let appendChanges:Array<{append_id:string;action:'edit'|'delete';before:string;after?:string}>=[];
      if(o.edits!==undefined){
        const editRes=applyPartialEdits({body:old.content,appends:(old.appends??[]) as Array<{id:string;content:string}>,edits:o.edits as unknown[],allowEmptyBody:kind==='withdrawal'});
        if(!editRes.ok)return {ok:false,status:editRes.status,reason:editRes.message,...(editRes.anchor?{anchor:editRes.anchor}:{}),...(editRes.match_count?{match_count:editRes.match_count}:{}),...(editRes.candidates?{candidates:editRes.candidates}:{})};
        content=editRes.nextBody;
        appendChanges=editRes.appendChanges;
      }else{
        content=kind==='withdrawal'?optionalBody(o.new_content,20000):bodyText(o.new_content);
      }
      const changed=content!==old.content||appendChanges.length>0||title!==old.title||policy!==old.read_policy||JSON.stringify(keys)!==JSON.stringify(old.keywords)||kind==='withdrawal';
      if(assistantMode&&!changed){
        const card=await this.toolCardPayload(agentId,id,db);
        await recordReadBasis(db,scope!,'memory',id,{version:old.version,appendEpoch:old.append_epoch,contentHash:hashJson({content:old.content,appends:old.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:old.version,append_epoch:old.append_epoch,delivered_up_to:old.content.length},complete:true});
        return {ok:true,status:'no_change',changed:false,memory:sanitizeMemoryForModel(card)};
      }
      for(const ac of appendChanges){
        if(ac.action==='delete'){
          await db.execute(sql`UPDATE memory_append_v03 SET deleted_at=now() WHERE id=${ac.append_id} AND memory_id=${id} AND deleted_at IS NULL`);
        }else{
          const orig=(old.appends as Array<{id:string;content:string;created_at:Date;original_append_id?:string|null}>).find(a=>a.id===ac.append_id)!;
          const nextAppendId=ulid();
          await db.execute(sql`INSERT INTO memory_append_v03(id,memory_id,content,append_epoch,created_at,original_append_id) VALUES(${nextAppendId},${id},${ac.after!},${old.append_epoch},${new Date(String(orig.created_at))},${orig.original_append_id??orig.id})`);
          await db.execute(sql`UPDATE memory_append_v03 SET deleted_at=now(),superseded_by=${nextAppendId} WHERE id=${ac.append_id} AND memory_id=${id} AND deleted_at IS NULL`);
        }
      }
      if(content!==old.content)await db.execute(sql`INSERT INTO memory_revision_v03(id,memory_id,old_content,new_content,reason,source) VALUES(${ulid()},${id},${old.content},${content},${reason},${source+':'+kind})`);
      await db.execute(sql`UPDATE managed_memory SET content=${content},title=${title},keywords=${JSON.stringify(keys)}::jsonb,read_policy=${policy},append_epoch=append_epoch+${kind==='withdrawal'?1:0} WHERE id=${id} AND agent_id=${agentId}`);
    }else if(action==='update'){
      if(old.type==='OPINION')fail('观点必须通过观点修订工具修改');
      const section=isImportantMemory(old)?old.section:String(o.section??old.section);
      if(!SECTIONS.includes(section as typeof SECTIONS[number])||OPINIONS.includes(section)||(!isImportantMemory(old)&&FIXED.includes(section)))fail('不允许将普通记忆改为固定资料或观点');
      const keys=isImportantMemory(old)?old.keywords:keywords(o.keywords??old.keywords),policy=isImportantMemory(old)?'ALWAYS':String(o.read_policy??old.read_policy);
      if(!['ALWAYS','RECALL','MANUAL'].includes(policy)||(policy==='RECALL'&&!keys.length))fail('读取规则或关键词非法');
      if(!isImportantMemory(old)&&keys.some(k=>k.startsWith('__yanlan_')))fail('普通记忆不能伪装为固定资料');
      const title=isImportantMemory(old)?old.title:text(o.title??old.title,200);
      let content=old.content;
      let appendChanges:Array<{append_id:string;action:'edit'|'delete';before:string;after?:string}>=[];
      if(o.edits!==undefined){
        const editRes=applyPartialEdits({body:old.content,appends:(old.appends??[]) as Array<{id:string;content:string}>,edits:o.edits as unknown[],allowEmptyBody:false});
        if(!editRes.ok)return {ok:false,status:editRes.status,reason:editRes.message,...(editRes.anchor?{anchor:editRes.anchor}:{}),...(editRes.match_count?{match_count:editRes.match_count}:{}),...(editRes.candidates?{candidates:editRes.candidates}:{})};
        content=editRes.nextBody;
        appendChanges=editRes.appendChanges;
      }else{
        content=o.content===undefined?old.content:optionalBody(o.content,20000);
      }
      const changed=content!==old.content||appendChanges.length>0||title!==old.title||section!==old.section||policy!==old.read_policy||JSON.stringify(keys)!==JSON.stringify(old.keywords);
      if(assistantMode&&!changed){
        const card=await this.toolCardPayload(agentId,id,db);
        await recordReadBasis(db,scope!,'memory',id,{version:old.version,appendEpoch:old.append_epoch,contentHash:hashJson({content:old.content,appends:old.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:old.version,append_epoch:old.append_epoch,delivered_up_to:old.content.length},complete:true});
        return {ok:true,status:'no_change',changed:false,memory:sanitizeMemoryForModel(card)};
      }
      for(const ac of appendChanges){
        if(ac.action==='delete'){
          await db.execute(sql`UPDATE memory_append_v03 SET deleted_at=now() WHERE id=${ac.append_id} AND memory_id=${id} AND deleted_at IS NULL`);
        }else{
          const orig=(old.appends as Array<{id:string;content:string;created_at:Date;original_append_id?:string|null}>).find(a=>a.id===ac.append_id)!;
          const nextAppendId=ulid();
          await db.execute(sql`INSERT INTO memory_append_v03(id,memory_id,content,append_epoch,created_at,original_append_id) VALUES(${nextAppendId},${id},${ac.after!},${old.append_epoch},${new Date(String(orig.created_at))},${orig.original_append_id??orig.id})`);
          await db.execute(sql`UPDATE memory_append_v03 SET deleted_at=now(),superseded_by=${nextAppendId} WHERE id=${ac.append_id} AND memory_id=${id} AND deleted_at IS NULL`);
        }
      }
      await db.execute(sql`UPDATE managed_memory SET content=${content},title=${title},keywords=${JSON.stringify(keys)}::jsonb,read_policy=${policy},section=${section},space=${space(section)} WHERE id=${id} AND agent_id=${agentId}`);
    }else if(action==='clear'){
      if(!isImportantMemory(old))fail('仅重要资料可清空');
      await db.execute(sql`UPDATE managed_memory SET content='',append_epoch=append_epoch+1 WHERE id=${id} AND agent_id=${agentId}`);
    }else if(action==='delete'){
      if(isImportantMemory(old))fail('固定资料不可删除，请使用清空');
      await db.execute(sql`UPDATE managed_memory SET deleted_at=now() WHERE id=${id} AND agent_id=${agentId}`);
    }else if(action==='restore'){
      const h=await this.historyDetail(agentId,id,text(o.history_id,100),db);
      if(o.side!==undefined&&!['before','after'].includes(String(o.side)))fail('历史恢复方向非法');
      const target=((o.side??(h.operation==='delete'?'before':'after'))==='before'?h.before:h.after) as Record<string,unknown>|null;
      if(h.legacy||!target||target.deleted_at||!Array.isArray(target.appends))fail('旧记录未保存完整快照，不能伪造历史恢复');
      reason=text(o.reason??'用户恢复历史版本',2000);
      // Explicit restore reactivates the selected body, not its historical lifecycle state.
      // Never reactivate old append rows: a new epoch preserves both the original and restore audit.
      await db.execute(sql`UPDATE managed_memory SET deleted_at=NULL,lifecycle_state='active',section=${isImportantMemory(old)?old.section:String(target!.section)},space=${isImportantMemory(old)?old.space:String(target!.space)},type=${isImportantMemory(old)?old.type:String(target!.type)},content=${String(target!.content)},title=${isImportantMemory(old)?old.title:String(target!.title)},keywords=${JSON.stringify(isImportantMemory(old)?old.keywords:target!.keywords)}::jsonb,read_policy=${isImportantMemory(old)?'ALWAYS':String(target!.read_policy)},append_epoch=append_epoch+1 WHERE id=${id} AND agent_id=${agentId}`);
      for(const item of target!.appends as Array<Record<string,unknown>>)
        await db.execute(sql`INSERT INTO memory_append_v03(id,memory_id,content,append_epoch,created_at) VALUES(${ulid()},${id},${String(item.content)},${old.append_epoch+1},${new Date(String(item.created_at))})`);
      if(old.type==='OPINION'&&old.content!==String(target!.content))await db.execute(sql`INSERT INTO memory_revision_v03(id,memory_id,old_content,new_content,reason,source) VALUES(${ulid()},${id},${old.content},${String(target!.content)},${reason},${source+':restore'})`);
    }
    const bumped=await db.execute(sql`UPDATE managed_memory SET version=version+1,updated_at=now() WHERE id=${id} AND agent_id=${agentId} AND version=${old.version} RETURNING version`);
    if(bumped.rows.length!==1)this.conflict();
    const after=action==='delete'?{...old,deleted_at:new Date().toISOString(),version:old.version+1}:await this.checkpoint(agentId,id,db);
    await this.recordChange(db,agentId,id,action,old,after,source,reason,{change_kind:o.change_kind,restored_from:o.history_id});
    if(action==='delete'){
      const response=assistantMode?{ok:true,status:'applied',deleted:true,id}:{deleted:true,version:old.version+1};
      if(opKey&&reqHash)await saveToolIdempotency(db,agentId,opKey,'memory_delete',reqHash,response);
      return response;
    }
    const updated=await this.get(agentId,id,db);
    if(scope){
      const card=await this.toolCardPayload(agentId,id,db);
      await recordReadBasis(db,scope,'memory',id,{version:updated.version,appendEpoch:updated.append_epoch,contentHash:hashJson({content:updated.content,appends:updated.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:updated.version,append_epoch:updated.append_epoch,delivered_up_to:updated.content.length},complete:true});
      const response=assistantMode?{ok:true,status:'applied',memory:sanitizeMemoryForModel(card)}:updated;
      if(opKey&&reqHash)await saveToolIdempotency(db,agentId,opKey,'memory_'+action,reqHash,response);
      return response;
    }
    return updated;
  }
  async social(
    agentId: string,
    action: string,
    raw: unknown,
    source='tool',
    scope?:TrustedToolScope|null,
  ): Promise<unknown> {
    await this.agent(agentId);
    const o = object(raw);
    return this.db.transaction(async (db) => {
      if (action === "person_search" || action === "event_search") {
        const q = optionalText(o.query, 200).toLowerCase();
        const r =
          action === "person_search"
            ? await db.execute(
                sql`SELECT * FROM social_person_v03 WHERE agent_id=${agentId} AND deleted_at IS NULL AND (${q}='' OR position(${q} in lower(data::text))>0) ORDER BY id LIMIT 200`,
              )
            : await db.execute(
                sql`SELECT e.* FROM social_event_v03 e JOIN social_person_v03 p ON p.id=e.person_id AND p.agent_id=e.agent_id WHERE e.agent_id=${agentId} AND e.deleted_at IS NULL AND p.deleted_at IS NULL AND (${q}='' OR position(${q} in lower(e.id||' '||e.title||' '||e.content||' '||e.keywords::text))>0) ORDER BY e.id LIMIT 200`,
              );
        return r.rows;
      }
      const event = action.startsWith("event_");
      const assistantMode=!source.startsWith('user:')&&o.expected_version===undefined&&!!scope;
      const opKey=source.startsWith('user:')?undefined:deriveOperationKey(scope,o.operation_key);
      const reqHash=opKey?hashJson(['social_'+action,o]):undefined;
      if(opKey&&reqHash&&o.no_change!==true){
        const prior=await checkToolIdempotency(db,agentId,opKey,reqHash);
        if(prior!==undefined)return prior;
      }
      if (action === "person_create") {
        const id = ulid();
        const owner = String(o.owner ?? "ASSISTANT");
        if (!["ASSISTANT", "USER"].includes(owner)) fail("社交归属非法");
        const data = {
          name: text(o.name, 100),
          aliases: keywords(o.aliases ?? []),
          first_impression: optionalText(o.first_impression),
          opinion: optionalText(o.opinion),
          met_how: optionalText(o.met_how),
          contact: optionalText(o.contact),
        };
        const r = await db.execute(
          sql`INSERT INTO social_person_v03(id,agent_id,owner,data) VALUES(${id},${agentId},${owner},${JSON.stringify(data)}::jsonb) RETURNING *`,
        );
        const created=r.rows[0] as Record<string,unknown>;
        if(scope){
          await recordReadBasis(db,scope,'social_person',id,{version:Number(created.version??1),contentHash:hashJson(created),snapshot:created,complete:true});
          const res=assistantMode?{ok:true,status:'applied',person:sanitizeSocialForModel(created)}:created;
          if(opKey&&reqHash)await saveToolIdempotency(db,agentId,opKey,'social_person_create',reqHash,res);
          return res;
        }
        return created;
      }
      if (action === "event_create") {
        const personId = text(o.person_id, 100);
        const p = await db.execute(
          sql`SELECT id FROM social_person_v03 WHERE id=${personId} AND agent_id=${agentId} AND deleted_at IS NULL FOR UPDATE`,
        );
        if (!p.rows.length)
          throw new AppError("not_found", { message: "人物不属于当前助手" });
        const occurred = o.occurred_at == null ? null : Number(o.occurred_at);
        if (occurred !== null && !Number.isSafeInteger(occurred))
          fail("事件时间须为 Unix 毫秒");
        const r = await db.execute(
          sql`INSERT INTO social_event_v03(id,agent_id,person_id,title,content,keywords,occurred_at) VALUES(${ulid()},${agentId},${personId},${text(o.title, 200)},${text(o.content)},${JSON.stringify(keywords(o.keywords ?? []))}::jsonb,${occurred}) RETURNING *`,
        );
        const created=r.rows[0] as Record<string,unknown>;
        if(scope){
          await recordReadBasis(db,scope,'social_event',String(created.id),{version:Number(created.version??1),contentHash:hashJson(created),snapshot:created,complete:true});
          const res=assistantMode?{ok:true,status:'applied',event:sanitizeSocialForModel(created)}:created;
          if(opKey&&reqHash)await saveToolIdempotency(db,agentId,opKey,'social_event_create',reqHash,res);
          return res;
        }
        return created;
      }
      const id = text(o.id, 100);
      const table = event ? sql`social_event_v03` : sql`social_person_v03`;
      const r = await db.execute(
        sql`SELECT * FROM ${table} WHERE id=${id} AND agent_id=${agentId} AND deleted_at IS NULL FOR UPDATE`,
      );
      if (!r.rows.length)
        throw new AppError("not_found", { message: "社交记录不属于当前助手" });
      if (action === "person_get")
        return {
          ...r.rows[0],
          events: (
            await db.execute(
              sql`SELECT * FROM social_event_v03 WHERE person_id=${id} AND agent_id=${agentId} AND deleted_at IS NULL ORDER BY id`,
            )
          ).rows,
        };
      const curRow=r.rows[0] as Record<string,unknown>;
      const entityKind=event?'social_event':'social_person';
      if(o.expected_version!==undefined){
        if(!Number.isSafeInteger(o.expected_version)||o.expected_version!==curRow.version)this.conflict();
      }else{
        if(!scope)throw new AppError('validation_error',{message:'缺少可信执行范围或显式版本号'});
        if(o.no_change===true&&action.endsWith('_update')){
          await recordReadBasis(db,scope,entityKind,id,{version:Number(curRow.version??1),contentHash:hashJson(curRow),snapshot:curRow,complete:true});
          return {ok:true,status:'skipped',changed:false,id,reason:typeof o.reason==='string'?o.reason:''};
        }
        const basis=await getReadBasis(db,scope,entityKind,id);
        if(!basis||!basis.complete){
          await recordReadBasis(db,scope,entityKind,id,{version:Number(curRow.version??1),contentHash:hashJson(curRow),snapshot:curRow,complete:true});
          return {ok:false,status:'needs_read',reason:'修改前尚未读取该社交记录的最新内容，已返回当前最新记录，请确认后再提交或传入 no_change:true 放弃。',...(event?{event:sanitizeSocialForModel(curRow)}:{person:sanitizeSocialForModel(curRow)})};
        }
        if(basis.read_version!==curRow.version){
          await recordReadBasis(db,scope,entityKind,id,{version:Number(curRow.version??1),contentHash:hashJson(curRow),snapshot:curRow,complete:true});
          return {ok:false,status:'conflict',reason:'该社交记录自读取后已被更新，已返回最新内容，请核对后再决定。',...(event?{event:sanitizeSocialForModel(curRow)}:{person:sanitizeSocialForModel(curRow)})};
        }
      }
      let nextData=curRow.data;
      if (action.endsWith("_delete"))
        await db.execute(
          sql`UPDATE ${table} SET deleted_at=now(),updated_at=now() WHERE id=${id} AND agent_id=${agentId}`,
        );
      else if (action === "event_update"){
        const nextOccurred=o.occurred_at===undefined?curRow.occurred_at:Number.isSafeInteger(o.occurred_at)?o.occurred_at as number:fail('事件时间须为Unix毫秒');
        const nextTitle=text(o.title ?? curRow.title, 200);
        const nextContent=text(o.content ?? curRow.content);
        const nextKeys=keywords(o.keywords ?? curRow.keywords);
        if(assistantMode&&nextOccurred===curRow.occurred_at&&nextTitle===curRow.title&&nextContent===curRow.content&&JSON.stringify(nextKeys)===JSON.stringify(curRow.keywords)){
          return {ok:true,status:'no_change',changed:false,event:sanitizeSocialForModel(curRow)};
        }
        await db.execute(
          sql`UPDATE social_event_v03 SET occurred_at=${nextOccurred},title=${nextTitle},content=${nextContent},keywords=${JSON.stringify(nextKeys)}::jsonb,updated_at=now() WHERE id=${id} AND agent_id=${agentId}`,
        );
      }else if (action === "person_update") {
        const data = { ...object(curRow.data) };
        for (const k of [
          "name",
          "first_impression",
          "opinion",
          "met_how",
          "contact",
        ])
          if (o[k] !== undefined)
            data[k] = k === "name" ? text(o[k], 100) : optionalText(o[k]);
        if (o.aliases !== undefined) data.aliases = keywords(o.aliases);
        nextData=data;
        if(assistantMode&&JSON.stringify(nextData)===JSON.stringify(curRow.data)){
          return {ok:true,status:'no_change',changed:false,person:sanitizeSocialForModel(curRow)};
        }
        await db.execute(
          sql`UPDATE social_person_v03 SET data=${JSON.stringify(data)}::jsonb,updated_at=now() WHERE id=${id} AND agent_id=${agentId}`,
        );
      } else fail("未知社交操作");
      const bumped=await db.execute(sql`UPDATE ${table} SET version=version+1 WHERE id=${id} AND agent_id=${agentId} AND version=${Number(curRow.version)} RETURNING *`);
      if(bumped.rows.length!==1)this.conflict();
      const afterRow=bumped.rows[0] as Record<string,unknown>;
      await this.recordChange(db,agentId,id,'social_'+action,curRow,afterRow,source);
      if(scope&&!action.endsWith('_delete')){
        await recordReadBasis(db,scope,entityKind,id,{version:Number(afterRow.version??1),contentHash:hashJson(afterRow),snapshot:afterRow,complete:true});
      }
      const res=assistantMode
        ? (action.endsWith('_delete')?{ok:true,status:'applied',deleted:true,id}:{ok:true,status:'applied',id,...(event?{event:sanitizeSocialForModel(afterRow)}:{person:sanitizeSocialForModel(afterRow)})})
        : { success: true, id };
      if(opKey&&reqHash)await saveToolIdempotency(db,agentId,opKey,'social_'+action,reqHash,res);
      return res;
    });
  }
  async recall(req: MemoryRecallRequest,v2?:{query:string;vectorIds:string[]}): Promise<MemoryRecallSnapshot> {
    const config = await this.settings(req.agentId);
    const now = new Date().toISOString();
    const q = v2?Array.from(v2.query).slice(-2000).join(''):req.triggerText.slice(0, 2000);
    const snapshot: MemoryRecallSnapshot = {
      schemaVersion: 1,
      mode: config.memory === "managed" ? "auto" : "off",
      query: q,
      normalizedQuery: q,
      queryHash: hash(q),
      toolName: "managed_memory",
      toolVersion: "managed-memory-v03",
      bridgeVersion: "yanlan-managed-memory-v03",
      requestedAt: now,
      completedAt: now,
      status: "disabled",
      budget: {
        topK: MAX_RECALL_UNITS,
        maxItemChars: 4000,
        maxTotalChars: 12000,
        maxEstimatedTokens: 3000,
        timeoutMs: 2000,
        maxConcurrent: 1,
      },
      items: [],
      truncated: false,
      contextTruncated: false,
    };
    if (config.memory !== "managed") return snapshot;
    if(req.includeAlways!==false)await this.ensureFixed(req.agentId);
    const asOfIso = cutoffIso(req.cutoff);
    const recallCutoff = req.cutoff ? { ...req.cutoff, allowHistoricalReconstruction: req.cutoff.allowHistoricalReconstruction ?? true } : undefined;
    const recallRows = await this.db.execute(v2?sql`SELECT * FROM managed_memory WHERE agent_id=${req.agentId} AND deleted_at IS NULL AND lifecycle_state='active' AND ((${req.includeAlways!==false} AND (read_policy='ALWAYS' OR (section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb))) OR (read_policy='RECALL' AND (id IN (SELECT id FROM managed_memory WHERE agent_id=${req.agentId} AND deleted_at IS NULL AND lifecycle_state='active' AND read_policy='RECALL' AND (position(lower(id) in lower(${q}))>0 OR (title<>'' AND position(lower(title) in lower(${q}))>0) OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(keywords) k WHERE k<>'' AND position(lower(k) in lower(${q}))>0)) ORDER BY id LIMIT 20) OR id IN (SELECT jsonb_array_elements_text(${JSON.stringify(v2.vectorIds.slice(0,20))}::jsonb))))) ORDER BY id`:sql`SELECT * FROM managed_memory WHERE agent_id=${req.agentId} AND deleted_at IS NULL AND lifecycle_state='active' AND ((${req.includeAlways!==false} AND (read_policy='ALWAYS' OR (section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb))) OR (read_policy='RECALL' AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(keywords) k WHERE position(lower(k) in lower(${q}))>0))) ORDER BY id`,
    );
    const rawMemories = recallRows.rows as unknown as MemoryRecord[];
    const appendRows = await this.db.execute(
      sql`SELECT a.memory_id,a.content,a.created_at FROM memory_append_v03 a JOIN managed_memory m ON m.id=a.memory_id WHERE m.agent_id=${req.agentId} AND m.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(rawMemories.map(m=>m.id))}::jsonb)) AND m.deleted_at IS NULL AND a.append_epoch=m.append_epoch AND ${legacyAppendLive} ORDER BY a.created_at,a.id`,
    );
    const memories: MemoryRecord[] = [];
    for (const memory of rawMemories) {
      if(isImportantMemory(memory))memory.read_policy="ALWAYS";
      const allAppends = appendRows.rows.filter((a) => a.memory_id === memory.id);
      if (memory.read_policy === 'RECALL' && recallCutoff) {
        const hasPostAppend = asOfIso !== null && allAppends.some((a) => new Date(String(a.created_at)).getTime() > Date.parse(asOfIso));
        const res = await resolveCutoffRecord(this.db, req.agentId, 'managed_memory', memory.id, {
          createdAt: memory.created_at,
          updatedAt: memory.updated_at,
          hasPostCutoffAppend: hasPostAppend,
        }, recallCutoff);
        if (res.status === 'skip') continue;
        if (res.status === 'reconstructed' && res.managed) {
          memory.title = res.managed.title;
          memory.content = res.managed.content;
          memory.keywords = res.managed.keywords;
          memory.version = res.managed.version;
          memory.append_epoch = res.managed.append_epoch;
          memory.section = res.managed.section;
          const suffix = res.managed.appends
            .map((a) => "\n[追加 " + new Date(a.created_at).toISOString() + "] " + String(a.content))
            .join("");
          if (suffix) memory.content += suffix;
          memories.push(memory);
          continue;
        }
      }
      const suffix = allAppends
        .filter((a) => asOfIso === null || memory.read_policy === 'ALWAYS' || new Date(String(a.created_at)).getTime() <= Date.parse(asOfIso))
        .map(
          (a) =>
            "\n[追加 " +
            new Date(a.created_at as string).toISOString() +
            "] " +
            String(a.content),
        )
        .join("");
      if (suffix) memory.content += suffix;
      memories.push(memory);
    }
    const candidates: Array<RecallPromptEntry & { policy?: string; dependencies?: FrozenMemoryDependency[] }> = memories
      .filter((m) => m.read_policy === "ALWAYS" && m.content)
      .map(m=>({...m,policy:"ALWAYS",memoryVersion:m.version}))
      .sort(
        (a, b) =>
          (a.fixed_slot ? 0 : 1) - (b.fixed_slot ? 0 : 1) ||
          a.id.localeCompare(b.id),
      );
    let count = 0;
    let recallBudget = v2 || req.poolForDedup ? Number.MAX_SAFE_INTEGER : 4000;
    const needle = q.toLowerCase();
    const rawPeople = (
      await this.db.execute(
        v2?sql`SELECT p.id,p.data,p.version,p.created_at,p.updated_at FROM social_person_v03 p WHERE p.agent_id=${req.agentId} AND p.deleted_at IS NULL AND (position(lower(p.id) in lower(${q}))>0 OR (coalesce(p.data->>'name','')<>'' AND position(lower(p.data->>'name') in lower(${q}))>0) OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p.data->'aliases')='array' THEN p.data->'aliases' ELSE '[]'::jsonb END) alias WHERE alias<>'' AND position(lower(alias) in lower(${q}))>0) OR EXISTS(SELECT 1 FROM social_event_v03 e WHERE e.person_id=p.id AND e.agent_id=p.agent_id AND e.deleted_at IS NULL AND (position(lower(e.id) in lower(${q}))>0 OR (e.title<>'' AND position(lower(e.title) in lower(${q}))>0) OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(e.keywords) k WHERE k<>'' AND position(lower(k) in lower(${q}))>0)))) ORDER BY p.id LIMIT 20`:sql`SELECT id,data,version,created_at,updated_at FROM social_person_v03 WHERE agent_id=${req.agentId} AND deleted_at IS NULL ORDER BY id`,
      )
    ).rows as Array<{ id: string; data: Record<string, unknown>; version: number; created_at: Date | string; updated_at: Date | string }>;
    const people: Array<{ id: string; data: Record<string, unknown>; version: number }> = [];
    for (const p of rawPeople) {
      if (recallCutoff) {
        const res = await resolveCutoffRecord(this.db, req.agentId, 'social_person', p.id, { createdAt: p.created_at, updatedAt: p.updated_at }, recallCutoff);
        if (res.status === 'skip') continue;
        if (res.status === 'reconstructed' && res.person) {
          people.push({ id: p.id, data: res.person.data, version: res.person.version });
          continue;
        }
      }
      if ((p.data.read_policy ?? 'RECALL') === 'RECALL') people.push(p);
    }
    const rawEvents = (
      await this.db.execute(
        v2?sql`SELECT e.* FROM social_event_v03 e JOIN social_person_v03 p ON p.id=e.person_id AND p.agent_id=e.agent_id WHERE e.agent_id=${req.agentId} AND e.deleted_at IS NULL AND p.deleted_at IS NULL AND (position(lower(e.id) in lower(${q}))>0 OR (e.title<>'' AND position(lower(e.title) in lower(${q}))>0) OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(e.keywords) k WHERE k<>'' AND position(lower(k) in lower(${q}))>0)) ORDER BY e.id LIMIT 20`:sql`SELECT e.* FROM social_event_v03 e JOIN social_person_v03 p ON p.id=e.person_id AND p.agent_id=e.agent_id WHERE e.agent_id=${req.agentId} AND e.deleted_at IS NULL AND p.deleted_at IS NULL ORDER BY e.id`,
      )
    ).rows as Array<{
      id: string;
      person_id: string;
      title: string;
      content: string;
      keywords: string[];
      occurred_at?: string | number | null;
      version?: number;
      created_at: Date | string;
      updated_at: Date | string;
    }>;
    const validPersonIds = new Set(people.map((p) => p.id));
    const events: typeof rawEvents = [];
    for (const e of rawEvents) {
      if (!validPersonIds.has(e.person_id)) continue;
      if (recallCutoff) {
        const res = await resolveCutoffRecord(this.db, req.agentId, 'social_event', e.id, { createdAt: e.created_at, updatedAt: e.updated_at }, recallCutoff);
        if (res.status === 'skip') continue;
        if (res.status === 'reconstructed' && res.event) {
          if (!validPersonIds.has(res.event.person_id)) continue;
          events.push({ ...e, ...res.event });
          continue;
        }
      }
      events.push(e);
    }
    const recalled: Array<RecallPromptEntry & { dependencies?: FrozenMemoryDependency[] }> = [];
    for (const p of people) {
      const hits = events.filter(
        (e) =>
          e.person_id === p.id &&
          (e.keywords.some((k) => needle.includes(k.toLowerCase())) || !!v2&&(needle.includes(e.id.toLowerCase())||!!e.title&&needle.includes(e.title.toLowerCase()))),
      );
      const names = [
        p.data.name,
        ...(Array.isArray(p.data.aliases) ? p.data.aliases : []),
      ];
      if (
        !hits.length &&
        !(v2&&needle.includes(p.id.toLowerCase())) && !names.some(
          (n) => typeof n === "string" && needle.includes(n.toLowerCase()),
        )
      )
        continue;
      const fullPersonContent = ['人物：'+p.data.name,Array.isArray(p.data.aliases)&&p.data.aliases.length?'别名：'+p.data.aliases.join('、'):'',...Object.entries({first_impression:'第一印象',opinion:'对人物的看法',met_how:'认识方式',contact:'联系方式'}).flatMap(([key,label])=>p.data[key]?[label+'：'+p.data[key]]:[])].filter(Boolean).join('\n');
      const personContent = fullPersonContent.slice(0,hits.length?1500:4000);
      if (hits.length > 0) {
        const aliasList = Array.isArray(p.data.aliases) ? p.data.aliases.map(String) : [];
        const personKeywords = [String(p.data.name ?? ''), ...aliasList];
        const personDep: FrozenMemoryDependency = {
          id: p.id,
          kind: 'social_person',
          title: String(p.data.name),
          section: 'SOCIAL_PERSON',
          memoryVersion: p.version ?? 1,
          projectionHash: hash([String(p.data.name ?? ''), personKeywords.join('、'), fullPersonContent].join('\n')),
          content: personContent,
          contentHash: hash(personContent),
        };
        for (let idx = 0; idx < hits.length; idx++) {
          const e = hits[idx]!;
          recalled.push({
            id: e.id,
            title: e.title,
            section: "SOCIAL_EVENT",
            ...(v2 ? { memoryVersion: e.version } : {}),
            personId: p.id,
            eventId: e.id,
            matchedKeyword: e.keywords.find(k => needle.includes(k.toLowerCase())) ?? (v2 ? e.title : undefined),
            content: "人物事件：" + e.title + "\n" + (e.occurred_at != null ? "发生时间（Unix毫秒）：" + e.occurred_at + "\n" : "") + e.content,
            ...(idx === 0 ? { dependencies: [personDep] } : {}),
          });
        }
      } else {
        recalled.push({
          id: p.id,
          title: String(p.data.name),
          section: "SOCIAL_PERSON",
          ...(v2 ? { memoryVersion: p.version } : {}),
          personId: p.id,
          matchedKeyword: String(names.find(n => typeof n === 'string' && needle.includes(n.toLowerCase())) ?? (v2 ? p.id : '')),
          content: personContent,
        });
      }
    }
    for (const m of memories
      .filter((m) => m.read_policy === "RECALL")
      .sort((a, b) => a.id.localeCompare(b.id)))
      if (m.keywords.some((k) => needle.includes(k.toLowerCase())) || !!v2&&(v2.vectorIds.includes(m.id)||needle.includes(m.id.toLowerCase())||!!m.title&&needle.includes(m.title.toLowerCase())))
        recalled.push({ id: m.id,title:m.title,section:m.section,memoryVersion:m.version,matchedKeyword:m.keywords.find(k=>needle.includes(k.toLowerCase()))??(v2?(needle.includes(m.id.toLowerCase())?m.id:!!m.title&&needle.includes(m.title.toLowerCase())?m.title:undefined):undefined), content: m.content });
    const lexical=v2?recalled.filter(i=>i.matchedKeyword).sort((a,b)=>Number(!needle.includes(a.id.toLowerCase()))-Number(!needle.includes(b.id.toLowerCase()))||a.id.localeCompare(b.id)).slice(0,20):recalled;
    const pool=v2?[...lexical,...recalled.filter(i=>v2.vectorIds.includes(i.id)&&!lexical.some(l=>l.id===i.id))]:recalled;
    const unitLimit = v2 || req.poolForDedup ? 40 : MAX_RECALL_UNITS;
    for (const item of pool) {
      if (count >= unitLimit || recallBudget <= 0) {
        snapshot.truncated = true;
        break;
      }
      const maxSlice = req.poolForDedup && !v2 ? Math.min(4000, recallBudget) : recallBudget;
      const content = item.content.slice(0, maxSlice);
      if (!req.poolForDedup) recallBudget -= content.length;
      count++;
      candidates.push({ ...item, content, policy: "RECALL" });
    }
    const alwaysPromptItems: RecallPromptEntry[]=[];const recallPromptItems: RecallPromptEntry[]=[];
    let budget = 12000;
    for (const item of candidates) {
      const content =
        (req.fullAlways&&item.policy==='ALWAYS'||v2&&item.policy==='RECALL')
          ? item.content
          : item.content.slice(0, req.poolForDedup && item.policy === 'RECALL' ? 4000 : Math.min(4000, budget));
      if (!content) {
        snapshot.truncated = true;
        continue;
      }
      const truncated = content.length < item.content.length;
      if((item.policy!=='ALWAYS'||!req.fullAlways) && !(req.poolForDedup && item.policy === 'RECALL'))budget -= content.length;
      snapshot.truncated ||= truncated;
      (item.policy==='RECALL'?recallPromptItems:alwaysPromptItems).push({...item,content});
      snapshot.items.push({
        id: item.id,policy:item.policy==='RECALL'?'RECALL':'ALWAYS',title:item.title,section:item.section,matchedKeyword:item.matchedKeyword,personId:item.personId,eventId:item.eventId,memoryVersion:item.memoryVersion,
        ...(item.dependencies?.length ? { dependencies: item.dependencies } : {}),
        content,
        contentHash: hash(content),
        truncated,
      });
    }
    snapshot.promptSections={always:buildAlwaysMemoryPrompt(alwaysPromptItems),recall:buildRecallMemoryPrompt(recallPromptItems)};
    if(v2)snapshot.budget={...snapshot.budget,topK:4,maxItemChars:16000,maxTotalChars:16000,maxEstimatedTokens:4000,timeoutMs:800};
    snapshot.status = snapshot.items.length ? "completed" : "empty";
    return snapshot;
  }
}

export { MEMORY_TOOL_NAMES, MEMORY_DECLARATIONS } from './declarations.js';
import { MEMORY_TOOL_NAMES, validateMemoryArguments } from './declarations.js';
export function registerMemoryTools(
  registry: ToolRegistry,
  service: ManagedMemoryService,
): void {
  for (const name of MEMORY_TOOL_NAMES)
    registry.registerBuiltin(name, async (req, ctx) => {
      const id = ctx.agentId;
      const settings = id ? await service.settings(id) : undefined;
      if (
        !id ||
        settings?.memory !== "managed" ||
        settings.tools[name] === false
      )
        throw new AppError("validation_error", {
          message: "当前助手未启用新记忆系统",
        });
      const o = validateMemoryArguments(name,req.arguments ?? {});
      const scope = await resolveToolScope(service.db, ctx.toolCallId);
      const result =
        name === "memory_search"
          ? await service.search(id, o)
          : name === "memory_get"
            ? await service.toolGet(id, o, scope)
            : name.startsWith("social_")
              ? await service.socialTool(id, name.slice(7), o,"tool:"+ctx.toolCallId, scope)
              : await service.mutate(id, name.slice(7), o,"tool:"+ctx.toolCallId, scope);
      return { status: "completed", result };
    });
}
