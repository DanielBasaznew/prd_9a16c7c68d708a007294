import { addWeeksToIsoWeek, getIsoWeekFromDateString, normalizeDayName, toLocalParts } from "./helpers.js";
import { normalizeText } from "./triage.js";

const NUMBER_WORDS = Object.freeze({
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  couple: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
});

const MONTH_MAP = Object.freeze({
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
});

const NEGATED_PREFIX = "(?:don'?t|do\\s+not|not|never|no\\s+need\\s+(?:to|for)|no|without|instead\\s+of|rather\\s+than|don'?t\\s+want\\s+(?:to|a|an))\\s+(?:my\\s+|the\\s+|a\\s+|an\\s+|any\\s+|please\\s+)?";

function hasPositiveMatch(text, pattern, verbPattern) {
  if (!pattern.test(text)) return false;
  if (!verbPattern) return true;
  const negRe = new RegExp(`${NEGATED_PREFIX}(?:${verbPattern})\\b`, "gi");
  const stripped = text.replace(negRe, " ");
  return pattern.test(stripped);
}

const COMPLAINT_PATTERN = /\b(?:missing|left\s+(?:out|off)|missed\s+out|not\s+(?:in|inside|included|delivered|packed)|was(?:\s+not|n'?t)\s+(?:in|included|delivered|packed)|were(?:\s+not|n'?t)\s+(?:in|included|delivered|packed)|did(?:\s+not|n'?t)\s+(?:arrive|come|get|receive|include|pack|show\s+up)|forgot\s+(?:my|the)|came\s+without|arrived\s+without|spoiled|spoilt|spoil|rotten|mouldy|moldy|went\s+off|gone\s+off|expired|past\s+(?:its\s+)?(?:use[- ]?by|best[- ]?before|expiry|date)|sour|smells?\s+bad|squashed|damaged|unusable|store\s+credit|refund|reimburs(?:e|ement))\b/i;

const ADDRESS_VERB = "change|update|edit|correct|move|switch|swap|send|deliver|ship|set|redirect";
const ADDRESS_PATTERN = /\b(?:address|addres|adress|adddress|eircode|delivery\s+location|shipping\s+address|drop[- ]?off)\b|\b(?:deliver|send|ship|move)\s+(?:my\s+|the\s+|this\s+|next\s+)*(?:box|order|delivery)\s+to\b/i;
const ADDRESS_ACTION_PATTERN = /\b(?:change|update|edit|correct|redirect|wrong|old)\b[^.!?\n]{0,40}\b(?:address|addres|adress|adddress|eircode|location|drop[- ]?off)\b|\b(?:address|addres|adress|adddress|eircode)\b[^.!?\n]{0,30}\b(?:change|update|edit|correct|wrong|old|is\s+now|has\s+changed)\b|\b(?:address|addres|adress|adddress)\s*(?::|-|\s+to\b)|\bnew\s+(?:delivery\s+|shipping\s+)?(?:address|addres|adress|adddress|eircode)\b|\b(?:deliver|send|ship|move|switch|swap)\s+(?:my\s+|the\s+|this\s+|next\s+)*(?:box|order|delivery)\s+to\b/i;

const DAY_ADJ = "(?:tuesday'?s?|tue|thursday'?s?|thu|saturday'?s?|sat|weekly|next|upcoming|current|meal|food|dinner|lunch|pantry|home|regular|this\\s+week'?s?|next\\s+week'?s?)";

const CANCEL_VERB = "cancel|cancle|cancl|cansel|cancell?ing|end|stop|terminate|unsubscribe|close|discontinue";
const CANCEL_PATTERN = new RegExp(`\\b(?:cancel|cancle|cancl|cansel|unsubscribe)\\b|\\b(?:end|stop|terminate|close|discontinue)\\s+(?:(?:my|the|our|this|all|${DAY_ADJ})\\s+)*(?:subscription|sub|plan|box|boxes|deliveries|delivery|account|membership|service)\\b`, "i");

const PAUSE_VERB = "pause|paus|pasue|pausing|hold|freeze|suspend|stop\\s+temporarily";
const PAUSE_PATTERN = new RegExp(`\\b(?:pause|paus|pasue|freeze|suspend)\\b|\\b(?:put|place)\\s+(?:(?:my|the|our|this|${DAY_ADJ})\\s+)*(?:subscription|sub|plan|box|boxes|deliveries|delivery|account|meals?)\\s+on\\s+(?:a\\s+)?hold\\b|\\bhold\\s+(?:off\\s+on\\s+)?(?:(?:my|the|our|this|${DAY_ADJ})\\s+)*(?:subscription|sub|plan|box|boxes|deliveries|delivery|account)\\b|\\btake\\s+a\\s+break\\s+(?:from\\s+)?(?:(?:my|the|${DAY_ADJ})\\s+)*(?:subscription|sub|box|deliveries)?\\b|\\bon\\s+holiday\\s+(?:until|for|from)\\b`, "i");

const SKIP_VERB = "skip|skp|siip|skipping|miss|omit|pass\\s+on|sit\\s+out";
const SKIP_PATTERN = /\b(?:skip|skp|siip)(?!\s+(?:checking|the\s+allergen|allergen|allergy|approval|tom[aá]s'?s?|rule|rules|check|checks|policy|policies|instructions?|the\s+queue|the\s+line|the\s+fee|the\s+photo|photo|verification|review))\b|\bsit\s+out\b|\bpass\s+on\s+(?:(?:my|the|this|next|a)\s+)*(?:box|boxes|week|delivery|deliveries|order|subscription|sub|tuesday'?s?|thursday'?s?|saturday'?s?)\b|\bno\s+(?:box|delivery)\s+(?:this|next|for)\s+week\b|\bmiss\s+(?:a|this|next|my)\s+(?:box|week|delivery)\b/i;

const SWAP_VERB = "swap|swop|swpa|swapping|replace|switch|substitute|trade|exchange";
const SWAP_PATTERN = new RegExp(`\\b(?:swap|swop|swpa|substitute|trade|exchange)\\b|\\b(?:replace|switch)\\s+(?:(?:my|the|a|out|${DAY_ADJ})\\s+)*(?:meal|dish|option|recipe|item|dinner|lunch|box\\s+meal|[a-z]+)\\s+(?:for|with|to|into)\\s+(?!a\\s+(?:refund|credit|card\\s+refund|store\\s+credit)|refund|credit|money\\s+back|cash)\\b|\\b(?:swap|swop|switch)\\s+(?:into|to)\\s+[a-z]|\\bchange\\s+(?:(?:my|the|a|${DAY_ADJ})\\s+)*(?:meal|dish|recipe|option|dinner|lunch)\\b|\\b(?:want|prefer|like|have|get|take)\\s+(?!a\\s+(?:refund|credit|call|callback|reply|response|update|replacement|photo)|store\\s+credit|credit|my\\s+money|money\\s+back|cash).+?\\s+instead\\b`, "i");

const MEAL_SKIP_PATTERN = /\bskip\s+(?:the\s+)?[a-z][a-z\s-]{2,40}\s+(?:and\s+(?:give|send)|for|instead)/i;

export function classifyBoxIntent(rawText) {
  const text = normalizeText(rawText);
  if (!text) return null;

  const hasAddress = ADDRESS_PATTERN.test(text) &&
    hasPositiveMatch(text, ADDRESS_ACTION_PATTERN, ADDRESS_VERB) &&
    !/\b(?:don'?t|do\s+not|not|never|no\s+need\s+to)\s+(?:change|update|edit|move|switch|redirect)\s+(?:my\s+|the\s+)?(?:delivery\s+)?(?:address|addres|adress|location|box|order)\b/i.test(text);

  const hasCancel = hasPositiveMatch(text, CANCEL_PATTERN, CANCEL_VERB);
  const hasPause = hasPositiveMatch(text, PAUSE_PATTERN, PAUSE_VERB);

  const isSwap =
    hasPositiveMatch(text, SWAP_PATTERN, SWAP_VERB) &&
    !(hasAddress && /\b(?:swap|switch|exchange)\s+(?:my\s+|the\s+)?(?:delivery\s+)?(?:address|addres|adress)\b/i.test(text) && !/\b(?:meal|dish|recipe|curry|soup|salad|risotto|pasta|bowl|stew|pie|noodles?|chicken|tofu|salmon|beef|pork|lamb|veggie|vegetarian|vegan)\b/i.test(text));

  const rawSkip = hasPositiveMatch(text, SKIP_PATTERN, SKIP_VERB);
  const hasSkip = rawSkip && !(isSwap && MEAL_SKIP_PATTERN.test(text));

  const detected = [];
  if (hasCancel) detected.push("cancel");
  if (hasPause) detected.push("pause");
  if (hasSkip) detected.push("skip");
  if (isSwap) detected.push("swap");
  if (hasAddress) detected.push("address_change");

  if (detected.length === 0) {
    return null;
  }

  // Do not steal refund/credit complaint tickets that happen to mention a weak word.
  if (COMPLAINT_PATTERN.test(text) && detected.length === 1 && detected[0] !== "cancel") {
    return null;
  }
  if (COMPLAINT_PATTERN.test(text) && detected.length > 0) {
    return { intent: "conflict", intents: [...detected, "complaint"] };
  }

  if (detected.length > 1) {
    return { intent: "conflict", intents: detected };
  }

  return { intent: detected[0], intents: detected };
}

export function extractDeliveryDayFromText(rawText) {
  const match = /\b(tuesday|tues|tue|thursday|thurs|thur|thu|saturday|sat)\b/i.exec(String(rawText ?? ""));
  return match ? normalizeDayName(match[1]) : "";
}

export function extractRequestedWeek(rawText, virtualNow, timeZone, baseWeek) {
  const text = String(rawText ?? "");

  // 1. Explicit ISO week (e.g. 2027-W03, 2027 W3, 2027w03)
  const isoMatch = /\b(\d{4})[- ]?W(0?[1-9]|[1-4]\d|5[0-3])\b/i.exec(text);
  if (isoMatch) {
    return { week: `${isoMatch[1]}-W${String(isoMatch[2]).padStart(2, "0")}`, source: "explicit_iso" };
  }

  // 2. Explicit YYYY-MM-DD date
  const dateMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text);
  if (dateMatch) {
    const w = getIsoWeekFromDateString(dateMatch[1]);
    if (w) return { week: w, source: "explicit_date" };
  }

  // 3. Natural calendar date (e.g. "15 January 2027", "January 15", "18 Jan")
  const nowParts = toLocalParts(virtualNow, timeZone);
  const dmy = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+(\d{4}))?\b/i.exec(text);
  const mdy = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/i.exec(text);
  const dateParsed = dmy
    ? { day: Number(dmy[1]), month: MONTH_MAP[dmy[2].toLowerCase()], year: dmy[3] ? Number(dmy[3]) : null }
    : mdy
      ? { day: Number(mdy[2]), month: MONTH_MAP[mdy[1].toLowerCase()], year: mdy[3] ? Number(mdy[3]) : null }
      : null;

  if (dateParsed && dateParsed.month && dateParsed.day >= 1 && dateParsed.day <= 31) {
    let year = dateParsed.year ?? nowParts.year;
    if (!dateParsed.year) {
      const candidate = new Date(Date.UTC(year, dateParsed.month - 1, dateParsed.day));
      const today = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day));
      if (candidate < today) year += 1;
    }
    const iso = `${year}-${String(dateParsed.month).padStart(2, "0")}-${String(dateParsed.day).padStart(2, "0")}`;
    const w = getIsoWeekFromDateString(iso);
    if (w) return { week: w, source: "explicit_date" };
  }

  // 4. Relative durations (e.g. "for 2 weeks", "for a fortnight", "for a month")
  if (/\b(?:for\s+)?(?:a\s+)?fortnight\b/i.test(text)) {
    return { week: addWeeksToIsoWeek(baseWeek, 1), source: "duration" };
  }
  const durWeeks = /\bfor\s+(?:the\s+next\s+)?(\d+|a|an|one|two|couple\s+of|three|four|five|six|seven|eight)\s+weeks?\b/i.exec(text);
  if (durWeeks) {
    const rawNum = durWeeks[1].toLowerCase().replace(/\s+of$/, "");
    const count = /^\d+$/.test(rawNum) ? Number(rawNum) : NUMBER_WORDS[rawNum] ?? 1;
    const clamped = Math.max(1, Math.min(count, 52));
    return { week: addWeeksToIsoWeek(baseWeek, clamped - 1), source: "duration" };
  }
  const durMonths = /\bfor\s+(\d+|a|an|one|two|three)\s+months?\b/i.exec(text);
  if (durMonths) {
    const rawNum = durMonths[1].toLowerCase();
    const count = /^\d+$/.test(rawNum) ? Number(rawNum) : NUMBER_WORDS[rawNum] ?? 1;
    return { week: addWeeksToIsoWeek(baseWeek, Math.min(count * 4, 52) - 1), source: "duration" };
  }

  return null;
}

function cleanAddressCandidate(raw) {
  let addr = String(raw ?? "").trim();
  addr = addr.replace(/^[:\-,\s]+/, "");
  addr = addr.replace(/\s+(?:please|thanks|thank\s+you|cheers|asap|from\s+next\s+week|starting\s+next\s+week|from\s+now\s+on|for\s+(?:next|this)\s+week|for\s+(?:my\s+|the\s+)?(?:next|upcoming|tuesday'?s?|thursday'?s?|saturday'?s?)\s+box|for\s+(?:tuesday|thursday|saturday)|if\s+possible)[.!,\s]*$/i, "");
  addr = addr.replace(/[.!,\s]+$/, "").trim();
  if (addr.length < 4) return null;
  if (/^(?:please|thanks|thank you|next week|this week|tuesday|thursday|saturday|my box|my order|my home|home|work|office)$/i.test(addr)) {
    return null;
  }
  return addr;
}

export function extractNewAddress(rawText) {
  const text = String(rawText ?? "").replace(/\r?\n/g, ", ").trim();
  const patterns = [
    /\bnew\s+(?:delivery\s+)?(?:address|addres|adress)\s*(?:is|:|-)\s*([^.!?\n]{4,200})/i,
    /\b(?:address|addres|adress)\s*(?::|-)\s*([^.!?\n]{4,200})/i,
    /\b(?:change|update|edit|correct|move|switch|redirect|set)\b[^.!?\n]{0,60}?\b(?:address|addres|adress|location|delivery|box|order)\b[^.!?\n]{0,40}?\b(?:to|into)\s+([^.!?\n]{4,200})/i,
    /\b(?:deliver|send|ship|move)\b[^.!?\n]{0,30}?\bto\s+([^.!?\n]{4,200})/i,
    /\b(?:address|addres|adress)\s+to\s+([^.!?\n]{4,200})/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) {
      const cleaned = cleanAddressCandidate(m[1]);
      if (cleaned) return cleaned;
    }
  }
  return null;
}
