import { redactSecrets, VALID_STATUSES } from "./worldClient.js";

export const DEFAULT_TIME_ZONE = "Europe/Dublin";
export const REPLY_SIGNATURE = "The Larkspur Pantry team";
export const MAX_TEXT_LENGTH = 2000;

export const DEFAULT_CUTOFFS = Object.freeze({
  Tuesday: { cutoffDay: "Sunday", hour: 18, minute: 0 },
  Thursday: { cutoffDay: "Tuesday", hour: 18, minute: 0 },
  Saturday: { cutoffDay: "Thursday", hour: 18, minute: 0 },
});

const WEEKDAY_INDEX = Object.freeze({
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
  Sunday: 7,
});

export function toLocalParts(virtualNow, timeZone = DEFAULT_TIME_ZONE) {
  const date = new Date(virtualNow);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid virtual_now timestamp: ${virtualNow}`);
  }
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
  const hourRaw = Number(parts.hour);
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    weekday: parts.weekday,
    weekdayIndex: WEEKDAY_INDEX[parts.weekday] ?? 0,
    hour: hourRaw === 24 ? 0 : hourRaw,
    minute: Number(parts.minute),
    second: Number(parts.second),
    timeZone,
  };
}

function getIsoWeekFromUtcDate(utcDate) {
  const tmp = new Date(Date.UTC(utcDate.getUTCFullYear(), utcDate.getUTCMonth(), utcDate.getUTCDate()));
  const dayNum = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((tmp - yearStart) / 86400000 + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function getIsoWeek(virtualNow, timeZone = DEFAULT_TIME_ZONE) {
  const p = toLocalParts(virtualNow, timeZone);
  return getIsoWeekFromUtcDate(new Date(Date.UTC(p.year, p.month - 1, p.day)));
}

export function addWeeksToIsoWeek(isoWeek, deltaWeeks) {
  const match = /^(\d{4})-W(\d{2})$/.exec(String(isoWeek).trim());
  if (!match) throw new Error(`Invalid ISO week format: ${isoWeek}`);
  const year = Number(match[1]);
  const week = Number(match[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - jan4Day + 1 + (week - 1 + deltaWeeks) * 7);
  return getIsoWeekFromUtcDate(monday);
}

export function getPreviousIsoWeek(virtualNow, timeZone = DEFAULT_TIME_ZONE) {
  return addWeeksToIsoWeek(getIsoWeek(virtualNow, timeZone), -1);
}

export function isValidIsoWeek(isoWeek) {
  return /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(String(isoWeek ?? "").trim());
}

export function compareIsoWeeks(a, b) {
  const ma = /^(\d{4})-W(\d{2})$/.exec(String(a ?? "").trim());
  const mb = /^(\d{4})-W(\d{2})$/.exec(String(b ?? "").trim());
  if (!ma || !mb) return 0;
  const ya = Number(ma[1]);
  const yb = Number(mb[1]);
  if (ya !== yb) return ya - yb;
  return Number(ma[2]) - Number(mb[2]);
}

export function formatIsoDateUtc(utcDate) {
  const y = utcDate.getUTCFullYear();
  const m = String(utcDate.getUTCMonth() + 1).padStart(2, "0");
  const d = String(utcDate.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getIsoWeekFromDateString(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr ?? "").trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return null;
  return getIsoWeekFromUtcDate(d);
}

export function normalizeDayName(day) {
  if (typeof day !== "string") return "";
  const lower = day.trim().toLowerCase();
  for (const name of Object.keys(WEEKDAY_INDEX)) {
    if (name.toLowerCase() === lower || name.toLowerCase().slice(0, 3) === lower.slice(0, 3)) {
      return name;
    }
  }
  return "";
}

function parseCutoffTime(timeStr) {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(timeStr ?? "").trim());
  if (!match) return { hour: 18, minute: 0 };
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function resolveCutoffForDay(deliveryDay, cutoffsData = null) {
  const normDay = normalizeDayName(deliveryDay);
  const tz =
    cutoffsData?.tz ||
    cutoffsData?.timezone ||
    cutoffsData?.time_zone ||
    cutoffsData?.cutoffs?.tz ||
    cutoffsData?.cutoffs?.timezone ||
    DEFAULT_TIME_ZONE;
  const fallback = DEFAULT_CUTOFFS[normDay] ?? null;

  const list = cutoffsData?.cutoffs ?? cutoffsData?.days ?? cutoffsData?.delivery_days ?? cutoffsData;
  if (list && typeof list === "object" && !Array.isArray(list)) {
    for (const [k, v] of Object.entries(list)) {
      if (normalizeDayName(k) !== normDay) continue;
      if (typeof v === "string") {
        const m = /([A-Za-z]+)\s+(\d{1,2}:\d{2})/.exec(v);
        if (m) return { ...parseCutoffTime(m[2]), cutoffDay: normalizeDayName(m[1]), tz };
      } else if (v && typeof v === "object") {
        const cDay = normalizeDayName(v.day ?? v.cutoff_day ?? v.local_day ?? v.weekday);
        const { hour, minute } = parseCutoffTime(v.time ?? v.cutoff_time ?? v.local_time);
        if (cDay) return { cutoffDay: cDay, hour, minute, tz };
      }
    }
  } else if (Array.isArray(list)) {
    for (const entry of list) {
      const eDay = normalizeDayName(entry?.delivery_day ?? entry?.day);
      if (eDay !== normDay) continue;
      const cDay = normalizeDayName(entry?.cutoff_day ?? entry?.local_day ?? entry?.cutoff?.day);
      const { hour, minute } = parseCutoffTime(entry?.cutoff_time ?? entry?.cutoff?.time ?? entry?.local_time ?? entry?.time);
      if (cDay) return { cutoffDay: cDay, hour, minute, tz };
    }
  }
  return fallback ? { ...fallback, tz } : null;
}

/**
 * Evaluates virtual_now (in kitchen/Irish time) against the upcoming delivery day's
 * packing cutoff and computes the upcoming and effective ISO weeks (BR-1, BR-2, BR-15, NFR-4).
 */
export function evaluateCutoff(virtualNow, deliveryDay, cutoffsData = null) {
  const normDay = normalizeDayName(deliveryDay);
  const cutoff = resolveCutoffForDay(normDay, cutoffsData);
  const tz = cutoff?.tz || DEFAULT_TIME_ZONE;
  const now = toLocalParts(virtualNow, tz);
  const delIdx = WEEKDAY_INDEX[normDay];
  if (!delIdx) {
    const currentWeek = getIsoWeekFromUtcDate(new Date(Date.UTC(now.year, now.month - 1, now.day)));
    return {
      deliveryDay: "",
      timeZone: tz,
      cutoffDay: null,
      cutoffTime: null,
      pastCutoff: false,
      upcomingWeek: currentWeek,
      effectiveWeek: currentWeek,
      followingWeek: addWeeksToIsoWeek(currentWeek, 1),
      upcomingDate: formatIsoDateUtc(new Date(Date.UTC(now.year, now.month - 1, now.day))),
    };
  }

  const daysUntilDelivery = (delIdx - now.weekdayIndex + 7) % 7;
  const upcomingUtc = new Date(Date.UTC(now.year, now.month - 1, now.day + daysUntilDelivery));
  const upcomingWeek = getIsoWeekFromUtcDate(upcomingUtc);
  const followingWeek = addWeeksToIsoWeek(upcomingWeek, 1);

  let pastCutoff = false;
  if (cutoff) {
    const cutIdx = WEEKDAY_INDEX[cutoff.cutoffDay];
    const daysBefore = (delIdx - cutIdx + 7) % 7;
    if (daysUntilDelivery === 0) pastCutoff = true;
    else if (daysUntilDelivery > daysBefore) pastCutoff = false;
    else if (daysUntilDelivery < daysBefore) pastCutoff = true;
    else {
      pastCutoff = now.hour * 60 + now.minute >= cutoff.hour * 60 + cutoff.minute;
    }
  }

  const cutoffTime = cutoff
    ? `${String(cutoff.hour).padStart(2, "0")}:${String(cutoff.minute).padStart(2, "0")}`
    : null;

  return {
    deliveryDay: normDay,
    timeZone: tz,
    cutoffDay: cutoff?.cutoffDay ?? null,
    cutoffTime,
    pastCutoff,
    upcomingWeek,
    effectiveWeek: pastCutoff ? followingWeek : upcomingWeek,
    followingWeek,
    upcomingDate: formatIsoDateUtc(upcomingUtc),
  };
}

/**
 * Evaluates whether virtual_now (in kitchen/Irish time) is at or past the upcoming
 * delivery day's packing cutoff (BR-1, BR-2, NFR-4).
 */
export function isAtOrPastCutoff(virtualNow, deliveryDay, cutoffsData = null) {
  const cutoff = resolveCutoffForDay(deliveryDay, cutoffsData);
  if (!cutoff) return false;
  const now = toLocalParts(virtualNow, cutoff.tz);
  const delIdx = WEEKDAY_INDEX[normalizeDayName(deliveryDay)];
  const cutIdx = WEEKDAY_INDEX[cutoff.cutoffDay];
  if (!delIdx || !cutIdx) return false;

  // Offset of cutoff relative to delivery day within the weekly cycle (e.g., Tue(2) - Sun(7) => 2 days before).
  const daysBefore = (delIdx - cutIdx + 7) % 7;
  // Compare current weekday/time to the cutoff weekday for the upcoming delivery day.
  const daysUntilDelivery = (delIdx - now.weekdayIndex + 7) % 7;
  if (daysUntilDelivery === 0) return true; // Delivery day itself is past cutoff.
  if (daysUntilDelivery > daysBefore) return false;
  if (daysUntilDelivery < daysBefore) return true;
  // Exact cutoff day: compare hour & minute.
  const nowMins = now.hour * 60 + now.minute;
  const cutMins = cutoff.hour * 60 + cutoff.minute;
  return nowMins >= cutMins;
}

export function formatReply(body) {
  const cleaned = redactSecrets(String(body ?? "").trim());
  const sigRegex = new RegExp(`\\s*${REPLY_SIGNATURE.replace(/\s+/g, "\\s+")}[.!]?\\s*$`, "i");
  const withoutSig = cleaned.replace(sigRegex, "").trim();
  const suffix = `\n\n${REPLY_SIGNATURE}`;
  const maxBodyLen = MAX_TEXT_LENGTH - suffix.length;
  const safeBody = withoutSig.length > maxBodyLen ? withoutSig.slice(0, maxBodyLen - 3).trimEnd() + "..." : withoutSig;
  return safeBody ? `${safeBody}${suffix}` : REPLY_SIGNATURE;
}

export function assertValidStatus(status) {
  if (!VALID_STATUSES.has(status)) {
    throw new Error(`Invalid status '${status}'. Must be one of: open, pending, solved, closed.`);
  }
  return status;
}

export function formatSummary(message, ruleIds = []) {
  const cleanMsg = redactSecrets(String(message ?? "").trim());
  const uniqueRules = [...new Set(ruleIds.filter(Boolean))];
  const suffix = uniqueRules.length > 0 ? ` (${uniqueRules.join(", ")})` : "";
  const maxMsgLen = MAX_TEXT_LENGTH - suffix.length;
  const trimmed = cleanMsg.length > maxMsgLen ? cleanMsg.slice(0, maxMsgLen - 3).trimEnd() + "..." : cleanMsg;
  return `${trimmed}${suffix}`;
}

export async function loadPolicyReference(worldClient) {
  const listRaw = await worldClient.listPolicies();
  const pages = Array.isArray(listRaw) ? listRaw : listRaw?.pages ?? listRaw?.policies ?? [];
  const results = [];
  for (const page of pages) {
    const pageId = page?.id ?? page?.page_id;
    if (!pageId) continue;
    const title = String(page?.title ?? "");
    const isOutdatedCutoff = /changing your box/i.test(title) || /changing[-_ ]your[-_ ]box/i.test(String(pageId));
    const contentRaw = await worldClient.readPolicy(pageId);
    const body = typeof contentRaw === "string" ? contentRaw : contentRaw?.text ?? contentRaw?.content ?? contentRaw?.body ?? "";
    results.push({
      id: pageId,
      title,
      updatedAt: page?.updated_at ?? page?.last_updated ?? null,
      text: String(body),
      supersededByStaffRule: isOutdatedCutoff,
      precedenceNote: isOutdatedCutoff
        ? "Superseded by confirmed staff rules BR-1/BR-2/C-5 (fixed Irish-time cutoffs, not 48 hours)."
        : "Reference only; confirmed staff rules always take precedence (FR-16).",
    });
  }
  return results;
}
