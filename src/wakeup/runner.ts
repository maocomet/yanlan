import { recordEpochRecallDeliveries } from '../context/recall-epoch-ledger.js';
import { runtimeIdentity } from '../rotation/service.js';
import { RuntimeConfigRepository } from '../repository/index.js';
import { sql } from "drizzle-orm";
import { ulid } from "../types/ulid.js";
import { AppError } from "../errors/AppError.js";
import {
  GenerationRepository,
  ConversationRepository,
} from "../repository/index.js";
import type { GenerationCreateService } from "../chat/generation-create.js";
import type { GenerationLifecycleService } from "../chat/lifecycle.js";
import type { GenerationAbortService } from "../chat/abort.js";
import type { RuntimeSnapshot } from "../chat/types.js";
import { randomIdle } from "./schedule.js";
import { WakeupService, wakeRow, type WakeRun } from "./service.js";
// PostgreSQL's space class depends on the locale. Match the whitespace used by String.trim().
const MESSAGE_WHITESPACE = " \t\n\r\f\v\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

export class WakeupRunner {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private stopping = false;
  private work?: Promise<void>;
  private active?: string;
  constructor(
    readonly service: WakeupService,
    private deps: {
      create: GenerationCreateService;
      lifecycle: GenerationLifecycleService;
      abort: GenerationAbortService;
      sync?: { bump(): void };
      onSent?: (db: import("../db/db.js").DbClient, runId:string)=>Promise<void>;
      cancelNative?: (id: string) => Promise<void>;
    },
  ) {}
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, 5000);
    this.timer.unref();
    void this.tick().catch(() => undefined);
  }
  async close() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (this.active)
      try {
        await this.cancelExecution(this.active);
      } catch {
        /* Durable record and startup recovery remain authoritative. */
      }
    await this.work;
  }
  async cancelExecution(id: string) {
    await this.deps.abort.cancelWakeup(id);
    await this.deps.cancelNative?.(id);
  }
  async beforeNormal(cid: string) {
    const completed=await this.service.db.execute<{id:string}>(sql`SELECT r.id FROM wakeup_run_v1 r JOIN generation g ON g.id=r.generation_id WHERE r.conversation_id=${cid} AND r.status='running' AND g.status='completed'`);
    for(const r of completed.rows)await this.finish(r.id);
    const ids = await this.service.db.transaction(async (db) => {
      await new ConversationRepository(db).lockById(cid);
      await db.execute(
        sql`INSERT INTO wakeup_conversation_v1(conversation_id,pause_until) VALUES(${cid},now()+interval '10 seconds') ON CONFLICT(conversation_id) DO UPDATE SET pause_until=excluded.pause_until`,
      );
      await db.execute(
        sql`UPDATE wakeup_run_v1 SET status='cancelled',reason='foreground_priority',finished_at=now() WHERE conversation_id=${cid} AND status IN ('queued','waiting') AND config->>'mode'='idle' AND source='scheduled'`,
      );
      return (
        await db.execute<{ id:string;generation_id: string | null }>(
          sql`UPDATE wakeup_run_v1 SET cancel_requested=true,reason='foreground_priority' WHERE conversation_id=${cid} AND status='running' RETURNING id,generation_id`,
        )
      ).rows;
    });
    for (const r of ids){
      if (r.generation_id) await this.cancelExecution(r.generation_id);
      await this.finish(r.id);
    }
    // Native runtime must have released its actual run; terminal DB state alone is insufficient.
    const deadline = Date.now() + 6000;
    while (ids.some((r) => !!r.generation_id)) {
      const busy = (
        await this.service.db.execute(
          sql`SELECT r.id FROM wakeup_run_v1 r JOIN cc_generation_run n ON n.generation_id=r.generation_id WHERE r.generation_id IN (${sql.join(
            ids
              .filter((r) => r.generation_id)
              .map((r) => sql`${r.generation_id}`),
            sql`, `,
          )}) AND r.cancel_requested AND n.status IN ('planned','running') LIMIT 1`,
        )
      ).rows.length;
      if (!busy) break;
      if (Date.now() > deadline)
        throw new AppError("generation_in_progress", {
          message: "wakeup operation rejected",
          userMessage:
            "后台唤醒正在安全停止，请稍后再发送；已保存的消息不会丢失",
        });
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  async beforeExecute(gid: string) {
    const db = this.service.db,
      gen = await new GenerationRepository(db).findById(gid),
      w = (gen?.runtimeSnapshot as RuntimeSnapshot | undefined)?.wakeup;
    if (!w) return;
    const rejected = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT id FROM ai_actor WHERE id=${gen!.agentId} FOR UPDATE`,
      );
      await new ConversationRepository(tx).lockById(gen!.conversationId);
      const r = await this.service.run(gen!.agentId!, w.runId, tx);
      const reason =
        (await this.service.eligibility(r, tx)) ??
        (r.deadline < new Date() ? "max_delay_exceeded" : null) ??
        (w.runtimeIdentity && w.runtimeIdentity !== runtimeIdentity(await new RuntimeConfigRepository(tx).findByAgent(r.agent_id))
          ? "runtime_changed" : null);
      const epoch =
        (
          await tx.execute(
            sql`SELECT current_epoch_id FROM conversation WHERE id=${r.conversation_id}`,
          )
        ).rows[0]?.current_epoch_id ?? null;
      const a = await this.service.activity(r.conversation_id, tx);
      if (
        reason ||
        epoch !== r.epoch_id ||
        a.seq !== r.anchor_user_seq ||
        r.status !== "running" || r.generation_id !== gid ||
        r.outbound_started_at ||
        !r.lease_until ||
        new Date(r.lease_until as string | Date) <= new Date()
      ) {
        const why =
          reason ??
          (epoch !== r.epoch_id ? "epoch_changed" : "preflight_changed");
        await tx.execute(
          sql`UPDATE wakeup_run_v1 SET reason=${why} WHERE id=${r.id}`,
        );
        return why;
      }
      await tx.execute(
        sql`UPDATE wakeup_run_v1 SET outbound_started_at=now() WHERE id=${r.id}`,
      );
      await tx.execute(
        sql`INSERT INTO wakeup_conversation_v1(conversation_id,last_started_at) VALUES(${r.conversation_id},now()) ON CONFLICT(conversation_id) DO UPDATE SET last_started_at=excluded.last_started_at`,
      );
      return null;
    });
    if (rejected)
      throw new AppError("invalid_state", {
        message: "wakeup preflight rejected",
        userMessage: "唤醒状态已变化，本次不执行",
      });
  }
  async cancelChangedPlan(agent: string, planId: string) {
    const rows = (
      await this.service.db.execute<WakeRun>(
        sql`SELECT * FROM wakeup_run_v1 WHERE agent_id=${agent} AND plan_id=${planId} AND status='running' AND cancel_requested`,
      )
    ).rows;
    for (const r of rows)
      if (r.generation_id) await this.cancelExecution(r.generation_id);
  }
  async cancel(agent: string, id: string) {
    const r = await this.service.run(agent, id);
    await this.service.db.execute(
      sql`UPDATE wakeup_run_v1 SET cancel_requested=true,status=CASE WHEN status='running' THEN status ELSE 'cancelled' END,reason='user_cancelled',finished_at=CASE WHEN status='running' THEN finished_at ELSE now() END WHERE id=${id} AND status IN ('queued','waiting','running')`,
    );
    if (r.generation_id && r.status === "running")
      await this.cancelExecution(r.generation_id);
  }
  async recover(now = new Date()) {
    // A failed network stream is not proof that the native CLI stopped. Retain/reconcile its binding.
    const nativePending = await this.service.db.execute<{
      generation_id: string;
    }>(
      sql`SELECT r.generation_id FROM wakeup_run_v1 r JOIN cc_generation_run n ON n.generation_id=r.generation_id WHERE r.status IN ('failed','cancelled') AND n.status IN ('planned','running') ORDER BY r.created_at LIMIT 20`,
    );
    for (const r of nativePending.rows)
      try {
        await this.cancelExecution(r.generation_id);
      } catch {
        /* Keep the binding busy until the Worker positively acknowledges cancellation. */
      }
    const stale = (
      await this.service.db.execute<WakeRun>(
        sql`SELECT * FROM wakeup_run_v1 WHERE status='running' AND lease_until<${now} LIMIT 50`,
      )
    ).rows;
    for (const raw of stale) {
      const r = wakeRow(raw);
      const g = r.generation_id
        ? await new GenerationRepository(this.service.db).findById(
            r.generation_id,
          )
        : null;
      if (g)
        try {
          await this.cancelExecution(g.id);
        } catch {
          await this.service.db.execute(
            sql`UPDATE wakeup_run_v1 SET cancel_requested=true,reason='cancellation_unconfirmed',lease_until=${new Date(now.getTime() + 30000)} WHERE id=${r.id} AND status='running'`,
          );
          continue;
        }
      if (g?.status === "completed") await this.finish(r.id);
      else
        await this.service.db.execute(
          sql`UPDATE wakeup_run_v1 SET status='failed',reason='execution_uncertain_no_retry',finished_at=${now},lease_until=NULL WHERE id=${r.id} AND status='running' AND lease_until<${now}`,
        );
    }
  }
  async tick(now = new Date()) {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      await this.recover(now);
      await this.service.scan(now);
      this.work = this.runOne(now);
      await this.work;
    } finally {
      this.work = undefined;
      this.active = undefined;
      this.ticking = false;
    }
  }
  private async runOne(now: Date) {
    const r = await this.service.db.transaction(async (db) => {
      const seed = (
        await db.execute<WakeRun>(
          sql`SELECT * FROM wakeup_run_v1 WHERE status IN ('queued','waiting') AND available_at<=${now} ORDER BY scheduled_at,id LIMIT 1`,
        )
      ).rows[0];
      if (!seed) return;
      await db.execute(
        sql`SELECT id FROM ai_actor WHERE id=${seed.agent_id} FOR UPDATE`,
      );
      await new ConversationRepository(db).lockById(seed.conversation_id);
      const candidateRaw = (
        await db.execute<WakeRun>(
          sql`SELECT * FROM wakeup_run_v1 WHERE id=${seed.id} AND status IN ('queued','waiting') AND available_at<=${now} FOR UPDATE SKIP LOCKED`,
        )
      ).rows[0];
      if (!candidateRaw) return;
      const candidate = wakeRow(candidateRaw);
      const reason = await this.service.eligibility(candidate, db, now);
      if (reason || candidate.deadline < now) {
        const terminal =
          (!!reason &&
            [
              "cancel_requested",
              "plan_disabled",
              "plan_changed",
              "target_unavailable",
              "new_user_activity",
              "daily_limit",
              "agent_daily_limit",
              "runtime_unavailable",
            ].includes(reason)) ||
          candidate.deadline < now;
        await db.execute(
          sql`UPDATE wakeup_run_v1 SET status=${terminal ? "skipped" : "waiting"},reason=${reason ?? "max_delay_exceeded"},available_at=${new Date(now.getTime() + 15000)},finished_at=${terminal ? now : null} WHERE id=${candidate.id}`,
        );
        return;
      }
      if (
        (
          await db.execute(
            sql`SELECT id FROM wakeup_run_v1 WHERE conversation_id=${candidate.conversation_id} AND status='running'`,
          )
        ).rows.length
      )
        return;
      const activity = await this.service.activity(
        candidate.conversation_id,
        db,
      );
      const token = ulid();
      return (
        await db.execute<WakeRun>(
          sql`UPDATE wakeup_run_v1 SET status='running',reason=NULL,anchor_user_seq=${activity.seq},started_at=${now},lease_token=${token},lease_until=${new Date(now.getTime() + 90000)} WHERE id=${candidate.id} RETURNING *`,
        )
      ).rows[0];
    });
    if (!r) return;
    wakeRow(r);
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      const result = await this.deps.create.createWakeup(r.conversation_id, {
        runId: r.id,
        planId: r.plan_id,
        version: r.plan_version,
        name: r.config.name,
        prompt: r.config.prompt,
        source: r.source,
        scheduledAt: r.scheduled_at.toISOString(),
        actualAt: now.toISOString(),
        timezone: r.config.timezone,
      });
      this.active = result.generationId;
      heartbeat = setInterval(() => {
        void (async () => {
          const task = await this.service.run(r.agent_id, r.id);
          if (task.cancel_requested || task.lease_token !== r.lease_token) {
            await this.cancelExecution(result.generationId);
            return;
          }
          await this.service.db.execute(
            sql`UPDATE wakeup_run_v1 SET lease_until=now()+interval '90 seconds' WHERE id=${r.id} AND status='running' AND lease_token=${r.lease_token}`,
          );
        })().catch(() => undefined);
      }, 2000);
      heartbeat.unref();
      await this.deps.lifecycle.run(result.generationId);
      if (!(await this.deferUnstarted(r))) await this.finish(r.id);
    } catch (error) {
      const code =
        error instanceof AppError
          ? error.code
          : error instanceof Error &&
              error.name === "ContextBudgetExceededError"
            ? "context_budget_exceeded"
            : "execution_failed";
      if (await this.deferUnstarted(r, code)) return;
      await this.service.db.execute(
        sql`UPDATE wakeup_run_v1 SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END,reason=coalesce(reason,${code}),finished_at=now(),lease_until=NULL WHERE id=${r.id} AND status='running' AND lease_token=${r.lease_token}`,
      );
      await this.hide(r.id);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      this.deps.sync?.bump();
    }
  }
  /** Only retry preflight work proven not to have reached a model; paid/uncertain requests never requeue. */
  private async deferUnstarted(
    r: WakeRun,
    reason: string | null = null,
  ): Promise<boolean> {
    return (
      (
        await this.service.db.execute(
          sql`UPDATE wakeup_run_v1 SET status='waiting',reason=coalesce(reason,${reason}),available_at=now()+interval '15 seconds',generation_id=NULL,epoch_id=NULL,lease_until=NULL WHERE id=${r.id} AND status='running' AND lease_token=${r.lease_token} AND NOT cancel_requested AND outbound_started_at IS NULL AND deadline>now() AND coalesce(reason,${reason}) IN ('rotation_busy','chat_busy','foreground_priority','cooldown','epoch_changed','preflight_changed','generation_in_progress') AND (generation_id IS NULL OR EXISTS(SELECT 1 FROM generation g WHERE g.id=wakeup_run_v1.generation_id AND g.status IN ('failed','aborted'))) RETURNING id`,
        )
      ).rows.length > 0
    );
  }
  private async hide(id: string) {
    await this.service.db.execute(
      sql`UPDATE message SET hidden=true WHERE source_event->>'wakeup_run_id'=${id}`,
    );
  }
  async finish(id: string) {
    const published = await this.service.db.transaction(async (db) => {
      const seed = (
        await db.execute<{ plan_id: string; conversation_id: string }>(
          sql`SELECT plan_id,conversation_id FROM wakeup_run_v1 WHERE id=${id}`,
        )
      ).rows[0];
      if (!seed) return;
      // Foreground cancellation takes the conversation lock before the run lock.
      const conversationRepo = new ConversationRepository(db);
      const conversation = await conversationRepo.lockById(seed.conversation_id);
      await db.execute(
        sql`SELECT id FROM wakeup_plan_v1 WHERE id=${seed.plan_id} FOR UPDATE`,
      );
      const r = (
        await db.execute<WakeRun>(
          sql`SELECT * FROM wakeup_run_v1 WHERE id=${id} FOR UPDATE`,
        )
      ).rows[0];
      if (!r || r.status !== "running") return;
      wakeRow(r);
      const g = r.generation_id
        ? await new GenerationRepository(db).findById(r.generation_id)
        : null;
      const cancelled = r.cancel_requested || g?.status === "aborted";
      const available = conversation !== undefined && conversation.deletedAt === null;
      const snapshot = g?.runtimeSnapshot as RuntimeSnapshot | undefined;
      const livePlan = snapshot?.wakeup?.runtimeIdentity ? await this.service.plan(r.agent_id, r.plan_id, db) : undefined;
      const staleKiro = livePlan && (
        livePlan.version !== r.plan_version || livePlan.deleted_at || livePlan.conversation_id !== r.conversation_id ||
        (conversation?.currentEpochId ?? null) !== r.epoch_id ||
        snapshot?.wakeup?.runtimeIdentity !== runtimeIdentity(await new RuntimeConfigRepository(db).findByAgent(r.agent_id))
      );
      const completed = available && !cancelled && !staleKiro && g?.status === "completed";
      const sent = completed && (await db.execute(sql`
        UPDATE message m SET hidden=false
        FROM generation_message_link l
        WHERE l.generation_id=${r.generation_id} AND l.direction='output' AND l.message_id=m.id
          AND m.conversation_id=${r.conversation_id} AND m.source_event->>'wakeup_run_id'=${id}
          AND m.role='assistant' AND m.status='complete' AND m.deleted_at IS NULL
          AND btrim(m.content, ${MESSAGE_WHITESPACE}) <> ''
        RETURNING m.id
      `)).rows.length > 0;
      const decision = sent ? "send" : completed ? "silent" : null;
      const status = cancelled
        ? "cancelled"
        : sent ? "sent" : completed ? "silent" : "failed";
      const reason = completed
        ? null
        : cancelled
          ? (r.reason ?? "cancel_requested")
          : staleKiro ? "preflight_changed" : available ? (g?.errorCode ?? r.reason ?? "generation_not_completed") : "target_unavailable";
      const finishedAt = new Date();
      await db.execute(
        sql`UPDATE wakeup_run_v1 SET status=${status},decision=${decision},reason=${reason},finished_at=${finishedAt},lease_until=NULL WHERE id=${id}`,
      );
      if (sent) {
        await conversationRepo.touch(r.conversation_id, finishedAt);
        if (snapshot?.runtime_type === 'kiro-cli' && r.generation_id) await recordEpochRecallDeliveries(db, r.generation_id);
        await this.deps.onSent?.(db, id);
      } else
        await db.execute(
          sql`UPDATE message SET hidden=true WHERE source_event->>'wakeup_run_id'=${id}`,
        );
      // Only actual scheduled wakeups re-anchor idle loops; test never changes its countdown.
      if (
        r.source === "scheduled" &&
        r.config.mode === "idle" &&
        r.outbound_started_at
      ) {
        const a = await this.service.activity(r.conversation_id, db);
        const p = await this.service.plan(r.agent_id, r.plan_id, db);
        if (
          p.enabled &&
          !p.deleted_at &&
          p.conversation_id === r.conversation_id &&
          p.config.mode === "idle" &&
          a.seq === r.anchor_user_seq &&
          (p.version === r.plan_version || (!p.next_at && p.idle_stopped))
        ) {
          const keep = sent && p.config.idle.continuous;
          await db.execute(
            sql`UPDATE wakeup_plan_v1 SET idle_anchor=${finishedAt},next_at=${keep ? randomIdle(p.config, finishedAt) : null},idle_stopped=${!keep} WHERE id=${p.id}`,
          );
        }
      }
      return sent;
    });
    if (published) this.deps.sync?.bump();
  }
}
