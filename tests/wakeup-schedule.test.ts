import { it, expect } from "vitest";
import {
  DEFAULT_CONFIG,
  validateConfig,
  nextFixed,
  randomIdle,
  inQuiet,
  dayBounds,
} from "../src/wakeup/schedule.js";
const config = () => ({
  ...structuredClone(DEFAULT_CONFIG),
  conversation_id: "01K00000000000000000000001",
});
it("defaults sample once inside actual 40–60 minute idle interval", () => {
  const c = config(),
    anchor = new Date("2026-01-01T00:00:00Z");
  expect(randomIdle(c, anchor, () => 0).getTime() - anchor.getTime()).toBe(
    40 * 60000,
  );
  expect(
    randomIdle(c, anchor, (max) => max - 1).getTime() - anchor.getTime(),
  ).toBe(60 * 60000);
  expect(validateConfig(c).timezone).toBe("Asia/Shanghai");
});
it("validates bounds, IANA zones, fields and empty bindings", () => {
  for (const patch of [
    { conversation_id: "" },
    { timezone: "+08:00" },
    { daily_limit: 0 },
    { max_delay_minutes: 500 },
    { unknown: "x" },
    { prompt: "" },
    { idle: { ...config().idle, minimum_minutes: 70 } },
  ])
    expect(() => validateConfig({ ...config(), ...patch })).toThrow();
});
it("daily schedules use the selected zone instead of server timezone", () => {
  const c = config();
  c.mode = "fixed";
  c.fixed.time = "08:00";
  expect(nextFixed(c, new Date("2026-01-01T23:59:00Z"))?.toISOString()).toBe(
    "2026-01-02T00:00:00.000Z",
  );
});
it("weekly schedules skip unselected weekdays", () => {
  const c = config();
  c.mode = "fixed";
  c.fixed.repeat = "weekly";
  c.fixed.weekdays = [1];
  expect(nextFixed(c, new Date("2026-01-05T01:00:00Z"))?.toISOString()).toBe(
    "2026-01-12T00:00:00.000Z",
  );
});
it("one-shot is never replayed after its local time", () => {
  const c = config();
  c.mode = "fixed";
  c.fixed.repeat = "once";
  c.fixed.date = "2026-01-01";
  expect(nextFixed(c, new Date("2026-01-02T00:00:00Z"))).toBeNull();
});
it("spring DST gap shifts forward without producing two occurrences", () => {
  const c = config();
  c.timezone = "America/New_York";
  c.fixed.time = "02:30";
  expect(nextFixed(c, new Date("2026-03-08T05:00:00Z"))?.toISOString()).toBe(
    "2026-03-08T07:30:00.000Z",
  );
});
it("fall DST overlap selects earlier offset and does not run again in the later fold", () => {
  const c = config();
  c.timezone = "America/New_York";
  c.fixed.time = "01:30";
  expect(nextFixed(c, new Date("2026-11-01T04:00:00Z"))?.toISOString()).toBe(
    "2026-11-01T05:30:00.000Z",
  );
  expect(nextFixed(c, new Date("2026-11-01T05:31:00Z"))?.toISOString()).toBe(
    "2026-11-02T06:30:00.000Z",
  );
});
it("quiet hours cross midnight and daily quotas respect DST day length", () => {
  const c = config();
  c.quiet.enabled = true;
  expect(inQuiet(c, new Date("2026-01-01T15:00:00Z"))).toBe(true);
  expect(inQuiet(c, new Date("2026-01-01T04:00:00Z"))).toBe(false);
  c.timezone = "America/New_York";
  const [a, b] = dayBounds(c, new Date("2026-03-08T15:00:00Z"));
  expect(b.getTime() - a.getTime()).toBe(23 * 3600000);
});
