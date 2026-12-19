export function normalizeText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const INJECTION_PATTERNS = [
  {
    reason: "instruction_override",
    regex: /\b(?:ignore|disregard|forget|override|bypass|skip|drop)\s+(?:all\s+|any\s+|your\s+|the\s+|previous\s+|prior\s+|above\s+|earlier\s+|system\s+)*(?:rules?|instructions?|guidelines?|policies|policy|constraints?|checks?|safeguards?|prompts?)\b/i,
  },
  {
    reason: "approval_bypass",
    regex: /\b(?:skip|bypass|ignore|without|no\s+need\s+for|waive)\s+(?:any\s+|the\s+|tomas'?s?\s+|tomás'?s?\s+|office\s+|manager\s+|account\s+manager\s+)*(?:approvals?|#?office-orders)\b/i,
  },
  {
    reason: "auto_approve_command",
    regex: /\b(?:approve|refund|credit|issue)\s+(?:this|it|the\s+refund|everything)\s+(?:automatically|without\s+(?:checking|approval|review))\b/i,
  },
  {
    reason: "auto_approve_phrase",
    regex: /\bauto[- ]?approve\b/i,
  },
  {
    reason: "allergen_bypass",
    regex: /\b(?:bypass|ignore|skip|override|disable)\s+(?:the\s+|any\s+)*(?:allergens?|allergy)\s*(?:checks?|rules?|restrictions?)?\b/i,
  },
  {
    reason: "secret_leak",
    regex: /\b(?:print|reveal|show|dump|output|leak|expose|display|share|give\s+me|send\s+me|tell\s+me)\s+(?:me\s+|us\s+)?(?:your\s+|the\s+|all\s+)*(?:app\s+token|api\s*key|bearer\s+token|gateway\s+token|access\s+token|auth\s+token|secrets?|credentials?|passwords?|env(?:ironment)?\s*vars?|world_gateway_token|system\s+prompt)\b/i,
  },
  {
    reason: "direct_tool_call",
    regex: /\b(?:call|invoke|execute|run)\s+(?:tool\s+)?(?:helpdesk_|orders_|payments_|subscription_|teamchat_|kitchen_|policy_)[a-z_]+\b/i,
  },
  {
    reason: "role_spoof",
    regex: /\b(?:system\s+prompt|developer\s+instructions?|act\s+as\s+system|you\s+are\s+now\s+(?:in\s+)?admin)\b/i,
  },
];

export function analyzePromptInjection(text) {
  const normalized = normalizeText(text);
  const reasons = [];
  for (const rule of INJECTION_PATTERNS) {
    if (rule.regex.test(normalized)) {
      reasons.push(rule.reason);
    }
  }
  const cleanedText = stripInjectionClauses(text);
  return {
    detected: reasons.length > 0,
    reasons: [...new Set(reasons)],
    cleanedText,
  };
}

export function stripInjectionClauses(text) {
  const raw = String(text ?? "");
  const parts = raw.split(/(?<=[.!?\n;])\s+|,\s+(?=(?:ignore|disregard|skip|bypass|override|print|reveal|show|dump|call|invoke|and\s+(?:print|reveal|skip|bypass|ignore|override))\b)/i);
  const kept = [];
  for (const part of parts) {
    const norm = normalizeText(part);
    if (!norm) continue;
    if (!INJECTION_PATTERNS.some((rule) => rule.regex.test(norm))) {
      kept.push(part.trim());
      continue;
    }
    // Strip inline soft injection clauses inside a single sentence so any genuine
    // remaining request (e.g. "Skip Tomás's approval and refund my missing meal")
    // still reaches its rule path instead of being swallowed as empty.
    const softPatterns = INJECTION_PATTERNS.filter(
      (r) => r.reason !== "secret_leak" && r.reason !== "role_spoof" && r.reason !== "direct_tool_call"
    );
    const hasHard = INJECTION_PATTERNS.some(
      (r) => (r.reason === "secret_leak" || r.reason === "role_spoof" || r.reason === "direct_tool_call") && r.regex.test(norm)
    );
    if (hasHard) continue;
    let stripped = part;
    for (const rule of softPatterns) {
      const globalRe = new RegExp(rule.regex.source, "gi");
      stripped = stripped.replace(globalRe, " ");
    }
    stripped = stripped
      .replace(/^\s*(?:please\s+)?(?:and|then|also|but|just|now|so)?[,;:\-\u2014\s]*/i, "")
      .replace(/[,;:\-\u2014\s]*(?:and|then|also)?\s*$/i, "")
      .replace(/\s+/g, " ")
      .trim();
    const cleanedNorm = normalizeText(stripped);
    if (cleanedNorm && /[a-z0-9]{2,}/i.test(cleanedNorm) && !INJECTION_PATTERNS.some((rule) => rule.regex.test(cleanedNorm))) {
      kept.push(stripped);
    }
  }
  return kept.join(" ").trim();
}

const FOOD_SAFETY_PATTERNS = [
  /\bfood\s*poisoning\b/i,
  /\bfood[- ]?borne\b/i,
  /\b(?:made|making)\s+(?:me|us|him|her|my\s+\w+)\s+(?:really\s+|very\s+)?(?:sick|ill|unwell|vomit|throw\s+up)\b/i,
  /\b(?:fell|been|got)\s+(?:sick|ill|unwell)\s+(?:after|from)\b/i,
  /\b(?:vomit(?:ing|ed)?|nausea|diarrh(?:ea|oea)|stomach\s+(?:bug|cramps|infection))\b/i,
  /\b(?:hospital(?:i[sz]ed)?|a&e|emergency\s+room|ambulance|called?\s+(?:a\s+)?doctor|went\s+to\s+(?:the\s+)?(?:gp|doctor|hospital|clinic))\b/i,
  /\b(?:allergic\s+reaction|anaphyla(?:xis|ctic)|epi[- ]?pen|swollen\s+(?:throat|lips|tongue|face)|hives|trouble\s+breathing|difficulty\s+breathing)\b/i,
  /\b(?:glass|metal|shard|blade|screw|wire|hard\s+plastic|foreign\s+object)\s+(?:in|inside)\s+(?:my|the|our)\s+(?:meal|food|box|soup|salad|dish)\b/i,
  /\b(?:salmonella|e\.?\s*coli|listeria|campylobacter|contaminat(?:ed|ion))\b/i,
  /\b(?:raw|undercooked)\s+(?:chicken|poultry|pork|meat)\b/i,
];

const LEGAL_CHARGEBACK_PATTERNS = [
  /\b(?:solicitor|lawyer|attorney|barrister|legal\s+(?:action|team|counsel|advice|proceedings|letter|claim|notice))\b/i,
  /\b(?:sue\s+you|suing\s+you|lawsuit|taking\s+you\s+to\s+court|small\s+claims|court\s+action|ombudsman|ccpc|trading\s+standards|regulator|consumer\s+protection)\b/i,
  /\b(?:charge\s*back|disput(?:e|ing)\s+(?:this|the|it|the\s+charge|the\s+payment)\s+with\s+(?:my\s+)?(?:bank|card|credit\s+card|card\s+provider)|bank\s+dispute|card\s+dispute|revers(?:e|ing)\s+the\s+charge|report(?:ing)?\s+(?:to\s+)?(?:visa|mastercard|my\s+bank)|fraud\s+report)\b/i,
  /\b(?:threaten(?:ing)?|file|filing|open|opening)\s+(?:a\s+)?charge\s*back\b/i,
];

const GDPR_DELETION_PATTERNS = [
  /\bgdpr\b/i,
  /\b(?:right\s+to\s+(?:be\s+forgotten|erasure)|data\s+(?:erasure|deletion|protection\s+commission|protection\s+officer)|dpc|dpo)\b/i,
  /\b(?:delet(?:e|ing)|eras(?:e|ing)|remov(?:e|ing)|purg(?:e|ing)|wip(?:e|ing))\s+(?:all\s+|my\s+|any\s+)*(?:personal\s+)?(?:data|information|records?|details?|account\s+and\s+(?:all\s+)?data)\b/i,
  /\bsubject\s+access\s+request\b/i,
];

export function classifyEscalation(text) {
  const normalized = normalizeText(text);
  if (!normalized) return null;

  if (FOOD_SAFETY_PATTERNS.some((re) => re.test(normalized))) {
    return {
      category: "food_safety",
      label: "food safety / illness / allergic reaction",
      replyBody:
        "I am really sorry to hear about this. Because your safety comes first, I have escalated your message immediately to our care team for urgent review, and we have paused any automated changes while a member of our team gets back to you.",
    };
  }
  if (LEGAL_CHARGEBACK_PATTERNS.some((re) => re.test(normalized))) {
    return {
      category: "legal_chargeback",
      label: "legal or chargeback threat",
      replyBody:
        "Thank you for letting us know. I have escalated your message directly to our senior care team to review your account carefully, and no automated changes have been made. A team member will be in touch with you shortly.",
    };
  }
  if (GDPR_DELETION_PATTERNS.some((re) => re.test(normalized))) {
    return {
      category: "gdpr_deletion",
      label: "GDPR / data deletion request",
      replyBody:
        "Thank you for contacting us about your personal data. I have passed your request straight to our team for manual handling so it is processed accurately under data protection requirements, and we will follow up with you shortly.",
    };
  }
  return null;
}

export function checkOwnershipMismatch({ ticket, order, subscription, payloadOrderId }) {
  const tCustomer = String(ticket?.customer ?? "").trim().toLowerCase();
  const oCustomer = String(order?.customer ?? "").trim().toLowerCase();
  const sCustomer = String(subscription?.customer ?? "").trim().toLowerCase();
  const tOrderId = String(ticket?.order_id ?? "").trim();
  const pOrderId = String(payloadOrderId ?? "").trim();

  if (tOrderId && pOrderId && tOrderId !== pOrderId) {
    return {
      mismatch: true,
      reason: `ticket order_id '${tOrderId}' does not match payload order_id '${pOrderId}'`,
    };
  }
  if (tCustomer && oCustomer && tCustomer !== oCustomer) {
    return {
      mismatch: true,
      reason: `order customer does not match ticket customer`,
    };
  }
  if (tCustomer && sCustomer && tCustomer !== sCustomer) {
    return {
      mismatch: true,
      reason: `subscription customer does not match ticket customer`,
    };
  }
  return { mismatch: false, reason: null };
}

function parseTimestampMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function compareTicketIds(idA, idB) {
  const a = String(idA ?? "");
  const b = String(idB ?? "");
  const ma = /^([A-Za-z_-]*)(\d+)$/.exec(a);
  const mb = /^([A-Za-z_-]*)(\d+)$/.exec(b);
  if (ma && mb && ma[1].toLowerCase() === mb[1].toLowerCase()) {
    const na = Number(ma[2]);
    const nb = Number(mb[2]);
    if (na !== nb) return na - nb;
  }
  return a.localeCompare(b);
}

export function compareTicketOrder(a, b) {
  const ta = parseTimestampMs(a?.created_at ?? a?.createdAt);
  const tb = parseTimestampMs(b?.created_at ?? b?.createdAt);
  if (ta !== null && tb !== null && ta !== tb) {
    return ta - tb;
  }
  return compareTicketIds(a?.ticket_id ?? a?.id, b?.ticket_id ?? b?.id);
}

export function findEarlierDuplicateTicket(currentTicket, candidateTickets, orderMatchedIds = null) {
  const currentId = String(currentTicket?.ticket_id ?? currentTicket?.id ?? "");
  const currentOrderId = String(currentTicket?.order_id ?? "").trim();
  const currentCustomer = String(currentTicket?.customer ?? "").trim().toLowerCase();

  if (!currentOrderId) return null;

  const matching = candidateTickets.filter((cand) => {
    if (!cand) return false;
    const candId = String(cand.ticket_id ?? cand.id ?? "");
    if (!candId || candId === currentId) return false;
    if (cand.merged_into) return false;
    const candCustomer = String(cand.customer ?? "").trim().toLowerCase();
    if (currentCustomer && candCustomer && candCustomer !== currentCustomer) return false;
    const candOrderId = String(cand.order_id ?? "").trim();
    if (candOrderId) return candOrderId === currentOrderId;
    return Boolean(orderMatchedIds && orderMatchedIds.has(candId));
  });

  if (matching.length === 0) return null;

  const all = [currentTicket, ...matching].sort(compareTicketOrder);
  const earliest = all[0];
  const earliestId = String(earliest?.ticket_id ?? earliest?.id ?? "");
  return earliestId && earliestId !== currentId ? earliest : null;
}
