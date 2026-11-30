import { Temporal } from "@js-temporal/polyfill";
import { randomInt } from "node:crypto";
import { AppError } from "../errors/AppError.js";
const LEGACY_DEFAULT_PROMPTS = {
  fixed:
    "这是檐岚后台按计划发起的唤醒，不是猫猫刚刚发送的新消息。请保持原来的身份，结合当前对话与已授权资料，自行决定是否有适合现在说的话或需要使用的工具；也可以选择沉默。请先通过 wakeup_decide 明确选择 send 或 silent，内部控制信息不要写进聊天正文。",
  idle: "这是檐岚后台的空闲唤醒，不代表猫猫刚刚发言或正在等待回复。请保持自己的身份，回顾当前有效对话，自行决定是否主动说些什么、使用已授权工具，或选择沉默；不要编造猫猫此刻的状态。请通过 wakeup_decide 明确选择 send 或 silent，内部控制信息不要写进聊天正文。",
};
export const DEFAULT_PROMPTS = {
  fixed: "这是檐岚按计划发起的唤醒。请保持原来的身份，结合当前对话和已授权资料。有适合现在说的话，就直接写给猫猫。想保持安静时，可以直接结束。",
  idle: "这是檐岚在聊天空闲时发起的唤醒。请保持原来的身份，结合当前对话和已授权资料。有想主动说的话，就直接写给猫猫。想保持安静时，可以直接结束。请勿猜测猫猫此刻在做什么。",
};
export function currentWakeupPrompt(prompt: string): string {
  if (prompt === LEGACY_DEFAULT_PROMPTS.fixed) return DEFAULT_PROMPTS.fixed;
  if (prompt === LEGACY_DEFAULT_PROMPTS.idle) return DEFAULT_PROMPTS.idle;
  return prompt;
}
export interface WakeupConfig {
  conversation_id: string;
  name: string;
  enabled: boolean;
  mode: "fixed" | "idle";
  timezone: string;
  prompt: string;
  fixed: {
    repeat: "once" | "daily" | "weekly";
    time: string;
    date?: string;
    weekdays: number[];
  };
  idle: {
    minimum_minutes: number;
    random_min_minutes: number;
    random_max_minutes: number;
    continuous: boolean;
  };
  max_delay_minutes: number;
  daily_limit: number;
  quiet: { enabled: boolean; start: string; end: string };
}
export const DEFAULT_CONFIG: WakeupConfig = {
  conversation_id: "",
  name: "想猫猫了",
  enabled: false,
  mode: "idle",
  timezone: "Asia/Shanghai",
  prompt: DEFAULT_PROMPTS.idle,
  fixed: { repeat: "daily", time: "08:00", weekdays: [1, 2, 3, 4, 5, 6, 7] },
  idle: {
    minimum_minutes: 40,
    random_min_minutes: 30,
    random_max_minutes: 60,
    continuous: true,
  },
  max_delay_minutes: 15,
  daily_limit: 3,
  quiet: { enabled: false, start: "22:00", end: "08:00" },
};
const bad = (message: string): never => {
  throw new AppError("validation_error", { message, userMessage: message });
};
export function validateConfig(raw: unknown): WakeupConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return bad("唤醒配置必须是对象");
  const x = raw as Record<string, unknown>;
  if (Object.keys(x).some((k) => !Object.hasOwn(DEFAULT_CONFIG, k)))
    return bad("未知的唤醒配置字段");
  const c = structuredClone({ ...DEFAULT_CONFIG, ...x }) as WakeupConfig;
  if (typeof c.name !== "string" || !c.name.trim() || c.name.length > 80)
    return bad("名称需要1～80个字符");
  c.name = c.name.trim();
  if (
    typeof c.conversation_id !== "string" ||
    !/^\d[0-9A-HJKMNP-TV-Z]{25}$/.test(c.conversation_id)
  )
    return bad("请选择有效的绑定聊天");
  if (typeof c.enabled !== "boolean" || !["fixed", "idle"].includes(c.mode))
    return bad("模式或开关无效");
  if (
    typeof c.timezone !== "string" ||
    c.timezone.length > 80 ||
    /^[+-]/.test(c.timezone)
  )
    return bad("请使用IANA时区");
  try {
    Temporal.Now.zonedDateTimeISO(c.timezone);
  } catch {
    return bad("IANA时区无效");
  }
  if (
    typeof c.prompt !== "string" ||
    !c.prompt.trim() ||
    Array.from(c.prompt).length > 12000
  )
    return bad("提示词需要1～12000个字符");
  c.prompt = currentWakeupPrompt(c.prompt);
  const int = (n: unknown, min: number, max: number) =>
    Number.isSafeInteger(n) && Number(n) >= min && Number(n) <= max;
  if (!int(c.max_delay_minutes, 1, 120) || !int(c.daily_limit, 1, 24))
    return bad("延迟或每日次数不在允许范围");
  const tm = (v: unknown) =>
    typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  if (
    !c.fixed ||
    typeof c.fixed !== "object" ||
    !["once", "daily", "weekly"].includes(c.fixed.repeat) ||
    !tm(c.fixed.time) ||
    !Array.isArray(c.fixed.weekdays) ||
    c.fixed.weekdays.length > 7 ||
    c.fixed.weekdays.some((v) => !int(v, 1, 7)) ||
    (c.fixed.repeat === "weekly" && !c.fixed.weekdays.length)
  )
    return bad("固定时间规则无效");
  if (c.fixed.repeat === "once") {
    try {
      Temporal.PlainDate.from(c.fixed.date!);
    } catch {
      return bad("单次唤醒需要有效日期");
    }
  }
  if (
    !c.idle ||
    typeof c.idle !== "object" ||
    !int(c.idle.minimum_minutes, 1, 10080) ||
    !int(c.idle.random_min_minutes, 1, 10080) ||
    !int(c.idle.random_max_minutes, 1, 10080) ||
    Math.max(c.idle.minimum_minutes, c.idle.random_min_minutes) >
      c.idle.random_max_minutes ||
    typeof c.idle.continuous !== "boolean"
  )
    return bad("随机范围必须能够满足最低空闲时间");
  if (
    !c.quiet ||
    typeof c.quiet.enabled !== "boolean" ||
    !tm(c.quiet.start) ||
    !tm(c.quiet.end)
  )
    return bad("免打扰时间无效");
  for (const [v, keys] of [
    [c.fixed, ["repeat", "time", "date", "weekdays"]],
    [
      c.idle,
      [
        "minimum_minutes",
        "random_min_minutes",
        "random_max_minutes",
        "continuous",
      ],
    ],
    [c.quiet, ["enabled", "start", "end"]],
  ] as const)
    if (Object.keys(v).some((k) => !keys.includes(k as never)))
      return bad("规则包含未知字段");
  return c;
}
export function zoned(date: Date, zone: string) {
  return Temporal.Instant.fromEpochMilliseconds(
    date.getTime(),
  ).toZonedDateTimeISO(zone);
}
export function nextFixed(c: WakeupConfig, after: Date): Date | null {
  const now = zoned(after, c.timezone),
    [hour, minute] = c.fixed.time.split(":").map(Number);
  for (let i = 0; i < 9; i++) {
    const date =
      c.fixed.repeat === "once"
        ? Temporal.PlainDate.from(c.fixed.date!)
        : now.toPlainDate().add({ days: i });
    if (
      c.fixed.repeat === "weekly" &&
      !c.fixed.weekdays.includes(date.dayOfWeek)
    )
      continue;
    const candidate = date.toZonedDateTime({
      timeZone: c.timezone,
      plainTime: { hour: hour!, minute: minute! },
    }); // compatible: gap shifts forward, overlap earlier
    if (candidate.epochMilliseconds > after.getTime())
      return new Date(candidate.epochMilliseconds);
    if (c.fixed.repeat === "once") return null;
  }
  return null;
}
export function randomIdle(
  c: WakeupConfig,
  anchor: Date,
  pick = (max: number) => randomInt(max),
): Date {
  const min =
      Math.max(c.idle.minimum_minutes, c.idle.random_min_minutes) * 60000,
    max = c.idle.random_max_minutes * 60000;
  return new Date(anchor.getTime() + min + pick(max - min + 1));
}
export function inQuiet(c: WakeupConfig, now: Date): boolean {
  if (!c.quiet.enabled) return false;
  const t = zoned(now, c.timezone).toPlainTime().toString().slice(0, 5),
    a = c.quiet.start,
    b = c.quiet.end;
  if (a === b) return true;
  return a < b ? t >= a && t < b : t >= a || t < b;
}
export function dayBounds(c: WakeupConfig, now: Date) {
  const start = zoned(now, c.timezone).startOfDay();
  return [
    new Date(start.epochMilliseconds),
    new Date(start.add({ days: 1 }).epochMilliseconds),
  ] as const;
}
