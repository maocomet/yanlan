import { hasPendingUserSend } from '../chat/pending-send.js';
import { sql } from "drizzle-orm";
import type { Database, DbClient } from "../db/db.js";
import { AppError } from "../errors/AppError.js";
import { ulid } from "../types/ulid.js";
import { ManagedMemoryService } from "../managed-memory/service.js";
import {
  DEFAULT_CONFIG,
  DEFAULT_PROMPTS,
  currentWakeupPrompt,
  dayBounds,
  inQuiet,
  nextFixed,
  randomIdle,
  validateConfig,
  type WakeupConfig,
} from "./schedule.js";
export interface WakePlan extends Record<string, unknown> {
  id: string;
  owner_id: string;
  agent_id: string;
  conversation_id: string;
  version: number;
  config: WakeupConfig;
  enabled: boolean;
  deleted_at: Date | null;
  next_at: Date | null;
  idle_anchor: Date | null;
  idle_user_seq: number;
  idle_stopped: boolean;
  created_at: Date;
}
export interface WakeRun extends Record<string, unknown> {
  id: string;
  plan_id: string;
  plan_version: number;
  owner_id: string;
  agent_id: string;
  conversation_id: string;
  source: "scheduled" | "test";
  config: WakeupConfig;
  status: string;
  decision: "send" | "silent" | null;
  reason: string | null;
  anchor_user_seq: number;
  scheduled_at: Date;
  available_at: Date;
  deadline: Date;
  generation_id: string | null;
  epoch_id: string | null;
  outbound_started_at: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
  lease_token: string | null;
  cancel_requested: boolean;
}
export function wakeRow<T extends Record<string, unknown>>(row: T): T {
  for (const key of [
    "next_at",
    "idle_anchor",
    "deleted_at",
    "scheduled_at",
    "available_at",
    "deadline",
    "lease_until",
    "outbound_started_at",
    "started_at",
    "finished_at",
    "created_at",
    "updated_at",
  ])
    if (typeof row[key] === "string")
      (row as Record<string, unknown>)[key] = new Date(row[key] as string);
  return row;
}
export const ACTIVE_WAKE = ["queued", "waiting", "running"];
export class WakeupService {
  constructor(readonly db: Database, readonly kiroCompanionEnabled = false) {}
  async authorize(agent: string, user: string) {
    const m = new ManagedMemoryService(this.db);
    await m.authorizeUser(user);
    await m.settings(agent);
    if (
      (
        await this.db.execute(
          sql`SELECT entity_id FROM sync_tombstone WHERE entity_type='agent' AND entity_id=${agent}`,
        )
      ).rows.length
    )
      throw new AppError("not_found", {
        message: "wakeup resource unavailable",
      });
  }
  async plan(agent: string, id: string, db: DbClient = this.db) {
    const p = (
      await db.execute<WakePlan>(
        sql`SELECT * FROM wakeup_plan_v1 WHERE id=${id} AND agent_id=${agent}`,
      )
    ).rows[0];
    if (!p)
      throw new AppError("not_found", {
        message: "wakeup resource unavailable",
      });
    return wakeRow(p);
  }
  async run(agent: string, id: string, db: DbClient = this.db) {
    const r = (
      await db.execute<WakeRun>(
        sql`SELECT * FROM wakeup_run_v1 WHERE id=${id} AND agent_id=${agent}`,
      )
    ).rows[0];
    if (!r)
      throw new AppError("not_found", {
        message: "wakeup resource unavailable",
      });
    return wakeRow(r);
  }
  async target(agent: string, cid: string, db: DbClient = this.db) {
    const c = (
      await db.execute(
        sql`SELECT c.id,c.current_epoch_id FROM conversation c JOIN ai_actor a ON a.id=c.agent_id WHERE c.id=${cid} AND c.agent_id=${agent} AND c.deleted_at IS NULL AND c.internal_task_id IS NULL AND a.status='active'`,
      )
    ).rows[0];
    if (!c)
      throw new AppError("invalid_state", {
        message: "wakeup operation rejected",
        userMessage: "绑定聊天或伙伴已不可用",
      });
    return c;
  }
  async activity(cid: string, db: DbClient = this.db) {
    const r = (
      await db.execute<{ seq: number; anchor: Date | null }>(
        sql`SELECT coalesce(max(m.conversation_seq),0)::int AS seq,greatest(max(m.created_at),(SELECT max(coalesce(g.finished_at,g.created_at)) FROM generation g WHERE g.conversation_id=${cid} AND NOT(g.runtime_snapshot ? 'wakeup') AND g.status IN ('completed','failed','aborted'))) AS anchor FROM message m WHERE m.conversation_id=${cid} AND m.author_kind='user' AND m.deleted_at IS NULL`,
      )
    ).rows[0]!;
    if (r.anchor) r.anchor = new Date(r.anchor);
    return r;
  }
  async settings(agent: string, user: string) {
    const plans = (
      await this.db.execute<WakePlan>(
        sql`SELECT p.*,(SELECT jsonb_build_object('status',r.status,'reason',r.reason,'scheduled_at',r.scheduled_at) FROM wakeup_run_v1 r WHERE r.plan_id=p.id ORDER BY r.created_at DESC,r.id DESC LIMIT 1) AS latest_run FROM wakeup_plan_v1 p WHERE agent_id=${agent} AND deleted_at IS NULL ORDER BY created_at,id LIMIT 100`,
      )
    ).rows;
    const conversations = (
      await this.db.execute(
        sql`SELECT c.id,coalesce(p.data->'conversations'->c.id->>'title',c.title,'新的一页') AS title FROM conversation c LEFT JOIN user_preferences p ON p.user_id=${user} WHERE c.agent_id=${agent} AND c.deleted_at IS NULL AND c.internal_task_id IS NULL ORDER BY c.updated_at DESC LIMIT 200`,
      )
    ).rows;
    return {
      plans: plans.map((plan) => ({
        ...plan,
        config: { ...plan.config, prompt: currentWakeupPrompt(plan.config.prompt) },
      })),
      conversations,
      defaults: DEFAULT_CONFIG,
      prompts: DEFAULT_PROMPTS,
      limits: {
        agent_daily: null,
        conversation_cooldown_minutes: 5,
        agent_cooldown_minutes: 2,
      },
    };
  }
  async save(
    agent: string,
    user: string,
    raw: unknown,
    id?: string,
    now = new Date(),
  ) {
    const body = raw as { config?: unknown; expected_version?: number };
    const c = validateConfig(body?.config);
    return this.db.transaction(async (db) => {
      const oldRaw = id
        ? (
            await db.execute<WakePlan>(
              sql`SELECT * FROM wakeup_plan_v1 WHERE id=${id} AND agent_id=${agent} AND owner_id=${user} AND deleted_at IS NULL FOR UPDATE`,
            )
          ).rows[0]
        : undefined;
      const old = oldRaw ? wakeRow(oldRaw) : undefined;
      if (id && !old)
        throw new AppError("not_found", {
          message: "wakeup resource unavailable",
        });
      if (old && body.expected_version !== old.version)
        throw new AppError("version_conflict", {
          message: "wakeup configuration changed",
        });
      if (
        !id &&
        Number(
          (
            await db.execute(
              sql`SELECT count(*)::int AS n FROM wakeup_plan_v1 WHERE agent_id=${agent} AND deleted_at IS NULL`,
            )
          ).rows[0]?.n,
        ) >= 30
      )
        throw new AppError("invalid_state", {
          message: "wakeup operation rejected",
          userMessage: "每位伙伴最多30个唤醒计划",
        });
      await this.target(agent, c.conversation_id, db);
      const runtime = (
        await db.execute<{ id: string; runtime_type: string }>(
          sql`SELECT id, runtime_type FROM runtime_config WHERE agent_id=${agent}`,
        )
      ).rows[0];
      if (c.enabled && !runtime)
        throw new AppError("invalid_state", {
          message: "wakeup operation rejected",
          userMessage: "唤醒需要先配置模型",
        });
      if (c.enabled && runtime?.runtime_type === 'kiro-cli' && !this.kiroCompanionEnabled)
        throw new AppError("validation_error", {
          message: "Kiro CLI companion functions are disabled",
          userMessage: "Kiro CLI 当前版本暂不支持后台主动唤醒",
        });
      const pid = old?.id ?? ulid(),
        version = (old?.version ?? 0) + 1;
      const reset =
        !old ||
        old.conversation_id !== c.conversation_id ||
        old.config.mode !== c.mode ||
        JSON.stringify(old.config.idle) !== JSON.stringify(c.idle) ||
        JSON.stringify(old.config.fixed) !== JSON.stringify(c.fixed) ||
        old.config.timezone !== c.timezone ||
        old.enabled !== c.enabled;
      const a = await this.activity(c.conversation_id, db),
        anchor = a.anchor ?? now;
      const next = c.enabled
        ? reset
          ? c.mode === "fixed"
            ? nextFixed(c, now)
            : randomIdle(c, anchor)
          : old!.next_at
        : null;
      if (
        c.enabled &&
        reset &&
        c.mode === "fixed" &&
        c.fixed.repeat === "once" &&
        !next
      )
        throw new AppError("validation_error", {
          message: "one-shot time has passed",
          userMessage: "单次唤醒时间已过去，请选择未来时间",
        });
      await db.execute(
        sql`INSERT INTO wakeup_plan_v1(id,owner_id,agent_id,conversation_id,version,config,enabled,next_at,idle_anchor,idle_user_seq) VALUES(${pid},${user},${agent},${c.conversation_id},${version},${JSON.stringify(c)}::jsonb,${c.enabled},${next},${anchor},${a.seq}) ON CONFLICT(id) DO UPDATE SET conversation_id=excluded.conversation_id,version=excluded.version,config=excluded.config,enabled=excluded.enabled,next_at=excluded.next_at,idle_anchor=CASE WHEN ${reset} THEN excluded.idle_anchor ELSE wakeup_plan_v1.idle_anchor END,idle_user_seq=CASE WHEN ${reset} THEN excluded.idle_user_seq ELSE wakeup_plan_v1.idle_user_seq END,idle_stopped=CASE WHEN ${reset} THEN false ELSE wakeup_plan_v1.idle_stopped END,updated_at=now()`,
      );
      await db.execute(
        sql`INSERT INTO wakeup_revision_v1(plan_id,version,config) VALUES(${pid},${version},${JSON.stringify(c)}::jsonb)`,
      );
      if (old)
        await db.execute(
          sql`UPDATE wakeup_run_v1 SET status=CASE WHEN status='running' THEN status ELSE 'cancelled' END,cancel_requested=CASE WHEN status='running' THEN cancel_requested OR ${!c.enabled || old.conversation_id !== c.conversation_id || runtime?.runtime_type === 'kiro-cli'} ELSE true END,reason='plan_changed',finished_at=CASE WHEN status='running' THEN finished_at ELSE now() END WHERE plan_id=${pid} AND status IN ('queued','waiting','running')`,
        );
      return this.plan(agent, pid, db);
    });
  }
  async remove(agent: string, id: string) {
    await this.db.transaction(async (db) => {
      await this.plan(agent, id, db);
      await db.execute(
        sql`UPDATE wakeup_plan_v1 SET enabled=false,deleted_at=now(),next_at=NULL,updated_at=now() WHERE id=${id}`,
      );
      await db.execute(
        sql`UPDATE wakeup_run_v1 SET cancel_requested=true,status=CASE WHEN status='running' THEN status ELSE 'cancelled' END,reason='plan_deleted',finished_at=CASE WHEN status='running' THEN finished_at ELSE now() END WHERE plan_id=${id} AND status IN ('queued','waiting','running')`,
      );
    });
  }
  async enqueue(
    p: WakePlan,
    source: "scheduled" | "test",
    at: Date,
    db: DbClient = this.db,
  ) {
    const a = await this.activity(p.conversation_id, db);
    at = new Date(at);
    const id = ulid();
    const inserted = (
      await db.execute<WakeRun>(
        sql`INSERT INTO wakeup_run_v1(id,plan_id,plan_version,owner_id,agent_id,conversation_id,source,scheduled_at,available_at,deadline,config,anchor_user_seq) VALUES(${id},${p.id},${p.version},${p.owner_id},${p.agent_id},${p.conversation_id},${source},${at},${at},${new Date(at.getTime() + p.config.max_delay_minutes * 60000)},${JSON.stringify(p.config)}::jsonb,${a.seq}) ON CONFLICT(plan_id,plan_version,scheduled_at,source) DO NOTHING RETURNING *`,
      )
    ).rows[0];
    return inserted ? wakeRow(inserted) : undefined;
  }
  async test(agent: string, id: string, key: string, now = new Date()) {
    if (!/^[0-9A-Za-z_-]{16,100}$/.test(key))
      throw new AppError("validation_error", {
        message: "wakeup operation rejected",
        userMessage: "测试请求需要唯一幂等标识",
      });
    return this.db.transaction(async (db) => {
      await db.execute(
        sql`SELECT id FROM wakeup_plan_v1 WHERE id=${id} FOR UPDATE`,
      );
      const p = await this.plan(agent, id, db);
      if (p.deleted_at)
        throw new AppError("not_found", {
          message: "wakeup resource unavailable",
        });
      await this.target(agent, p.conversation_id, db);
      const existing = (
        await db.execute<WakeRun>(
          sql`SELECT * FROM wakeup_run_v1 WHERE plan_id=${id} AND test_key=${key}`,
        )
      ).rows[0];
      if (existing) return existing;
      const r = await this.enqueue(p, "test", now, db);
      if (r)
        await db.execute(
          sql`UPDATE wakeup_run_v1 SET test_key=${key} WHERE id=${r.id}`,
        );
      return r;
    });
  }
  async scan(now = new Date()) {
    const plans = (
      await this.db.execute<WakePlan>(
        sql`SELECT * FROM wakeup_plan_v1 WHERE enabled AND deleted_at IS NULL ORDER BY id`,
      )
    ).rows;
    for (const p of plans)
      await this.db.transaction(async (db) => {
        const lockedRaw = (
          await db.execute<WakePlan>(
            sql`SELECT * FROM wakeup_plan_v1 WHERE id=${p.id} AND enabled AND deleted_at IS NULL FOR UPDATE SKIP LOCKED`,
          )
        ).rows[0];
        if (!lockedRaw) return;
        const locked = wakeRow(lockedRaw);
        const c = locked.config;
        try {
          await this.target(locked.agent_id, locked.conversation_id, db);
        } catch {
          await db.execute(
            sql`UPDATE wakeup_plan_v1 SET enabled=false,next_at=NULL WHERE id=${p.id}`,
          );
          await db.execute(
            sql`UPDATE wakeup_run_v1 SET status='skipped',reason='target_unavailable',finished_at=${now} WHERE plan_id=${p.id} AND status IN ('queued','waiting')`,
          );
          return;
        }
        if (c.mode === "idle") {
          const a = await this.activity(locked.conversation_id, db);
          const busy =
            (
              await db.execute(
                sql`SELECT id FROM generation WHERE conversation_id=${p.conversation_id} AND NOT(runtime_snapshot ? 'wakeup') AND status IN ('pending','running','streaming') LIMIT 1`,
              )
            ).rows.length > 0;
          if (
            a.seq !== locked.idle_user_seq ||
            busy ||
            (a.anchor && (!locked.idle_anchor || a.anchor > locked.idle_anchor))
          ) {
            await db.execute(
              sql`UPDATE wakeup_run_v1 SET status='cancelled',reason='new_user_activity',finished_at=${now} WHERE plan_id=${p.id} AND source='scheduled' AND status IN ('queued','waiting')`,
            );
            await db.execute(
              sql`UPDATE wakeup_plan_v1 SET next_at=${busy ? null : randomIdle(c, a.anchor ?? now)},idle_anchor=${a.anchor ?? now},idle_user_seq=${a.seq},idle_stopped=false WHERE id=${p.id}`,
            );
            return;
          }
          if (!locked.next_at && !locked.idle_stopped) {
            await db.execute(
              sql`UPDATE wakeup_plan_v1 SET next_at=${randomIdle(c, a.anchor ?? now)},idle_anchor=${a.anchor ?? now} WHERE id=${p.id}`,
            );
            return;
          }
        }
        if (!locked.next_at || locked.next_at > now) return;
        await this.enqueue(locked, "scheduled", locked.next_at, db);
        await db.execute(
          sql`UPDATE wakeup_plan_v1 SET next_at=${c.mode === "fixed" ? nextFixed(c, now) : null},idle_stopped=${c.mode === "idle"} WHERE id=${p.id}`,
        );
      });
  }
  async eligibility(
    r: WakeRun,
    db: DbClient,
    now = new Date(),
  ): Promise<string | null> {
    if (r.cancel_requested) return "cancel_requested";
    const p = await this.plan(r.agent_id, r.plan_id, db);
    if (p.deleted_at || (r.source === "scheduled" && !p.enabled))
      return "plan_disabled";
    if (p.version !== r.plan_version && !r.outbound_started_at)
      return "plan_changed";
    try {
      await this.target(r.agent_id, r.conversation_id, db);
    } catch {
      return "target_unavailable";
    }
    const a = await this.activity(r.conversation_id, db);
    if (
      r.source === "scheduled" &&
      r.config.mode === "idle" &&
      a.seq !== r.anchor_user_seq
    )
      return "new_user_activity";
    if (
      (
        await db.execute(
          sql`SELECT id FROM wakeup_run_v1 WHERE agent_id=${r.agent_id} AND id<>${r.id} AND status='running' LIMIT 1`,
        )
      ).rows.length
    )
      return "agent_busy";
    const runtime = (
      await db.execute(
        sql`SELECT id,runtime_type FROM runtime_config WHERE agent_id=${r.agent_id}`,
      )
    ).rows[0];
    if (!runtime || (runtime.runtime_type === 'kiro-cli' && !this.kiroCompanionEnabled)) return "runtime_unavailable";
    if (runtime.runtime_type === 'kiro-cli' &&
      (await db.execute(sql`SELECT id FROM call_session_v1 WHERE agent_id=${r.agent_id} AND status='active' LIMIT 1`)).rows.length
    ) return "chat_busy";
    if (await hasPendingUserSend(db,r.conversation_id)) return "chat_busy";
    if (inQuiet(r.config, now)) return "quiet_hours";
    const [start, end] = dayBounds(r.config, now);
    const count = (
      await db.execute(
        sql`SELECT count(*)::int AS n FROM wakeup_run_v1 WHERE plan_id=${r.plan_id} AND id<>${r.id} AND outbound_started_at>=${start} AND outbound_started_at<${end}`,
      )
    ).rows[0];
    if (Number(count?.n) >= r.config.daily_limit) return "daily_limit";
    if (
      (
        await db.execute(
          sql`SELECT id FROM rotation_task_v1 WHERE conversation_id=${r.conversation_id} AND status IN ('queued','waiting','retry_wait','running') LIMIT 1`,
        )
      ).rows.length
    )
      return "rotation_busy";
    if (
      (
        await db.execute(
          sql`SELECT id FROM generation WHERE conversation_id=${r.conversation_id} AND id IS DISTINCT FROM ${r.generation_id} AND status IN ('pending','running','streaming') LIMIT 1`,
        )
      ).rows.length
    )
      return "chat_busy";
    if (
      (
        await db.execute(
          sql`SELECT conversation_id FROM wakeup_conversation_v1 WHERE conversation_id=${r.conversation_id} AND pause_until>${now}`,
        )
      ).rows.length
    )
      return "foreground_priority";
    if (
      (
        await db.execute(
          sql`SELECT id FROM wakeup_run_v1 WHERE id<>${r.id} AND outbound_started_at IS NOT NULL AND ((conversation_id=${r.conversation_id} AND outbound_started_at>${new Date(now.getTime() - 300000)}) OR(agent_id=${r.agent_id} AND outbound_started_at>${new Date(now.getTime() - 120000)})) LIMIT 1`,
        )
      ).rows.length
    )
      return "cooldown";
    return null;
  }
  async histories(agent: string, plan: string | undefined, before?: string) {
    const runs = (
      await this.db.execute<WakeRun>(
        sql`SELECT * FROM wakeup_run_v1 WHERE agent_id=${agent} AND ${plan ? sql`plan_id=${plan}` : sql`true`} AND ${before ? sql`id<${before}` : sql`true`} ORDER BY id DESC LIMIT 31`,
      )
    ).rows;
    return {
      runs: runs.slice(0, 30).map((r) => this.publicRun(r)),
      next_cursor: runs.length > 30 ? runs[29]!.id : null,
    };
  }
  publicRun(raw: WakeRun) {
    const r = wakeRow(raw);
    const { config, lease_token: lease, owner_id: owner, ...rest } = r;
    void lease;
    void owner;
    return {
      ...rest,
      name: config.name,
      mode: config.mode,
      timezone: config.timezone,
    };
  }
  async details(agent: string, id: string) {
    const r = await this.run(agent, id),
      gen = r.generation_id
        ? (
            await this.db.execute(
              sql`SELECT runtime_snapshot->>'model' AS model,status FROM generation WHERE id=${r.generation_id}`,
            )
          ).rows[0]
        : null;
    const usage = r.generation_id
      ? (
          await this.db.execute(
            sql`SELECT input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,accuracy FROM generation_usage WHERE generation_id=${r.generation_id}`,
          )
        ).rows[0]
      : null;
    const tools = r.generation_id
      ? (
          await this.db.execute(
            sql`SELECT tool_name,status,error_code FROM tool_call WHERE generation_id=${r.generation_id} ORDER BY call_seq`,
          )
        ).rows
      : [];
    const messages = r.generation_id
      ? (
          await this.db.execute(
            sql`SELECT m.id FROM message m JOIN generation_message_link l ON l.message_id=m.id WHERE l.generation_id=${r.generation_id} AND l.direction='output' AND NOT m.hidden AND m.deleted_at IS NULL ORDER BY m.conversation_seq`,
          )
        ).rows
      : [];
    const who = (
      await this.db.execute(
        sql`SELECT name FROM ai_actor WHERE id=${r.agent_id}`,
      )
    ).rows[0];
    return {
      run: this.publicRun(r),
      agent_name: who?.name ?? null,
      model: gen?.model ?? null,
      usage: usage
        ? {
            ...usage,
            cache_read_tokens:
              usage.accuracy === "official" ? usage.cache_read_tokens : null,
            cache_creation_tokens:
              usage.accuracy === "official"
                ? usage.cache_creation_tokens
                : null,
          }
        : null,
      tools,
      messages,
    };
  }
}
