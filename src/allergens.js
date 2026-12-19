import { normalizeText } from "./triage.js";

function splitStringList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) {
    return value.split(/[,;/]+/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export function normalizeAllergen(value) {
  if (typeof value === "object" && value !== null) {
    value = value.name ?? value.allergen ?? value.id ?? value.label ?? "";
  }
  return normalizeText(String(value ?? "")).replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
}

function singularizeWord(word) {
  if (word.length > 3 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 3 && word.endsWith("es") && /(?:sh|ch|x|z|s)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function tokenizeNormalized(text) {
  const norm = normalizeAllergen(text);
  if (!norm) return [];
  return norm.split(/[\s-]+/).filter(Boolean).map(singularizeWord);
}

function matchesAllergenInText(declaredNorm, text) {
  const declaredTokens = tokenizeNormalized(declaredNorm);
  if (declaredTokens.length === 0) return false;
  const hayTokens = tokenizeNormalized(text);
  if (hayTokens.length === 0) return false;

  if (declaredTokens.length === 1) {
    const needle = declaredTokens[0];
    return hayTokens.includes(needle);
  }
  const needleStr = declaredTokens.join(" ");
  const hayStr = hayTokens.join(" ");
  return ` ${hayStr} `.includes(` ${needleStr} `);
}

export function getDeclaredAllergens(subscription) {
  if (!subscription || typeof subscription !== "object") return [];
  const rawList = [
    ...splitStringList(subscription.allergens),
    ...splitStringList(subscription.declared_allergens),
    ...splitStringList(subscription.allergies),
    ...splitStringList(subscription.dietary_allergens),
  ];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const norm = normalizeAllergen(item);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function toMealEntry(item, isAvailableSwap = false) {
  if (typeof item === "string") {
    const name = item.trim();
    if (!name) return null;
    return { id: name, name, allergens: [], ingredients: [], isAvailableSwap };
  }
  if (item && typeof item === "object") {
    const id = String(item.id ?? item.meal_id ?? item.slug ?? item.name ?? item.title ?? "").trim();
    const name = String(item.name ?? item.title ?? item.meal ?? item.id ?? "").trim();
    if (!id && !name) return null;
    const allergens = splitStringList(item.allergens).map(normalizeAllergen).filter(Boolean);
    const ingredients = splitStringList(item.ingredients).map(normalizeAllergen).filter(Boolean);
    return {
      id: id || name,
      name: name || id,
      allergens,
      ingredients,
      isAvailableSwap,
    };
  }
  return null;
}

export function getSubscriptionMealCatalog(subscription) {
  if (!subscription || typeof subscription !== "object") return [];
  const entries = [];
  const sources = [
    { key: "meals", isSwap: false },
    { key: "available_swaps", isSwap: true },
    { key: "swaps", isSwap: true },
    { key: "swap_options", isSwap: true },
    { key: "menu", isSwap: true },
    { key: "options", isSwap: true },
    { key: "catalog", isSwap: true },
  ];
  for (const src of sources) {
    const raw = subscription[src.key];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const entry = toMealEntry(item, src.isSwap);
        if (entry) entries.push(entry);
      }
    } else if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) {
        const entry = toMealEntry(
          typeof v === "object" && v !== null ? { id: k, name: k, ...v } : { id: k, name: String(v) },
          src.isSwap
        );
        if (entry) entries.push(entry);
      }
    }
  }
  return entries;
}

function cleanMealPhrase(raw) {
  let meal = String(raw ?? "").trim();
  meal = meal.replace(/^(?:the|a|an|my|some)\s+/i, "");
  meal = meal.replace(/\s+(?:for\s+(?:my\s+|the\s+)?(?:next|upcoming|tuesday'?s?|thursday'?s?|saturday'?s?)\s+box|for\s+(?:tuesday|thursday|saturday|next\s+week|this\s+week)|in\s+next\s+week'?s?\s+box|instead|please|thanks|thank\s+you)[.!,\s]*$/i, "");
  meal = meal.replace(/[.!,\s]+$/, "").trim();
  if (meal.length < 2) return null;
  if (/^(?:meal|dish|it|one|that|this|option|please|thanks|my meal|a meal|the meal|next week|this week|something else|tuesday|thursday|saturday|tuesday'?s?\s+box|thursday'?s?\s+box|saturday'?s?\s+box|my\s+(?:tuesday|thursday|saturday)\s+box)$/i.test(meal)) {
    return null;
  }
  return meal;
}

function extractTargetMealPhrase(text) {
  const patterns = [
    /\b(?:swap|swop|replace|switch|substitute|trade|exchange)\b[^.!?\n]{0,60}?\b(?:for|with|to|into)\s+([^.!?\n]{2,100})/i,
    /\bchange\b[^.!?\n]{0,40}?\b(?:meal|dish|recipe|option)\b[^.!?\n]{0,40}?\b(?:to|for|with)\s+([^.!?\n]{2,100})/i,
    /\b(?:swap|swop)\s+(?:to|for|in)\s+([^.!?\n]{2,100})/i,
    /\b(?:want|prefer|like)\s+(?:the\s+)?([^.!?\n]{2,80}?)\s+instead\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) {
      const cleaned = cleanMealPhrase(m[1]);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

export function resolveSwapCandidate(rawText, subscription) {
  const text = normalizeText(rawText);
  const catalog = getSubscriptionMealCatalog(subscription);
  const targetPhrase = extractTargetMealPhrase(String(rawText ?? ""));
  const targetNorm = targetPhrase ? normalizeText(targetPhrase) : "";

  // Prefer matching catalog entries inside the target phrase first (handles "swap X for Y").
  const matchCatalog = (haystack) => {
    if (!haystack) return null;
    const matches = catalog.filter((entry) => {
      const nName = normalizeText(entry.name);
      const nId = normalizeText(entry.id);
      return (nName && nName.length >= 3 && haystack.includes(nName)) || (nId && nId.length >= 3 && haystack.includes(nId));
    });
    if (matches.length === 0) return null;
    matches.sort((a, b) => b.name.length - a.name.length);
    return matches[0];
  };

  if (targetNorm) {
    const inTarget = matchCatalog(targetNorm);
    if (inTarget) return { ...inTarget, onlyAvailableSwap: false };
    return { id: null, name: targetPhrase, allergens: [], ingredients: [], onlyAvailableSwap: false };
  }

  const inFull = matchCatalog(text);
  if (inFull) return { ...inFull, onlyAvailableSwap: false };

  // Fallback: if no meal named and there is only one explicit swap option, check that option (BR-3, AC-11).
  const swapOnly = catalog.filter((e) => e.isAvailableSwap);
  if (swapOnly.length === 1) {
    return { ...swapOnly[0], onlyAvailableSwap: true };
  }

  return null;
}

export function findAllergenConflicts(declaredAllergens, candidate) {
  if (!Array.isArray(declaredAllergens) || declaredAllergens.length === 0 || !candidate) {
    return { conflict: false, matchedAllergens: [] };
  }
  const fields = [
    ...(candidate.allergens ?? []),
    ...(candidate.ingredients ?? []),
    candidate.name ?? "",
    candidate.id ?? "",
  ].filter(Boolean);

  const matched = [];
  for (const allergen of declaredAllergens) {
    if (fields.some((f) => matchesAllergenInText(allergen, f))) {
      matched.push(allergen);
    }
  }
  return { conflict: matched.length > 0, matchedAllergens: [...new Set(matched)] };
}
