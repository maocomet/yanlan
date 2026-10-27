import { and, asc, eq, gt, or, sql } from 'drizzle-orm';
import { aiActor } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';
import type { Page, PageOptions } from './types.js';

/** ai_actor 行（第二关 §5.1）。 */
export type ActorRow = typeof aiActor.$inferSelect;
export type ActorNew = typeof aiActor.$inferInsert;

/** Agent tombstones are permanent: memories/audit remain protected, business access ends. */
export const visibleActor = sql`NOT EXISTS (SELECT 1 FROM sync_tombstone st
  WHERE st.entity_type='agent' AND st.entity_id=${aiActor.id})`;

function now(): Date {
  return new Date();
}

function normalizeLimit(limit?: number): number {
  if (limit === undefined) return 50;
  if (limit <= 0) return 1;
  return Math.min(limit, 200); // 上限 200（第三关 §2.4）
}

/**
 * ActorRepository：ai_actor（AI 演员/Agent 实体）聚合的 CRUD 与查询。
 * 不实现业务规则（kind 仅 'ai'、状态机等由上层把关）。
 */
export class ActorRepository extends BaseRepository {
  async create(input: ActorNew): Promise<ActorRow> {
    const ts = now();
    const [row] = await this.db
      .insert(aiActor)
      .values({
        id: input.id ?? ulid(),
        slug: input.slug,
        name: input.name,
        kind: input.kind ?? 'ai',
        status: input.status ?? 'active',
        fuxiaActorId: input.fuxiaActorId,
        createdAt: input.createdAt ?? ts,
        updatedAt: input.updatedAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<ActorRow | undefined> {
    const [row] = await this.db.select().from(aiActor).where(and(eq(aiActor.id, id), visibleActor)).limit(1);
    return row;
  }

  async findBySlug(slug: string): Promise<ActorRow | undefined> {
    const [row] = await this.db.select().from(aiActor).where(and(eq(aiActor.slug, slug), visibleActor)).limit(1);
    return row;
  }

  async findByFuxiaActorId(fuxiaActorId: string): Promise<ActorRow | undefined> {
    const [row] = await this.db
      .select()
      .from(aiActor)
      .where(and(eq(aiActor.fuxiaActorId, fuxiaActorId), visibleActor))
      .limit(1);
    return row;
  }

  /** 按 id 游标分页（ULID 单调，可按 id 排序作稳定游标）。 */
  async list(opts: PageOptions = {}): Promise<Page<ActorRow>> {
    const limit = normalizeLimit(opts.limit);
    const cursor = opts.cursor;
    const rows = await this.db
      .select()
      .from(aiActor)
      .where(and(visibleActor, cursor !== undefined && cursor !== '' ? gt(aiActor.id, cursor) : undefined))
      .orderBy(asc(aiActor.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    return { items, next_cursor: hasMore ? (items.at(-1)?.id ?? null) : null };
  }

  async update(
    id: string,
    patch: Partial<Pick<ActorNew, 'slug' | 'name' | 'status' | 'fuxiaActorId'>>,
  ): Promise<ActorRow | undefined> {
    const [row] = await this.db
      .update(aiActor)
      .set({ ...patch, updatedAt: now() })
      .where(and(eq(aiActor.id, id), visibleActor))
      .returning();
    return row;
  }

  /** 硬删除（测试/运维用；业务删除语义由上层决定）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(aiActor).where(and(eq(aiActor.id, id), visibleActor)).returning({ id: aiActor.id });
    return row !== undefined;
  }

  async existsBySlugOrFuxiaId(slug: string, fuxiaActorId?: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: aiActor.id })
      .from(aiActor)
      .where(
        fuxiaActorId !== undefined
          ? or(eq(aiActor.slug, slug), eq(aiActor.fuxiaActorId, fuxiaActorId))
          : eq(aiActor.slug, slug),
      )
      .limit(1);
    return row !== undefined;
  }
}
