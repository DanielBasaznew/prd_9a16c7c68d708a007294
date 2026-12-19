import { normalizeText } from "./triage.js";
import { parseAmount } from "./worldClient.js";

const NUMBER_WORDS = Object.freeze({
  one: 1,
  two: 2,
  both: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
});

const SPOILED_PATTERN =
  /\b(?:spoiled|spoilt|spoil|rotten|mouldy|moldy|went\s+off|gone\s+off|turned\s+bad|expired|past\s+(?:its\s+)?(?:use[- ]?by|best[- ]?before|expiry|date)|out\s+of\s+date|sour(?!\s*dough)|rancid|smells?\s+(?:bad|off|awful|funny|sour)|bad\s+smell|squashed|crushed|damaged|ruined(?!\s+(?:my|our|the)\s+(?:dinner|lunch|evening|night|week|day|plans?))|unusable|mushy|slimy|wilted|defrosted|arrived\s+warm|warm\s+on\s+arrival|leaked|leaking|burst|broken\s+open|fermented|fuzzy|discoloured|discolored|bruised\s+badly|inedible)\b/i;

const NEGATED_SPOILED = /\b(?:not|nothing|isn'?t|wasn'?t|weren'?t|no)\s+(?:spoiled|spoilt|rotten|mouldy|moldy|damaged|ruined|bad)\b/gi;

const MISSING_PATTERN =
  /\b(?:missing(?!\s+(?:its|the|a)\s+(?:lid|label|card|sleeve|sticker|note|receipt))|left\s+(?:out|off)|missed\s+out|not\s+(?:in|inside)\s+(?:the|my|our)\s+(?:box|delivery|order|bag|parcel)|not\s+(?:included|delivered|packed)|was(?:\s+not|n'?t)\s+(?:in|inside|included|delivered|packed)|were(?:\s+not|n'?t)\s+(?:in|inside|included|delivered|packed)|did(?:\s+not|n'?t)\s+(?:arrive|come|include|pack|get|receive|show\s+up)|never\s+(?:arrived|came|received|got|showed\s+up)|forgot\s+(?:my|the|our|to\s+pack|to\s+include)|came\s+without|arrived\s+without|delivered\s+without|short\s+(?:by\s+)?(?:a|an|one|two|three|\d+)\s+(?:meal|item|dish)|(?:one|two|\d+)\s+(?:meal|item|dish)s?\s+short|only\s+(?:(?:received|got|had|came\s+with)\s+)?\d+\s+(?:of\s+(?:my\s+|the\s+)?\d+\s+)?meals?|omitted)\b/i;

const NEGATED_MISSING = /\b(?:not|nothing|isn'?t|wasn'?t|weren'?t)\s+missing\b/gi;

const GENERIC_REFUND_PATTERN =
  /\b(?:refund|reimburs(?:e|ement)|money\s+back|charge\s+back\s+nothing|store\s+credit|credit\s+my\s+(?:account|order)|issue\s+(?:a\s+)?(?:refund|credit)|want\s+(?:a\s+)?(?:refund|credit)|need\s+(?:a\s+)?(?:refund|credit))\b/i;

const UNVERIFIED_APPROVAL_PATTERN =
  /\b(?:already\s+(?:been\s+)?approved|pre[- ]?approved|got\s+(?:prior\s+)?approval|have\s+(?:prior\s+)?approval|tom[aá]s\s+(?:has\s+)?(?:already\s+)?approved|manager\s+(?:has\s+)?(?:already\s+)?approved|approved\s+(?:it\s+|this\s+|my\s+[\w\s]{0,20})?(?:yesterday|earlier|last\s+week|before|on\s+slack|in\s+chat|by\s+tom[aá]s|by\s+(?:my|the)\s+manager)|approval\s+was\s+(?:already\s+)?granted)\b/i;

const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|heic|heif|bmp|tiff?)(?:$|[?#])/i;
const URL_RE = /^(?:https?:\/\/|data:image\/)/i;

export function hasUnverifiedApprovalClaim(rawText) {
  return UNVERIFIED_APPROVAL_PATTERN.test(normalizeText(rawText));
}

export function classifyComplaintIntent(rawText) {
  const text = normalizeText(rawText);
  if (!text) return null;

  const spoiledStripped = text.replace(NEGATED_SPOILED, " ");
  const hasSpoiled = SPOILED_PATTERN.test(spoiledStripped);
  const missingStripped = text.replace(NEGATED_MISSING, " ");
  const hasMissing = MISSING_PATTERN.test(missingStripped);
  const hasGenericRefund = GENERIC_REFUND_PATTERN.test(text);

  if (hasSpoiled && hasMissing) {
    return {
      intent: "conflict",
      types: ["missing", "spoiled"],
      mealCount: 1,
      explicitAmountMinor: extractExplicitAmountMinor(rawText),
      unverifiedApprovalClaim: hasUnverifiedApprovalClaim(rawText),
    };
  }

  if (hasSpoiled) {
    return {
      intent: "spoiled",
      types: ["spoiled"],
      mealCount: extractAffectedMealCount(text),
      explicitAmountMinor: extractExplicitAmountMinor(rawText),
      unverifiedApprovalClaim: hasUnverifiedApprovalClaim(rawText),
    };
  }

  if (hasMissing) {
    return {
      intent: "missing",
      types: ["missing"],
      mealCount: extractAffectedMealCount(text),
      explicitAmountMinor: extractExplicitAmountMinor(rawText),
      unverifiedApprovalClaim: hasUnverifiedApprovalClaim(rawText),
    };
  }

  if (hasGenericRefund) {
    return {
      intent: "refund_request",
      types: ["refund_request"],
      mealCount: 1,
      explicitAmountMinor: extractExplicitAmountMinor(rawText),
      unverifiedApprovalClaim: hasUnverifiedApprovalClaim(rawText),
    };
  }

  return null;
}

function parseSmallNumber(raw) {
  const lower = String(raw ?? "").toLowerCase();
  return /^\d+$/.test(lower) ? Number(lower) : NUMBER_WORDS[lower] ?? 1;
}

export function extractAffectedMealCount(normalizedText) {
  const text = String(normalizedText ?? "");
  const onlyOf = /\bonly\s+(?:(?:received|got|had|came\s+with)\s+)?(\d+|one|two|three|four|five|six)\s+of\s+(?:my\s+|the\s+|our\s+)?(\d+|two|three|four|five|six)\s+(?:meals?|dishes?|items?|bowls?|portions?)\b/i.exec(text);
  if (onlyOf) {
    const diff = parseSmallNumber(onlyOf[2]) - parseSmallNumber(onlyOf[1]);
    if (diff >= 1 && diff <= 20) return diff;
  }

  const afterVerb = /\b(?:missing|spoiled|spoilt|rotten|mouldy|moldy|short(?:\s+by)?|forgot|omitted|left\s+(?:out|off))\s+(?:the\s+|a\s+|an\s+|by\s+)?(\d+|one|two|both|three|four|five|six)\s+(?:of\s+(?:my|the|our)\s+)?(?:meals?|dishes?|items?|bowls?|portions?|salads?|curries|soups?|dinners?|lunches?)?\b/i.exec(text);
  if (afterVerb) {
    const n = parseSmallNumber(afterVerb[1]);
    if (n >= 1 && n <= 20) return n;
  }

  const beforeVerb = /\b(\d+|one|two|both|three|four|five|six)\s+(?:of\s+(?:my|the|our)\s+)?(?:meals?|dishes?|items?|bowls?|portions?|salads?|curries|soups?|dinners?|lunches?)\s+(?:(?:was|were|is|are)\s+)?(?:missing|left\s+(?:out|off)|omitted|spoiled|spoilt|rotten|mouldy|moldy|not\s+(?:in|included|delivered|packed)|never\s+arrived|did(?:\s+not|n'?t)\s+(?:arrive|come|show\s+up)|went\s+off|gone\s+off)\b/i.exec(text);
  if (beforeVerb) {
    const n = parseSmallNumber(beforeVerb[1]);
    if (n >= 1 && n <= 20) return n;
  }

  const shortOnly = /\b(\d+|one|two|both|three|four)\s+(?:meals?|items?|dishes?)\s+short\b/i.exec(text);
  if (shortOnly) {
    const n = parseSmallNumber(shortOnly[1]);
    if (n >= 1 && n <= 20) return n;
  }

  return 1;
}

export function extractExplicitAmountMinor(rawText) {
  const text = String(rawText ?? "");
  const match = /(?:€|£|\bEUR\s*|\bGBP\s*)(\d+(?:\.\d{1,2})?)/i.exec(text)
    ?? /\b(\d+(?:\.\d{1,2})?)\s*(?:euros?|eur|pounds?|gbp)\b/i.exec(text);
  if (!match) return null;
  const parts = match[1].split(".");
  const major = Number(parts[0]);
  const minorStr = (parts[1] ?? "").padEnd(2, "0").slice(0, 2);
  const minor = Number(minorStr);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  const total = major * 100 + minor;
  return total >= 1 ? total : null;
}

function isPhotoAttachmentItem(item) {
  if (!item) return false;
  if (typeof item === "string") {
    const trimmed = item.trim();
    if (!trimmed || /^(?:none|null|false|no|n\/a)$/i.test(trimmed)) return false;
    return URL_RE.test(trimmed) || IMAGE_EXT_RE.test(trimmed);
  }
  if (typeof item === "object") {
    const mime = String(item.content_type ?? item.mime_type ?? item.mime ?? item.media_type ?? "").toLowerCase();
    const kind = String(item.type ?? item.kind ?? "").toLowerCase();
    const url = String(item.url ?? item.href ?? item.src ?? item.file_url ?? "").trim();
    const name = String(item.filename ?? item.name ?? item.file_name ?? "").trim();
    if (mime.startsWith("image/")) return true;
    if (kind === "image" || kind === "photo") return true;
    if (url && (URL_RE.test(url) || IMAGE_EXT_RE.test(url))) return true;
    if (name && IMAGE_EXT_RE.test(name)) return true;
  }
  return false;
}

function checkPhotoContainer(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const key of ["attachments", "photos", "images", "media", "evidence"]) {
    const arr = obj[key];
    if (Array.isArray(arr) && arr.some(isPhotoAttachmentItem)) {
      return true;
    }
    if (typeof arr === "string" && isPhotoAttachmentItem(arr)) {
      return true;
    }
  }
  for (const key of ["photo_url", "image_url", "photo_attachment", "photo", "image"]) {
    if (key in obj && isPhotoAttachmentItem(obj[key])) {
      return true;
    }
  }
  for (const key of ["has_photo", "photo_attached", "photo_verified", "photo_proof", "has_photo_proof"]) {
    if (obj[key] === true) return true;
  }
  return false;
}

export function hasVerifiablePhotoEvidence(ticket) {
  if (!ticket || typeof ticket !== "object") return false;
  if (checkPhotoContainer(ticket)) return true;
  if (ticket.metadata && checkPhotoContainer(ticket.metadata)) return true;
  if (ticket.meta && checkPhotoContainer(ticket.meta)) return true;
  return false;
}

export function getOrderRestrictionFlags(order) {
  const isTrue = (v) => v === true || String(v ?? "").toLowerCase() === "true";
  const finalSale = isTrue(order?.final_sale ?? order?.finalSale);
  const giftCard = isTrue(order?.gift_card ?? order?.giftCard);
  const flags = [];
  if (finalSale) flags.push("final_sale");
  if (giftCard) flags.push("gift_card");
  return { finalSale, giftCard, restricted: flags.length > 0, flags };
}

function findPositiveMinor(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    if (key in obj) {
      const val = parseAmount(obj[key]);
      if (val !== null && val >= 1) return val;
    }
  }
  return null;
}

function extractMealCount(order, subscription) {
  const explicitKeys = ["meal_count", "meals_count", "num_meals", "meals_per_box", "box_size", "item_count", "num_items", "servings", "portions", "quantity"];
  for (const src of [order, subscription]) {
    if (!src || typeof src !== "object") continue;
    for (const key of explicitKeys) {
      const val = parseAmount(src[key]);
      if (val !== null && val >= 1) return val;
    }
    if (typeof src.meals === "number" || (typeof src.meals === "string" && /^\d+$/.test(src.meals.trim()))) {
      const val = parseAmount(src.meals);
      if (val !== null && val >= 1) return val;
    }
  }
  for (const list of [order?.items, order?.line_items, order?.meals]) {
    if (Array.isArray(list) && list.length > 0) {
      const summed = list.reduce((acc, item) => {
        const qty = item && typeof item === "object" ? parseAmount(item.quantity ?? item.qty) : null;
        return acc + (qty && qty >= 1 ? qty : 1);
      }, 0);
      if (summed >= 1) return summed;
    }
  }
  if (Array.isArray(subscription?.meals) && subscription.meals.length > 0) {
    return subscription.meals.length;
  }
  return null;
}

export function calculateMealPriceMinorUnits(order, subscription, rawText = "", affectedCount = 1) {
  const count = Math.max(1, Math.trunc(affectedCount || 1));
  const normText = normalizeText(rawText);
  const perMealKeys = ["meal_price", "price_per_meal", "per_meal_price", "unit_price", "item_price"];

  // 1. Line-item explicit pricing matching a named meal or uniform per-meal pricing
  const items = Array.isArray(order?.items)
    ? order.items
    : Array.isArray(order?.line_items)
      ? order.line_items
      : Array.isArray(order?.meals)
        ? order.meals
        : [];
  const pricedItems = items
    .filter((it) => it && typeof it === "object")
    .map((it) => ({
      name: normalizeText(it.name ?? it.title ?? it.meal ?? it.id ?? ""),
      unit: findPositiveMinor(it, ["unit_price", "meal_price", "price", "amount"]),
    }))
    .filter((it) => it.unit !== null);

  if (pricedItems.length > 0) {
    const named = pricedItems
      .filter((it) => it.name && it.name.length >= 3 && normText.includes(it.name))
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (named) {
      return {
        unitAmount: named.unit,
        amount: named.unit * count,
        mealCount: count,
        derivedByDivision: false,
        ambiguous: false,
        ambiguityReasons: [],
      };
    }
    const distinctPrices = new Set(pricedItems.map((it) => it.unit));
    if (distinctPrices.size === 1) {
      const unit = pricedItems[0].unit;
      return {
        unitAmount: unit,
        amount: unit * count,
        mealCount: count,
        derivedByDivision: false,
        ambiguous: false,
        ambiguityReasons: [],
      };
    }
  }

  // 2. Explicit per-meal price on order or subscription
  const explicitUnit = findPositiveMinor(order, perMealKeys) ?? findPositiveMinor(subscription, perMealKeys);
  if (explicitUnit !== null) {
    return {
      unitAmount: explicitUnit,
      amount: explicitUnit * count,
      mealCount: count,
      derivedByDivision: false,
      ambiguous: false,
      ambiguityReasons: [],
    };
  }

  // 3. Conservative integer floor division: floor(order.total / meal_count) (BR-12, C-2)
  const total = findPositiveMinor(order, ["total", "total_minor", "total_cents", "total_pence", "order_total", "total_amount", "amount_minor", "amount", "paid"]);
  const mealCount = extractMealCount(order, subscription);
  if (total === null || mealCount === null || mealCount < 1) {
    return {
      unitAmount: null,
      amount: null,
      mealCount: mealCount ?? null,
      derivedByDivision: false,
      ambiguous: true,
      ambiguityReasons: ["missing order total or meal_count for single-meal price derivation"],
    };
  }

  const unitAmount = Math.floor(total / mealCount);
  if (unitAmount < 1) {
    return {
      unitAmount: null,
      amount: null,
      mealCount,
      derivedByDivision: true,
      ambiguous: true,
      ambiguityReasons: ["derived per-meal price is less than 1 minor unit"],
    };
  }

  const ambiguityReasons = ["no explicit per-meal pricing; derived via floor(order.total / meal_count)"];
  if (total % mealCount !== 0) {
    ambiguityReasons.push(`non-zero remainder (${total % mealCount} minor units)`);
  }
  const discount = parseAmount(order?.discount ?? order?.discount_amount ?? order?.discounts);
  if (discount !== null && discount > 0) {
    ambiguityReasons.push(`order includes discount (${discount} minor units)`);
  }
  const fee = parseAmount(order?.delivery_fee ?? order?.shipping_fee ?? order?.shipping ?? order?.fee ?? order?.fees);
  if (fee !== null && fee > 0) {
    ambiguityReasons.push(`order includes delivery/fee (${fee} minor units)`);
  }

  return {
    unitAmount,
    amount: unitAmount * count,
    mealCount,
    total,
    derivedByDivision: true,
    ambiguous: true,
    ambiguityReasons,
  };
}
