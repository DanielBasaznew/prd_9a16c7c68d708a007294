import { normalizeText } from "./triage.js";

function splitStringList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) {
    return value.split(/[,;/]+/).map((s) => s.trim()).filter(Boolean);
  }
  if (value && typeof value === "object") {
    return Object.entries(value)
      .filter(([, v]) => Boolean(v))
      .map(([k]) => k);
  }
  return [];
}

const ALLERGEN_SYNONYMS = Object.freeze({
  nut: ["peanut", "almond", "cashew", "walnut", "hazelnut", "pecan", "pistachio", "macadamia", "brazil"],
  "tree nut": ["almond", "cashew", "walnut", "hazelnut", "pecan", "pistachio", "macadamia", "brazil"],
  peanut: ["peanut", "groundnut"],
  dairy: ["milk", "milky", "cheese", "cheesy", "cream", "creamy", "butter", "buttery", "yogurt", "yoghurt", "lactose", "whey", "casein", "mozzarella", "parmesan", "cheddar", "feta", "ricotta"],
  milk: ["dairy", "milky", "lactose", "whey", "casein", "cheese", "cheesy", "cream", "creamy", "butter", "buttery", "yogurt", "yoghurt"],
  gluten: ["wheat", "barley", "rye", "spelt"],
  wheat: ["gluten"],
  shellfish: ["prawn", "shrimp", "crab", "lobster", "mussel", "oyster", "scallop", "clam", "crustacean"],
  crustacean: ["shellfish", "prawn", "shrimp", "crab", "lobster"],
  soy: ["soya", "soybean", "tofu", "edamame", "miso", "tamari"],
  soya: ["soy", "soybean", "tofu", "edamame", "miso", "tamari"],
  sesame: ["tahini"],
  fish: ["salmon", "cod", "tuna", "haddock", "mackerel", "trout", "sardine", "anchovy"],
  egg: ["mayonnaise", "omelette", "omelet"],
});

const TOKEN_STOPWORDS = new Set([
  "the", "a", "an", "my", "our", "your", "of", "for", "to", "in", "on", "with", "and", "or",
  "meal", "dish", "recipe", "option", "swap", "box", "next", "this", "week", "tuesday", "thursday", "saturday",
  "available", "only", "please", "thanks", "instead", "different", "another", "other", "one", "item",
]);

function stripFreeClaims(text) {
  return String(text ?? "").replace(/\b[a-z]+[- ]free\b/gi, " ");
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

function matchesAllergenInText(declaredNorm, text, allowFreeStrip = false) {
  const declaredTokens = tokenizeNormalized(declaredNorm);
  if (declaredTokens.length === 0) return false;
  const hayRaw = allowFreeStrip ? stripFreeClaims(text) : text;
  const hayTokens = tokenizeNormalized(hayRaw);
  if (hayTokens.length === 0) return false;

  const declaredStr = declaredTokens.join(" ");
  if (declaredTokens.length === 1) {
    const needle = declaredTokens[0];
    if (hayTokens.includes(needle)) return true;
  } else {
    const hayStr = hayTokens.join(" ");
    if (` ${hayStr} `.includes(` ${declaredStr} `)) return true;
  }

  const synonyms = ALLERGEN_SYNONYMS[declaredStr] ?? [];
  return synonyms.some((syn) => hayTokens.includes(singularizeWord(syn)));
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
    return { id: name, name, allergens: [], ingredients: [], notes: [], isAvailableSwap };
  }
  if (item && typeof item === "object") {
    const id = String(item.id ?? item.meal_id ?? item.slug ?? item.name ?? item.title ?? "").trim();
    const name = String(item.name ?? item.title ?? item.meal ?? item.id ?? "").trim();
    if (!id && !name) return null;
    const allergens = [
      ...splitStringList(item.allergens),
      ...splitStringList(item.allergen_list),
      ...splitStringList(item.may_contain),
      ...splitStringList(item.contains),
      ...splitStringList(item.traces),
    ].map(normalizeAllergen).filter(Boolean);
    const ingredients = splitStringList(item.ingredients).map(normalizeAllergen).filter(Boolean);
    const notes = [item.allergen_info, item.description, item.notes]
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => v.trim());
    return {
      id: id || name,
      name: name || id,
      allergens: [...new Set(allergens)],
      ingredients,
      notes,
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
    { key: "swap_meals", isSwap: true },
    { key: "available_meals", isSwap: true },
    { key: "alternatives", isSwap: true },
    { key: "replacement_options", isSwap: true },
    { key: "menu", isSwap: true },
    { key: "options", isSwap: true },
    { key: "catalog", isSwap: true },
    { key: "next_meals", isSwap: false },
    { key: "next_box", isSwap: false },
    { key: "recipes", isSwap: true },
    { key: "dishes", isSwap: true },
    { key: "items", isSwap: false },
    { key: "next_swap", isSwap: true },
    { key: "swap_option", isSwap: true },
    { key: "available_swap", isSwap: true },
  ];
  for (const src of sources) {
    const raw = subscription[src.key];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const entry = toMealEntry(item, src.isSwap);
        if (entry) entries.push(entry);
      }
    } else if (raw && typeof raw === "object") {
      if ("name" in raw || "title" in raw || "meal" in raw || "allergens" in raw || "ingredients" in raw) {
        const entry = toMealEntry(raw, src.isSwap);
        if (entry) entries.push(entry);
      } else {
        for (const [k, v] of Object.entries(raw)) {
          const entry = toMealEntry(
            typeof v === "object" && v !== null ? { id: k, name: k, ...v } : { id: k, name: String(v) },
            src.isSwap
          );
          if (entry) entries.push(entry);
        }
      }
    }
  }
  return entries;
}

const GENERIC_MEAL_PHRASE =
  /^(?:meal|dish|it|one|that|this|option|please|thanks|my meal|a meal|the meal|box|my box|the box|this box|next box|the next box|my next box|next week|this week|next week'?s?\s+box|this week'?s?\s+box|something else|something new|something different|another|another (?:one|meal|dish|option)|different (?:one|meal|dish|option)|other (?:one|meal|dish|option)|only (?:available )?(?:swap|option|meal|dish|one|alternative)|available (?:swap|option|meal|dish)|next (?:available )?(?:swap|option|meal|dish)|swap|swap option|swap meal|alternative|replacement|whatever(?: is available| you have)?|anything else|[a-z]+[- ]free (?:meal|dish|option|alternative|swap|one)|tuesday|thursday|saturday|tuesday'?s?\s+box|thursday'?s?\s+box|saturday'?s?\s+box|my\s+(?:tuesday|thursday|saturday)\s+box)$/i;

function cleanMealPhrase(raw) {
  let meal = String(raw ?? "").trim();
  meal = meal.replace(/^(?:the|a|an|my|some)\s+/i, "");
  meal = meal.replace(/\s+(?:for\s+(?:my\s+|the\s+)?(?:next|upcoming|tuesday'?s?|thursday'?s?|saturday'?s?)\s+box|for\s+(?:tuesday|thursday|saturday|next\s+week|this\s+week)|in\s+(?:my\s+|the\s+)?(?:next\s+week'?s?\s+|next\s+|upcoming\s+)?box|into\s+(?:my\s+|the\s+)?(?:next\s+week'?s?\s+|next\s+|upcoming\s+)?box|instead|please|thanks|thank\s+you)[.!,\s]*$/i, "");
  meal = meal.replace(/[.!,\s]+$/, "").trim();
  if (meal.length < 2) return null;
  if (GENERIC_MEAL_PHRASE.test(meal)) {
    return null;
  }
  return meal;
}

function extractTargetMealPhrase(text) {
  const patterns = [
    /\b(?:swap|swop|replace|switch|substitute|trade|exchange)\b[^.!?\n]{0,60}?\b(?:for|with|to|into)\s+([^.!?\n]{2,100})/i,
    /\bchange\b[^.!?\n]{0,40}?\b(?:meal|dish|recipe|option)\b[^.!?\n]{0,40}?\b(?:to|for|with)\s+([^.!?\n]{2,100})/i,
    /\b(?:swap|swop|switch)\s+(?:to|for|in|into|:)\s*([^.!?\n]{2,100})/i,
    /\b(?:want|prefer|like|have|get|take)\s+(?:the\s+)?([^.!?\n]{2,80}?)\s+instead\b/i,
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

  const matchCatalog = (haystack) => {
    if (!haystack) return null;
    const direct = catalog.filter((entry) => {
      const nName = normalizeText(entry.name);
      const nId = normalizeText(entry.id);
      return (nName && nName.length >= 3 && haystack.includes(nName)) || (nId && nId.length >= 3 && haystack.includes(nId));
    });
    if (direct.length > 0) {
      direct.sort((a, b) => b.name.length - a.name.length);
      return direct[0];
    }

    // Token-overlap fallback for abbreviated meal references (e.g. "satay curry" -> "Thai Peanut Satay Curry").
    const hayTokens = new Set(tokenizeNormalized(haystack).filter((t) => t.length >= 3 && !TOKEN_STOPWORDS.has(t)));
    if (hayTokens.size === 0) return null;
    const scored = catalog
      .map((entry) => {
        const entryTokens = tokenizeNormalized(entry.name).filter((t) => t.length >= 3 && !TOKEN_STOPWORDS.has(t));
        const matched = entryTokens.filter((t) => hayTokens.has(t));
        return { entry, score: matched.length, ratio: entryTokens.length > 0 ? matched.length / entryTokens.length : 0 };
      })
      .filter((s) => s.score >= 2 || (s.score === 1 && s.ratio === 1) || (s.score === 1 && s.entry.isAvailableSwap));
    if (scored.length === 1) return scored[0].entry;
    if (scored.length > 1) {
      scored.sort((a, b) => b.score - a.score || b.ratio - a.ratio);
      if (scored[0].score > scored[1].score || scored[0].ratio > scored[1].ratio) {
        return scored[0].entry;
      }
    }
    return null;
  };

  if (targetNorm) {
    const inTarget = matchCatalog(targetNorm);
    if (inTarget) return { ...inTarget, onlyAvailableSwap: false };
    return { id: null, name: targetPhrase, allergens: [], ingredients: [], notes: [], onlyAvailableSwap: false };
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
  const strictFields = [
    ...(candidate.allergens ?? []),
    ...(candidate.ingredients ?? []),
  ].filter(Boolean);
  const textFields = [
    candidate.name ?? "",
    candidate.id ?? "",
    ...(candidate.notes ?? []),
  ].filter(Boolean);

  const matched = [];
  for (const allergen of declaredAllergens) {
    if (
      strictFields.some((f) => matchesAllergenInText(allergen, f, false)) ||
      textFields.some((f) => matchesAllergenInText(allergen, f, true))
    ) {
      matched.push(allergen);
    }
  }
  return { conflict: matched.length > 0, matchedAllergens: [...new Set(matched)] };
}
