import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Database } from '../db/db.js';
import type { DeviceSessionRow } from '../repository/index.js';
import { ManagedMemoryService } from '../managed-memory/service.js';
import { AppError } from '../errors/AppError.js';
import { ulid } from '../types/ulid.js';

export type ScreenUsagePeriod = 'today' | 'yesterday' | 'last_7_days' | 'last_30_days';
export type ScreenUsageCompleteness = 'complete' | 'partial' | 'unavailable';

export interface ScreenUsageAppStat {
  package_name: string;
  display_name: string;
  foreground_ms: number;
}

export interface ScreenUsageDayInput {
  day_date: string;
  timezone: 'Asia/Shanghai';
  collected_at: string;
  coverage_start_at: string | null;
  coverage_end_at: string | null;
  completeness: ScreenUsageCompleteness;
  screen_interactive_ms: number | null;
  unlock_count: number | null;
  last_screen_activity_at: string | null;
  last_screen_activity_type: string | null;
  apps: ScreenUsageAppStat[];
  notes?: string[];
}

interface DeviceRow extends Record<string, unknown> {
  id: string;
  owner_id: string;
  device_session_id: string | null;
  installation_id: string;
  device_label: string;
  enabled: boolean;
  sync_secret_hash: string | null;
  revoked_at: Date | string | null;
  last_synced_at: Date | string | null;
  last_collected_at: Date | string | null;
}

interface DailyRow extends Record<string, unknown> {
  owner_id: string;
  device_id: string;
  day_date: string;
  timezone: string;
  collected_at: Date | string;
  coverage_start_at: Date | string | null;
  coverage_end_at: Date | string | null;
  completeness: ScreenUsageCompleteness;
  screen_interactive_ms: string | number | null;
  unlock_count: number | null;
  last_screen_activity_at: Date | string | null;
  last_screen_activity_type: string | null;
  apps: ScreenUsageAppStat[];
  notes: string[];
}

const SHANGHAI_DAY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const SHANGHAI_DT_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const ALLOWED_ACTIVITY_TYPES = new Set([
  'screen_interactive',
  'screen_non_interactive',
  'keyguard_hidden',
  'activity_resumed',
]);

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function bad(message: string, userMessage = '屏幕使用统计参数无效'): AppError {
  return new AppError('validation_error', { message, userMessage });
}

export function formatShanghaiDay(date: Date): string {
  const parts = SHANGHAI_DAY_FMT.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return `${map.year}-${map.month}-${map.day}`;
}

function formatShanghaiDateTime(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return null;
  const parts = SHANGHAI_DT_FMT.formatToParts(d);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}`;
}

export function addShanghaiDays(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const utc = new Date(Date.UTC(y!, m! - 1, d! + delta));
  const yy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function formatMs(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin === 0) return ms === 0 ? '0分钟' : '不足1分钟';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0 && m > 0) return `${h}小时${m}分钟`;
  if (h > 0) return `${h}小时`;
  return `${m}分钟`;
}

function parseIsoDate(v: unknown, nullable = false): Date | null {
  if (v === null || v === undefined) {
    if (nullable) return null;
    throw bad('Missing timestamp');
  }
  if (typeof v !== 'string') throw bad('Invalid timestamp');
  const d = new Date(v);
  if (!Number.isFinite(d.getTime())) throw bad('Invalid ISO timestamp');
  return d;
}

function validateDay(raw: unknown, minDay: string, maxDay: string, nowMs: number): ScreenUsageDayInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Invalid day entry');
  const obj = raw as Record<string, unknown>;
  const dayDate = obj.day_date;
  if (typeof dayDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayDate)) throw bad('Invalid day_date');
  if (dayDate > maxDay) throw bad('Future day_date is not allowed');
  if (dayDate < minDay) return null;
  if (obj.timezone !== 'Asia/Shanghai') throw bad('timezone must be Asia/Shanghai');
  const collectedAt = parseIsoDate(obj.collected_at, false)!;
  if (collectedAt.getTime() > nowMs + 5 * 60_000) throw bad('collected_at is in the future');
  const covStart = parseIsoDate(obj.coverage_start_at, true);
  const covEnd = parseIsoDate(obj.coverage_end_at, true);
  if (covStart && covEnd && covStart.getTime() > covEnd.getTime()) throw bad('coverage_start_at > coverage_end_at');
  const completeness = obj.completeness;
  if (completeness !== 'complete' && completeness !== 'partial' && completeness !== 'unavailable') {
    throw bad('Invalid completeness');
  }

  let screenMs: number | null = null;
  if (obj.screen_interactive_ms !== null && obj.screen_interactive_ms !== undefined) {
    if (
      typeof obj.screen_interactive_ms !== 'number' ||
      !Number.isSafeInteger(obj.screen_interactive_ms) ||
      obj.screen_interactive_ms < 0 ||
      obj.screen_interactive_ms > 86_400_000
    ) {
      throw bad('Invalid screen_interactive_ms');
    }
    screenMs = obj.screen_interactive_ms;
  }

  let unlockCount: number | null = null;
  if (obj.unlock_count !== null && obj.unlock_count !== undefined) {
    if (
      typeof obj.unlock_count !== 'number' ||
      !Number.isSafeInteger(obj.unlock_count) ||
      obj.unlock_count < 0 ||
      obj.unlock_count > 100_000
    ) {
      throw bad('Invalid unlock_count');
    }
    unlockCount = obj.unlock_count;
  }

  const lastActivityAt = parseIsoDate(obj.last_screen_activity_at, true);
  let lastActivityType: string | null = null;
  if (obj.last_screen_activity_type !== null && obj.last_screen_activity_type !== undefined) {
    if (
      typeof obj.last_screen_activity_type !== 'string' ||
      !ALLOWED_ACTIVITY_TYPES.has(obj.last_screen_activity_type)
    ) {
      throw bad('Invalid last_screen_activity_type');
    }
    lastActivityType = obj.last_screen_activity_type;
  }

  if (!Array.isArray(obj.apps) || obj.apps.length > 100) throw bad('Invalid apps array');
  const apps: ScreenUsageAppStat[] = [];
  for (const item of obj.apps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw bad('Invalid app item');
    const a = item as Record<string, unknown>;
    if (
      typeof a.package_name !== 'string' ||
      a.package_name.length < 1 ||
      a.package_name.length > 200 ||
      !/^[A-Za-z0-9_.:-]+$/.test(a.package_name)
    ) {
      throw bad('Invalid package_name');
    }
    const displayName =
      typeof a.display_name === 'string' && a.display_name.trim().length > 0
        ? a.display_name.trim().slice(0, 120)
        : a.package_name;
    if (
      typeof a.foreground_ms !== 'number' ||
      !Number.isSafeInteger(a.foreground_ms) ||
      a.foreground_ms < 0 ||
      a.foreground_ms > 86_400_000
    ) {
      throw bad('Invalid foreground_ms');
    }
    apps.push({
      package_name: a.package_name,
      display_name: displayName,
      foreground_ms: a.foreground_ms,
    });
  }

  const notes: string[] = [];
  if (obj.notes !== undefined) {
    if (!Array.isArray(obj.notes) || obj.notes.length > 10) throw bad('Invalid notes');
    for (const n of obj.notes) {
      if (typeof n !== 'string' || n.length > 200) throw bad('Invalid note item');
      notes.push(n);
    }
  }

  return {
    day_date: dayDate,
    timezone: 'Asia/Shanghai',
    collected_at: collectedAt.toISOString(),
    coverage_start_at: covStart ? covStart.toISOString() : null,
    coverage_end_at: covEnd ? covEnd.toISOString() : null,
    completeness,
    screen_interactive_ms: screenMs,
    unlock_count: unlockCount,
    last_screen_activity_at: lastActivityAt ? lastActivityAt.toISOString() : null,
    last_screen_activity_type: lastActivityType,
    apps,
    notes,
  };
}

function shouldAcceptIncomingDay(existing: DailyRow | undefined, incoming: ScreenUsageDayInput): boolean {
  if (!existing) return true;
  const existingCollectedMs = new Date(existing.collected_at).getTime();
  const incomingCollectedMs = new Date(incoming.collected_at).getTime();
  if (Number.isFinite(existingCollectedMs) && existingCollectedMs > incomingCollectedMs) {
    return false;
  }
  if (existing.completeness !== 'unavailable' && incoming.completeness === 'unavailable') {
    return false;
  }
  if (existing.completeness === 'complete' && incoming.completeness === 'partial') {
    return false;
  }
  if (existing.completeness === 'partial' && incoming.completeness === 'partial') {
    const exStart = existing.coverage_start_at ? new Date(existing.coverage_start_at).getTime() : null;
    const exEnd = existing.coverage_end_at ? new Date(existing.coverage_end_at).getTime() : null;
    const inStart = incoming.coverage_start_at ? new Date(incoming.coverage_start_at).getTime() : null;
    const inEnd = incoming.coverage_end_at ? new Date(incoming.coverage_end_at).getTime() : null;
    if (
      exStart !== null &&
      exEnd !== null &&
      inStart !== null &&
      inEnd !== null &&
      inStart >= exStart &&
      inEnd < exEnd
    ) {
      return false;
    }
  }
  return true;
}

export class ScreenUsageService {
  constructor(
    readonly db: Database,
    readonly readOnlyMode = false,
    readonly now: () => Date = () => new Date(),
  ) {}

  private assertWritable() {
    if (this.readOnlyMode) {
      throw new AppError('invalid_state', {
        message: 'Read-only mode active',
        userMessage: '当前为只读模式，暂不支持修改屏幕统计配置',
      });
    }
  }

  async registerDevice(session: DeviceSessionRow, raw: unknown) {
    this.assertWritable();
    await new ManagedMemoryService(this.db).authorizeUser(session.userId);
    const r = (raw ?? {}) as { installation_id?: unknown; device_label?: unknown };
    if (
      typeof r.installation_id !== 'string' ||
      !/^[a-zA-Z0-9_-]{16,100}$/.test(r.installation_id)
    ) {
      throw bad('Invalid installation_id');
    }
    const label =
      typeof r.device_label === 'string'
        ? r.device_label.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 80)
        : '';
    const secret = randomBytes(32).toString('base64url');
    const secretHash = sha256(secret);

    const deviceId = await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM user_account WHERE id = ${session.userId} FOR UPDATE`);
      const existing = (
        await tx.execute<DeviceRow>(sql`
          SELECT * FROM screen_usage_device_v1
          WHERE owner_id = ${session.userId} AND installation_id = ${r.installation_id}
          FOR UPDATE
        `)
      ).rows[0];
      const id = existing?.id ?? ulid();
      if (existing) {
        await tx.execute(sql`
          UPDATE screen_usage_device_v1
          SET device_session_id = ${session.id},
              device_label = ${label || existing.device_label},
              enabled = true,
              sync_secret_hash = ${secretHash},
              revoked_at = NULL,
              updated_at = now()
          WHERE id = ${id}
        `);
      } else {
        await tx.execute(sql`
          INSERT INTO screen_usage_device_v1(
            id, owner_id, device_session_id, installation_id, device_label, enabled, sync_secret_hash
          ) VALUES (
            ${id}, ${session.userId}, ${session.id}, ${r.installation_id}, ${label}, true, ${secretHash}
          )
        `);
      }
      return id;
    });

    return {
      device_id: deviceId,
      enabled: true,
      sync_secret: secret,
    };
  }

  async getDeviceStatus(session: DeviceSessionRow, installationId?: string) {
    await new ManagedMemoryService(this.db).authorizeUser(session.userId);
    if (installationId) {
      const row = (
        await this.db.execute<DeviceRow>(sql`
          SELECT id, device_label, enabled, revoked_at, last_synced_at, last_collected_at
          FROM screen_usage_device_v1
          WHERE owner_id = ${session.userId} AND installation_id = ${installationId}
          LIMIT 1
        `)
      ).rows[0];
      return {
        enabled: Boolean(row?.enabled && !row?.revoked_at),
        device_id: row?.id ?? null,
        device_label: row?.device_label ?? '',
        last_synced_at: row?.last_synced_at ?? null,
        last_collected_at: row?.last_collected_at ?? null,
        revoked_at: row?.revoked_at ?? null,
      };
    }
    const rows = (
      await this.db.execute<DeviceRow>(sql`
        SELECT id, device_label, enabled, revoked_at, last_synced_at, last_collected_at
        FROM screen_usage_device_v1
        WHERE owner_id = ${session.userId}
        ORDER BY last_synced_at DESC NULLS LAST, updated_at DESC
        LIMIT 32
      `)
    ).rows;
    return { devices: rows };
  }

  async disableDevice(session: DeviceSessionRow, identifier: string) {
    this.assertWritable();
    await new ManagedMemoryService(this.db).authorizeUser(session.userId);
    if (!identifier || identifier.length > 100) throw bad('Invalid device identifier');

    return this.db.transaction(async (tx) => {
      const row = (
        await tx.execute<DeviceRow>(sql`
          SELECT id, owner_id
          FROM screen_usage_device_v1
          WHERE owner_id = ${session.userId}
            AND (id = ${identifier} OR installation_id = ${identifier})
          FOR UPDATE
        `)
      ).rows[0];
      if (!row) {
        return { enabled: false, revoked: true, cleared: true };
      }
      await tx.execute(sql`
        UPDATE screen_usage_device_v1
        SET enabled = false,
            revoked_at = now(),
            sync_secret_hash = NULL,
            updated_at = now()
        WHERE id = ${row.id}
      `);
      await tx.execute(sql`
        DELETE FROM screen_usage_daily_v1
        WHERE owner_id = ${row.owner_id} AND device_id = ${row.id}
      `);
      return { enabled: false, revoked: true, cleared: true, device_id: row.id };
    });
  }

  async revokeBySecret(bearerSecret: string, deviceId: string) {
    this.assertWritable();
    if (!deviceId || deviceId.length > 100 || bearerSecret.length < 32 || bearerSecret.length > 128) {
      throw new AppError('session_invalid', { message: 'Screen usage revocation rejected' });
    }
    const secretHash = sha256(bearerSecret);
    return this.db.transaction(async (tx) => {
      const row = (
        await tx.execute<DeviceRow>(sql`
          SELECT id, owner_id
          FROM screen_usage_device_v1
          WHERE id = ${deviceId} AND sync_secret_hash = ${secretHash}
          FOR UPDATE
        `)
      ).rows[0];
      if (!row) {
        throw new AppError('session_invalid', { message: 'Screen usage revocation rejected' });
      }
      await tx.execute(sql`
        UPDATE screen_usage_device_v1
        SET enabled = false,
            revoked_at = now(),
            sync_secret_hash = NULL,
            updated_at = now()
        WHERE id = ${row.id}
      `);
      await tx.execute(sql`
        DELETE FROM screen_usage_daily_v1
        WHERE owner_id = ${row.owner_id} AND device_id = ${row.id}
      `);
      return { enabled: false, revoked: true, cleared: true };
    });
  }

  async syncBySecret(bearerSecret: string, raw: unknown) {
    this.assertWritable();
    if (bearerSecret.length < 32 || bearerSecret.length > 128) {
      throw new AppError('session_invalid', { message: 'Screen usage sync rejected' });
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Invalid sync payload');
    const serializedLen = JSON.stringify(raw).length;
    if (serializedLen > 262_144) throw bad('Sync payload exceeds 256 KiB');

    const obj = raw as Record<string, unknown>;
    const deviceId = obj.device_id;
    if (typeof deviceId !== 'string' || deviceId.length < 1 || deviceId.length > 100) {
      throw bad('Invalid device_id');
    }
    if (!Array.isArray(obj.days) || obj.days.length > 31) throw bad('Invalid days array');

    const nowDate = this.now();
    const todayShanghai = formatShanghaiDay(nowDate);
    const minDay = addShanghaiDays(todayShanghai, -29);
    const validatedDays: ScreenUsageDayInput[] = [];
    for (const d of obj.days) {
      const day = validateDay(d, minDay, todayShanghai, nowDate.getTime());
      if (day) validatedDays.push(day);
    }

    const label =
      typeof obj.device_label === 'string'
        ? obj.device_label.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 80)
        : undefined;
    const secretHash = sha256(bearerSecret);

    return this.db.transaction(async (tx) => {
      const dev = (
        await tx.execute<DeviceRow>(sql`
          SELECT d.*
          FROM screen_usage_device_v1 d
          JOIN device_session s ON s.id = d.device_session_id
          WHERE d.id = ${deviceId}
            AND d.sync_secret_hash = ${secretHash}
            AND d.enabled = true
            AND d.revoked_at IS NULL
            AND s.user_id = d.owner_id
            AND s.revoked_at IS NULL
            AND s.expires_at > now()
          FOR UPDATE OF d
        `)
      ).rows[0];
      if (!dev) {
        throw new AppError('session_invalid', { message: 'Screen usage sync rejected' });
      }

      const existingRows = (
        await tx.execute<DailyRow>(sql`
          SELECT *
          FROM screen_usage_daily_v1
          WHERE owner_id = ${dev.owner_id} AND device_id = ${dev.id}
        `)
      ).rows;
      const existingByDay = new Map(existingRows.map((r) => [r.day_date, r]));

      let accepted = 0;
      let skipped = 0;
      let maxCollectedAt: Date | null = dev.last_collected_at
        ? new Date(dev.last_collected_at)
        : null;

      for (const day of validatedDays) {
        const existing = existingByDay.get(day.day_date);
        if (!shouldAcceptIncomingDay(existing, day)) {
          skipped += 1;
          continue;
        }
        const dayCollected = new Date(day.collected_at);
        if (!maxCollectedAt || dayCollected.getTime() > maxCollectedAt.getTime()) {
          maxCollectedAt = dayCollected;
        }
        await tx.execute(sql`
          INSERT INTO screen_usage_daily_v1 (
            owner_id, device_id, day_date, timezone, collected_at,
            coverage_start_at, coverage_end_at, completeness,
            screen_interactive_ms, unlock_count,
            last_screen_activity_at, last_screen_activity_type,
            apps, notes, updated_at
          ) VALUES (
            ${dev.owner_id}, ${dev.id}, ${day.day_date}, ${day.timezone}, ${new Date(day.collected_at)},
            ${day.coverage_start_at ? new Date(day.coverage_start_at) : null},
            ${day.coverage_end_at ? new Date(day.coverage_end_at) : null},
            ${day.completeness},
            ${day.screen_interactive_ms}, ${day.unlock_count},
            ${day.last_screen_activity_at ? new Date(day.last_screen_activity_at) : null},
            ${day.last_screen_activity_type},
            ${JSON.stringify(day.apps)}::jsonb,
            ${JSON.stringify(day.notes ?? [])}::jsonb,
            now()
          )
          ON CONFLICT (owner_id, device_id, day_date) DO UPDATE SET
            timezone = excluded.timezone,
            collected_at = excluded.collected_at,
            coverage_start_at = excluded.coverage_start_at,
            coverage_end_at = excluded.coverage_end_at,
            completeness = excluded.completeness,
            screen_interactive_ms = excluded.screen_interactive_ms,
            unlock_count = excluded.unlock_count,
            last_screen_activity_at = excluded.last_screen_activity_at,
            last_screen_activity_type = excluded.last_screen_activity_type,
            apps = excluded.apps,
            notes = excluded.notes,
            updated_at = now()
        `);
        accepted += 1;
      }

      await tx.execute(sql`
        DELETE FROM screen_usage_daily_v1
        WHERE owner_id = ${dev.owner_id}
          AND device_id = ${dev.id}
          AND day_date < ${minDay}
      `);

      await tx.execute(sql`
        UPDATE screen_usage_device_v1
        SET last_synced_at = ${nowDate},
            last_collected_at = ${maxCollectedAt ?? dev.last_collected_at},
            device_label = ${label && label.length > 0 ? label : dev.device_label},
            updated_at = now()
        WHERE id = ${dev.id}
      `);

      return {
        synced: true,
        accepted_days: accepted,
        skipped_days: skipped,
        retention_days: 30,
      };
    });
  }

  async queryUsage(
    ownerId: string,
    rawArgs: { period?: unknown; include_apps?: unknown; app?: unknown },
  ) {
    const period: ScreenUsagePeriod =
      rawArgs.period === 'yesterday' ||
      rawArgs.period === 'last_7_days' ||
      rawArgs.period === 'last_30_days'
        ? rawArgs.period
        : 'today';
    const includeApps = rawArgs.include_apps !== false;
    const appQuery =
      typeof rawArgs.app === 'string' && rawArgs.app.trim().length > 0
        ? rawArgs.app.trim().slice(0, 120)
        : undefined;

    const nowDate = this.now();
    const today = formatShanghaiDay(nowDate);
    const dateRange =
      period === 'today'
        ? { start: today, end: today }
        : period === 'yesterday'
          ? { start: addShanghaiDays(today, -1), end: addShanghaiDays(today, -1) }
          : period === 'last_7_days'
            ? { start: addShanghaiDays(today, -6), end: today }
            : { start: addShanghaiDays(today, -29), end: today };

    const devices = (
      await this.db.execute<DeviceRow>(sql`
        SELECT id, device_label, enabled, revoked_at, last_synced_at, last_collected_at
        FROM screen_usage_device_v1
        WHERE owner_id = ${ownerId}
          AND enabled = true
          AND revoked_at IS NULL
        ORDER BY last_synced_at DESC NULLS LAST, updated_at DESC
        LIMIT 16
      `)
    ).rows;

    if (devices.length === 0) {
      return {
        status: 'no_enabled_device',
        timezone: 'Asia/Shanghai',
        period,
        date_range: dateRange,
        message:
          '当前没有已启用屏幕使用时长同步的安卓设备。未获得数据不代表用户未使用手机或已经入睡，请勿自行重新请求系统授权。',
      };
    }

    const primary = devices[0]!;
    const otherActiveDevicesCount = Math.max(0, devices.length - 1);
    const lastSyncedDate = primary.last_synced_at ? new Date(primary.last_synced_at) : null;
    const staleMinutes =
      lastSyncedDate && Number.isFinite(lastSyncedDate.getTime())
        ? Math.max(0, Math.round((nowDate.getTime() - lastSyncedDate.getTime()) / 60_000))
        : null;
    const isStale = staleMinutes === null || staleMinutes > 60;

    if (!lastSyncedDate) {
      return {
        status: 'awaiting_first_sync',
        timezone: 'Asia/Shanghai',
        period,
        date_range: dateRange,
        device: {
          id: primary.id,
          label: primary.device_label || 'Android 设备',
          last_synced_at: null,
          other_active_devices_count: otherActiveDevicesCount,
        },
        message:
          '设备已开启统计开关，但服务端尚未收到首次同步快照。未同步不代表用户未使用手机或已经入睡。',
      };
    }

    const rows = (
      await this.db.execute<DailyRow>(sql`
        SELECT *
        FROM screen_usage_daily_v1
        WHERE owner_id = ${ownerId}
          AND device_id = ${primary.id}
          AND day_date >= ${dateRange.start}
          AND day_date <= ${dateRange.end}
        ORDER BY day_date DESC
      `)
    ).rows;

    const deviceInfo = {
      id: primary.id,
      label: primary.device_label || 'Android 设备',
      last_synced_at: lastSyncedDate.toISOString(),
      last_synced_at_shanghai: formatShanghaiDateTime(lastSyncedDate),
      stale_minutes: staleMinutes,
      is_stale: isStale,
      other_active_devices_count: otherActiveDevicesCount,
      ...(otherActiveDevicesCount > 0
        ? { device_note: `账号下共有 ${devices.length} 台开启统计的设备，仅返回最近同步的这台设备，未合并多设备数据。` }
        : {}),
    };

    if (rows.length === 0) {
      return {
        status: 'no_data_in_range',
        timezone: 'Asia/Shanghai',
        period,
        date_range: dateRange,
        device: deviceInfo,
        message:
          '所选时间范围内暂无可用屏幕使用记录（可能系统事件尚未保留到该日或尚未同步）。没有记录不代表用户未使用手机或正在睡觉。',
      };
    }

    const screenValues = rows
      .map((r) => (r.screen_interactive_ms === null ? null : Number(r.screen_interactive_ms)))
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const totalScreenMs =
      screenValues.length > 0 ? screenValues.reduce((sum, v) => sum + v, 0) : null;

    const unlockValues = rows
      .map((r) => (r.unlock_count === null ? null : Number(r.unlock_count)))
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const totalUnlocks =
      unlockValues.length > 0 ? unlockValues.reduce((sum, v) => sum + v, 0) : null;

    const latestRow = rows[0]!;
    let latestActivityAt: string | null = null;
    let latestActivityType: string | null = null;
    for (const r of rows) {
      if (r.last_screen_activity_at) {
        const d = new Date(r.last_screen_activity_at);
        if (Number.isFinite(d.getTime()) && (!latestActivityAt || d.toISOString() > latestActivityAt)) {
          latestActivityAt = d.toISOString();
          latestActivityType = r.last_screen_activity_type;
        }
      }
    }

    const overallCompleteness: ScreenUsageCompleteness = rows.every((r) => r.completeness === 'complete')
      ? 'complete'
      : rows.every((r) => r.completeness === 'unavailable')
        ? 'unavailable'
        : 'partial';

    const byPackage = new Map<string, { package_name: string; display_name: string; foreground_ms: number }>();
    for (const r of rows) {
      const list = Array.isArray(r.apps) ? r.apps : [];
      for (const a of list) {
        const existing = byPackage.get(a.package_name);
        if (existing) {
          existing.foreground_ms += Number(a.foreground_ms) || 0;
          if (!existing.display_name || existing.display_name === existing.package_name) {
            existing.display_name = a.display_name || existing.package_name;
          }
        } else {
          byPackage.set(a.package_name, {
            package_name: a.package_name,
            display_name: a.display_name || a.package_name,
            foreground_ms: Number(a.foreground_ms) || 0,
          });
        }
      }
    }

    const sortedApps = [...byPackage.values()].sort((a, b) => b.foreground_ms - a.foreground_ms);
    let appsPayload: Array<{
      package_name: string;
      display_name: string;
      foreground_ms: number;
      foreground_display: string | null;
    }> | undefined;
    let appMatchInfo: { query: string; matched_count: number; ambiguous: boolean } | undefined;

    if (appQuery) {
      const needle = appQuery.toLowerCase();
      const matched = sortedApps.filter(
        (a) =>
          a.package_name.toLowerCase().includes(needle) ||
          a.display_name.toLowerCase().includes(needle),
      );
      appMatchInfo = {
        query: appQuery,
        matched_count: matched.length,
        ambiguous: matched.length > 1,
      };
      appsPayload = matched.slice(0, 15).map((a) => ({
        ...a,
        foreground_display: formatMs(a.foreground_ms),
      }));
    } else if (includeApps) {
      appsPayload = sortedApps.slice(0, 15).map((a) => ({
        ...a,
        foreground_display: formatMs(a.foreground_ms),
      }));
    }

    const latestCoverageEnd = latestRow.coverage_end_at ?? latestRow.collected_at;

    return {
      status: 'ok',
      timezone: 'Asia/Shanghai',
      period,
      date_range: dateRange,
      device: deviceInfo,
      data_through: latestCoverageEnd ? new Date(latestCoverageEnd).toISOString() : null,
      data_through_shanghai: formatShanghaiDateTime(latestCoverageEnd),
      completeness: overallCompleteness,
      screen_interactive_ms: totalScreenMs,
      screen_interactive_display: formatMs(totalScreenMs),
      unlock_count: totalUnlocks,
      unlock_metric: 'android_keyguard_hidden_events',
      last_screen_activity: latestActivityAt
        ? {
            at: latestActivityAt,
            at_shanghai: formatShanghaiDateTime(latestActivityAt),
            event_type: latestActivityType,
            note: '仅表示系统记录到的最近一次屏幕/解锁/前台事件时间，不直接等同于用户实际注视或作息时间。',
          }
        : null,
      ...(appMatchInfo ? { app_match: appMatchInfo } : {}),
      ...(appsPayload !== undefined ? { apps: appsPayload } : {}),
      days: rows.map((r) => ({
        day_date: r.day_date,
        completeness: r.completeness,
        screen_interactive_ms:
          r.screen_interactive_ms === null ? null : Number(r.screen_interactive_ms),
        screen_interactive_display: formatMs(
          r.screen_interactive_ms === null ? null : Number(r.screen_interactive_ms),
        ),
        unlock_count: r.unlock_count === null ? null : Number(r.unlock_count),
        collected_at_shanghai: formatShanghaiDateTime(r.collected_at),
        coverage_start_shanghai: formatShanghaiDateTime(r.coverage_start_at),
        coverage_end_shanghai: formatShanghaiDateTime(r.coverage_end_at),
        ...(Array.isArray(r.notes) && r.notes.length > 0 ? { notes: r.notes } : {}),
      })),
      ...(isStale
        ? {
            staleness_note: `最近一次同步距今已约 ${staleMinutes ?? '未知'} 分钟（截至 ${formatShanghaiDateTime(lastSyncedDate) ?? '未知'}），可能因手机切后台/断网/省电尚未再次同步。`,
          }
        : {}),
    };
  }
}
