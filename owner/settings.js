import { createHash } from "node:crypto";

export const initialSchedule = {
  enabled: false, days: [1, 2, 3, 4, 5], start: "07:00", end: "16:00", timezone: "Australia/Melbourne",
};

export const digest = value => createHash("sha256").update(value).digest("hex");
export const validSerial = value => typeof value === "string" && /^TB-[A-Z0-9-]{2,45}$/.test(value);
const time = /^([01]\d|2[0-3]):[0-5]\d$/;

export function parseSchedule(value) {
  if (!value || typeof value.enabled !== "boolean" || !Array.isArray(value.days) || value.days.length > 7 ||
      !value.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6) ||
      typeof value.start !== "string" || !time.test(value.start) || typeof value.end !== "string" || !time.test(value.end) ||
      (value.enabled && (!value.days.length || value.start === value.end)) ||
      typeof value.timezone !== "string" || value.timezone.length > 80) return null;
  try {
    new Intl.DateTimeFormat("en-AU", { timeZone: value.timezone });
  } catch {
    return null;
  }
  return { enabled: value.enabled, days: [...new Set(value.days)], start: value.start, end: value.end, timezone: value.timezone };
}

export function targetMode(schedule, chase, now = new Date(), manualMode = null) {
  if (chase) return "chase";
  if (manualMode) return manualMode;
  if (!schedule.enabled) return "armed";
  const localTime = new Intl.DateTimeFormat("en-US", {
    timeZone: schedule.timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const local = Object.fromEntries(localTime.formatToParts(now).map(({ type, value }) => [type, value]));
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(local.weekday);
  const current = local.hour + ":" + local.minute;
  const normal = schedule.start < schedule.end && schedule.days.includes(day) && current >= schedule.start && current < schedule.end;
  const overnight = schedule.start > schedule.end &&
    ((schedule.days.includes(day) && current >= schedule.start) ||
      (schedule.days.includes((day + 6) % 7) && current < schedule.end));
  return normal || overnight ? "heartbeat" : "armed";
}
