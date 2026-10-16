import { buildAlwaysMemoryPrompt, buildRecallMemoryPrompt, type RecallPromptEntry } from "./prompts.js";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Database, DbClient } from "../db/db.js";
import { AppError } from "../errors/AppError.js";
import { ulid } from "../types/ulid.js";
import type {
  MemoryRecallRequest,
  MemoryRecallSnapshot,
} from "../memory-recall/types.js";
import type { RuntimeToolDeclaration } from "../runtime/types.js";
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
const optionalText = (v: unknown, max = 2000): string =>
  v === undefined
    ? ""
    : typeof v === "string" && v.length <= max
      ? v.trim()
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
const hash = (v: string) => createHash("sha256").update(v).digest("hex");

/** Independent PostgreSQL implementation of the documented memory behavior; no Android code or data is copied. */
export class ManagedMemoryService {
  constructor(private readonly db: Database) {}
  async settings(agentId: string): Promise<AgentSettings> {
    await this.agent(agentId);
    const r = await this.db.execute(
      sql`SELECT config FROM agent_settings_v03 WHERE agent_id=${agentId}`,
    );
    const config=(r.rows[0]?.config as AgentSettings) ?? { memory: "off", tools: {} };
    return {...config,memory:config.memory==='managed'?'managed':'off'};
  }
  async saveSettings(agentId: string, raw: unknown): Promise<AgentSettings> {
    await this.agent(agentId);
    const o = object(raw);
    if (!["off", "managed"].includes(String(o.memory)))
      fail("记忆模式非法");
    const tools = object(o.tools ?? {});
    if (
      Object.keys(tools).length > 500 ||
      Object.entries(tools).some(
        ([k, v]) =>
          !/^[A-Za-z0-9_.:-]{1,200}$/.test(k) || typeof v !== "boolean",
      )
    )
      fail("工具权限非法");
    const config = { memory: o.memory, tools };
    await this.db.execute(
      sql`INSERT INTO agent_settings_v03(agent_id,config) VALUES(${agentId},${JSON.stringify(config)}::jsonb) ON CONFLICT(agent_id) DO UPDATE SET config=excluded.config,updated_at=now()`,
    );
    if (o.memory === "managed") await this.ensureFixed(agentId);
    return config as AgentSettings;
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
    return rows.rows as unknown as MemoryRecord[];
  }
  async list(agentId: string, query = ""): Promise<MemoryRecord[]> {
    await this.agent(agentId);
    if (query.length > 200) fail("查询过长");
    const needle = query.toLowerCase();
    const r = await this.db.execute(
      sql`SELECT m.* FROM managed_memory m WHERE m.agent_id=${agentId} AND m.deleted_at IS NULL AND (${needle}='' OR position(${needle} in lower(m.title||' '||m.content))>0 OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(m.keywords) k WHERE position(${needle} in lower(k))>0) OR EXISTS(SELECT 1 FROM memory_append_v03 a WHERE a.memory_id=m.id AND position(${needle} in lower(a.content))>0)) ORDER BY m.updated_at DESC,m.id LIMIT 500`,
    );
    return r.rows as unknown as MemoryRecord[];
  }

  async get(
    agentId: string,
    id: string,
    db: DbClient = this.db,
    lock = false,
  ): Promise<MemoryRecord & { appends?: unknown[]; revisions?: unknown[] }> {
    const r = await db.execute(
      sql`SELECT * FROM managed_memory WHERE agent_id=${agentId} AND id=${id} AND deleted_at IS NULL ${lock ? sql`FOR UPDATE` : sql``}`,
    );
    if (!r.rows.length)
      throw new AppError("not_found", {
        message: "记忆不存在或不属于当前助手",
      });
    const row = r.rows[0] as unknown as MemoryRecord;
    if (lock) return row;
    const appends = await db.execute(
      sql`SELECT id,content,created_at FROM memory_append_v03 WHERE memory_id=${id} ORDER BY created_at,id`,
    );
    const revisions = await db.execute(
      sql`SELECT old_content,new_content,reason,source,created_at FROM memory_revision_v03 WHERE memory_id=${id} ORDER BY created_at DESC,id DESC LIMIT 3`,
    );
    return { ...row, appends: appends.rows, revisions: revisions.rows };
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

  async mutate(
    agentId: string,
    action: string,
    raw: unknown,
  ): Promise<unknown> {
    await this.agent(agentId);
    const o = object(raw);
    return this.db.transaction(async (db) => {
      if (action === "create") {
        const section = String(o.section ?? "DAILY");
        if (
          !SECTIONS.includes(section as (typeof SECTIONS)[number]) ||
          FIXED.includes(section)
        )
          fail("只能创建非固定分类记忆");
        const policy = String(o.read_policy ?? "RECALL");
        if (!["ALWAYS", "RECALL", "MANUAL"].includes(policy))
          fail("读取规则非法");
        const keys = keywords(o.keywords ?? []);
        if (policy === "RECALL" && !keys.length) fail("RECALL 记忆需要关键词");
        const id = ulid();
        const content = text(o.content);
        const title = text(o.title, 200);
        await db.execute(
          sql`INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) VALUES(${id},${agentId},${space(section)},${section},${OPINIONS.includes(section) ? "OPINION" : "NORMAL"},${title},${content},${JSON.stringify(keys)}::jsonb,${policy})`,
        );
        return this.get(agentId, id, db);
      }
      const id = text(o.id, 100);
      const old = await this.get(agentId, id, db, true);
      if (action === "append") {
        const content = text(o.content);
        await db.execute(
          sql`INSERT INTO memory_append_v03(id,memory_id,content) VALUES(${ulid()},${id},${content})`,
        );
      } else if (action === "change_opinion") {
        if (old.type !== "OPINION") fail("只允许通过观点修订工具修改观点");
        const content = text(o.new_content);
        const reason = text(o.reason, 2000);
        const title = text(o.title ?? old.title, 200);
        const keys = keywords(o.keywords ?? old.keywords);
        const policy = String(o.read_policy ?? old.read_policy);
        if (
          !["ALWAYS", "RECALL", "MANUAL"].includes(policy) ||
          (policy === "RECALL" && !keys.length)
        )
          fail("读取规则或关键词非法");
        await db.execute(
          sql`INSERT INTO memory_revision_v03(id,memory_id,old_content,new_content,reason,source) VALUES(${ulid()},${id},${old.content},${content},${reason},'user_or_tool')`,
        );
        await db.execute(
          sql`UPDATE managed_memory SET content=${content},title=${title},keywords=${JSON.stringify(keys)}::jsonb,read_policy=${policy} WHERE id=${id} AND agent_id=${agentId}`,
        );
      } else if (action === "update") {
        if (old.type === "OPINION") fail("观点必须提供修订原因");
        const content = text(o.content);
        const keys = old.fixed_slot
          ? old.keywords
          : keywords(o.keywords ?? old.keywords);
        const policy = old.fixed_slot
          ? "ALWAYS"
          : String(o.read_policy ?? old.read_policy);
        if (
          !["ALWAYS", "RECALL", "MANUAL"].includes(policy) ||
          (policy === "RECALL" && !keys.length)
        )
          fail("读取规则或关键词非法");
        await db.execute(
          sql`UPDATE managed_memory SET content=${content},title=${old.fixed_slot ? old.title : text(o.title ?? old.title, 200)},keywords=${JSON.stringify(keys)}::jsonb,read_policy=${policy} WHERE id=${id} AND agent_id=${agentId}`,
        );
      } else if (action === "clear") {
        if (!old.fixed_slot) fail("仅固定资料可清空");
        await db.execute(
          sql`UPDATE managed_memory SET content='' WHERE id=${id} AND agent_id=${agentId}`,
        );
      } else if (action === "delete") {
        if (old.fixed_slot) fail("固定资料不可删除，请使用清空");
        await db.execute(
          sql`UPDATE managed_memory SET deleted_at=now() WHERE id=${id} AND agent_id=${agentId}`,
        );
      } else fail("未知记忆操作");
      await db.execute(
        sql`INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES(${ulid()},${agentId},${id},${action},${JSON.stringify(old)}::jsonb)`,
      );
      await db.execute(
        sql`UPDATE managed_memory SET updated_at=now() WHERE id=${id} AND agent_id=${agentId}`,
      );
      return action === "delete"
        ? { deleted: true }
        : this.get(agentId, id, db);
    });
  }
  async social(
    agentId: string,
    action: string,
    raw: unknown,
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
        return r.rows[0];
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
        return r.rows[0];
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
      if (action.endsWith("_delete"))
        await db.execute(
          sql`UPDATE ${table} SET deleted_at=now(),updated_at=now() WHERE id=${id} AND agent_id=${agentId}`,
        );
      else if (action === "event_update")
        await db.execute(
          sql`UPDATE social_event_v03 SET title=${text(o.title ?? r.rows[0]!.title, 200)},content=${text(o.content ?? r.rows[0]!.content)},keywords=${JSON.stringify(keywords(o.keywords ?? r.rows[0]!.keywords))}::jsonb,updated_at=now() WHERE id=${id} AND agent_id=${agentId}`,
        );
      else if (action === "person_update") {
        const data = { ...object(r.rows[0]!.data) };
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
        await db.execute(
          sql`UPDATE social_person_v03 SET data=${JSON.stringify(data)}::jsonb,updated_at=now() WHERE id=${id} AND agent_id=${agentId}`,
        );
      } else fail("未知社交操作");
      await db.execute(
        sql`INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES(${ulid()},${agentId},${id},${"social_" + action},${JSON.stringify(r.rows[0])}::jsonb)`,
      );
      return { success: true, id };
    });
  }
  async recall(req: MemoryRecallRequest): Promise<MemoryRecallSnapshot> {
    const config = await this.settings(req.agentId);
    const now = new Date().toISOString();
    const q = req.triggerText.slice(0, 2000);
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
        topK: 5,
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
    await this.ensureFixed(req.agentId);
    const recallRows = await this.db.execute(
      sql`SELECT * FROM managed_memory WHERE agent_id=${req.agentId} AND deleted_at IS NULL AND (read_policy='ALWAYS' OR (read_policy='RECALL' AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(keywords) k WHERE position(lower(k) in lower(${q}))>0))) ORDER BY id`,
    );
    const memories = recallRows.rows as unknown as MemoryRecord[];
    const appendRows = await this.db.execute(
      sql`SELECT a.memory_id,a.content,a.created_at FROM memory_append_v03 a JOIN managed_memory m ON m.id=a.memory_id WHERE m.agent_id=${req.agentId} AND m.deleted_at IS NULL ORDER BY a.created_at,a.id`,
    );
    for (const memory of memories) {
      const suffix = appendRows.rows
        .filter((a) => a.memory_id === memory.id)
        .map(
          (a) =>
            "\n[追加 " +
            new Date(a.created_at as string).toISOString() +
            "] " +
            String(a.content),
        )
        .join("");
      if (suffix) memory.content += suffix;
    }
    const candidates: Array<RecallPromptEntry & { policy?: string }> = memories
      .filter((m) => m.read_policy === "ALWAYS" && m.content)
      .sort(
        (a, b) =>
          (a.fixed_slot ? 0 : 1) - (b.fixed_slot ? 0 : 1) ||
          a.id.localeCompare(b.id),
      );
    let count = 0;
    let recallBudget = 4000;
    const needle = q.toLowerCase();
    const people = (
      await this.db.execute(
        sql`SELECT id,data FROM social_person_v03 WHERE agent_id=${req.agentId} AND deleted_at IS NULL ORDER BY id`,
      )
    ).rows as Array<{ id: string; data: Record<string, unknown> }>;
    const events = (
      await this.db.execute(
        sql`SELECT e.* FROM social_event_v03 e JOIN social_person_v03 p ON p.id=e.person_id AND p.agent_id=e.agent_id WHERE e.agent_id=${req.agentId} AND e.deleted_at IS NULL AND p.deleted_at IS NULL ORDER BY e.id`,
      )
    ).rows as Array<{
      id: string;
      person_id: string;
      title: string;
      content: string;
      keywords: string[];
    occurred_at?: string | number | null;
    }>;
    const recalled: RecallPromptEntry[] = [];
    for (const p of people) {
      const hits = events.filter(
        (e) =>
          e.person_id === p.id &&
          e.keywords.some((k) => needle.includes(k.toLowerCase())),
      );
      const names = [
        p.data.name,
        ...(Array.isArray(p.data.aliases) ? p.data.aliases : []),
      ];
      if (
        !hits.length &&
        !names.some(
          (n) => typeof n === "string" && needle.includes(n.toLowerCase()),
        )
      )
        continue;
      recalled.push({
        id: p.id,
        personId: p.id,matchedKeyword: String(names.find(n=>typeof n==='string'&&needle.includes(n.toLowerCase()))??hits[0]?.keywords.find(k=>needle.includes(k.toLowerCase()))??''),
        content: ['人物：'+p.data.name,Array.isArray(p.data.aliases)&&p.data.aliases.length?'别名：'+p.data.aliases.join('、'):'',...Object.entries({first_impression:'第一印象',opinion:'对人物的看法',met_how:'认识方式',contact:'联系方式'}).flatMap(([key,label])=>p.data[key]?[label+'：'+p.data[key]]:[])].filter(Boolean).join('\n').slice(0,hits.length?1500:4000),
      });
      for (const e of hits)
        recalled.push({ id: e.id,personId:p.id,eventId:e.id,matchedKeyword:e.keywords.find(k=>needle.includes(k.toLowerCase())), content: "人物事件："+e.title + "\n" + (e.occurred_at!=null?"发生时间（Unix毫秒）："+e.occurred_at+"\n":"") + e.content });
    }
    for (const m of memories
      .filter((m) => m.read_policy === "RECALL")
      .sort((a, b) => a.id.localeCompare(b.id)))
      if (m.keywords.some((k) => needle.includes(k.toLowerCase())))
        recalled.push({ id: m.id,matchedKeyword:m.keywords.find(k=>needle.includes(k.toLowerCase())), content: m.content });
    for (const item of recalled) {
      if (count >= 5 || recallBudget <= 0) {
        snapshot.truncated = true;
        break;
      }
      const content = item.content.slice(0, recallBudget);
      recallBudget -= content.length;
      count++;
      candidates.push({ ...item, content, policy: "RECALL" });
    }
    const alwaysPromptItems: RecallPromptEntry[]=[];const recallPromptItems: RecallPromptEntry[]=[];
    let budget = 12000;
    for (const item of candidates) {
      const content = item.content.slice(0, Math.min(4000, budget));
      if (!content) {
        snapshot.truncated = true;
        continue;
      }
      const truncated = content.length < item.content.length;
      budget -= content.length;
      snapshot.truncated ||= truncated;
      (item.policy==='RECALL'?recallPromptItems:alwaysPromptItems).push({...item,content});
      snapshot.items.push({
        id: item.id,
        content,
        contentHash: hash(content),
        truncated,
      });
    }
    snapshot.promptSections={always:buildAlwaysMemoryPrompt(alwaysPromptItems),recall:buildRecallMemoryPrompt(recallPromptItems)};
    snapshot.status = snapshot.items.length ? "completed" : "empty";
    return snapshot;
  }
}

export const MEMORY_TOOL_NAMES = [
  "memory_search",
  "memory_get",
  "memory_create",
  "memory_update",
  "memory_append",
  "memory_delete",
  "memory_clear",
  "memory_change_opinion",
  "social_person_search",
  "social_person_get",
  "social_person_create",
  "social_person_update",
  "social_person_delete",
  "social_event_create",
  "social_event_update",
  "social_event_delete",
  "social_event_search",
];
const properties = {
  id: { type: "string" },
  person_id: { type: "string" },
  query: { type: "string" },
  title: { type: "string" },
  content: { type: "string" },
  new_content: { type: "string" },
  reason: { type: "string" },
  name: { type: "string" },
  aliases: { type: "array", items: { type: "string" } },
  owner: { type: "string", enum: ["ASSISTANT", "USER"] },
  first_impression: { type: "string" },
  opinion: { type: "string" },
  met_how: { type: "string" },
  contact: { type: "string" },
  occurred_at: { type: "integer" },
  section: { type: "string", enum: SECTIONS },
  read_policy: { type: "string", enum: ["ALWAYS", "RECALL", "MANUAL"] },
  keywords: { type: "array", items: { type: "string" } },
};
const memoryToolDescriptions: Record<string,string>={
  memory_search:"查询或浏览当前助手的记忆。自动召回未找到相关内容时可查询，再用 memory_get 读取指定条目。",
  memory_get:"读取一条完整记忆，包括追加记录和观点修订。",
  memory_create:"创建非固定记忆，分类决定其空间和类型；固定资料使用 memory_update。RECALL 需要关键词。不要存储密码、Token、凭证或高度敏感个人资料。",
  memory_update:"更新普通记忆；固定资料只更新内容，观点使用 memory_change_opinion。",
  memory_append:"追加补充记录，时间由服务器记录。",
  memory_delete:"删除非固定记忆；固定资料使用 memory_clear。",
  memory_clear:"清空固定资料内容，保留槽位。",
  memory_change_opinion:"修订观点，填写 new_content 和 reason；保留修订记录。",
  social_person_search:"按姓名或别名查询人物。",
  social_person_get:"读取人物详情和事件。",
  social_person_create:"创建人物，owner 区分助手认识的人和用户认识的人；未知可选资料可省略。",
  social_person_update:"更新人物资料，空值可清除可选资料。",
  social_person_delete:"删除人物及其关联事件。",
  social_event_create:"为 person_id 对应人物创建事件。",
  social_event_update:"修改人物事件。",
  social_event_delete:"删除人物事件。",
  social_event_search:"查询人物事件。",
};
export const MEMORY_DECLARATIONS: RuntimeToolDeclaration[] =
  MEMORY_TOOL_NAMES.map((name) => ({
    name,
    tool_kind: "builtin",
    read_only_hint: name.endsWith("_search") || name.endsWith("_get"),
    description: memoryToolDescriptions[name]!,
    parameters: { type: "object", properties, additionalProperties: false },
  }));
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
      const o = object(req.arguments ?? {});
      if (Object.keys(o).some((k) => !(k in properties))) fail("未知工具参数");
      const result =
        name === "memory_search"
          ? await service.list(id, optionalText(o.query, 200))
          : name === "memory_get"
            ? await service.get(id, text(o.id, 100))
            : name.startsWith("social_")
              ? await service.social(id, name.slice(7), o)
              : await service.mutate(id, name.slice(7), o);
      return { status: "completed", result };
    });
}
