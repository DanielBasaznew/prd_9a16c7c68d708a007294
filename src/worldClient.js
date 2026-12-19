import * as defaultWorld from "./world.js";

export const READ_TOOLS = Object.freeze([
  "helpdesk_get_ticket",
  "helpdesk_search",
  "kitchen_get_cutoffs",
  "orders_get",
  "orders_get_subscription",
  "orders_search",
  "payments_get",
  "policy_list",
  "policy_read",
  "teamchat_get_approval",
]);

export const MUTATING_TOOLS = Object.freeze([
  "helpdesk_merge",
  "helpdesk_reply",
  "helpdesk_set_status",
  "kitchen_file_packing_report",
  "orders_update_address",
  "payments_issue_credit",
  "payments_refund",
  "subscription_cancel",
  "subscription_pause",
  "subscription_skip",
  "subscription_swap",
  "teamchat_post",
  "teamchat_request_approval",
]);

export const ALLOWED_TOOLS = new Set([...READ_TOOLS, ...MUTATING_TOOLS]);
export const MUTATING_TOOL_SET = new Set(MUTATING_TOOLS);
export const VALID_STATUSES = new Set(["open", "pending", "solved", "closed"]);

const DEFINITIVE_ERROR_CODES = new Set([
  "ticket_merged",
  "exceeds_remaining",
  "channel_unknown",
  "not_found",
  "invalid_argument",
  "invalid_args",
  "bad_request",
  "forbidden",
  "unauthorized",
  "conflict",
  "unknown_tool",
]);

const TRANSIENT_PATTERN =
  /timeout|timed out|etimedout|econnreset|econnrefused|enotfound|network|unavailable|502|503|504|bad_gateway|rate_limit|internal|unknown|abort|fetch failed/i;

export class OutageError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = "OutageError";
    this.code = code;
    this.cause = cause;
  }
}

export function stripChannelPrefix(channel) {
  if (typeof channel !== "string") return "";
  return channel.trim().replace(/^#+/, "");
}

export function redactSecrets(input) {
  let text = typeof input === "string" ? input : String(input ?? "");
  const token = process.env.WORLD_GATEWAY_TOKEN;
  if (token && token.length >= 4) {
    text = text.split(token).join("[REDACTED]");
  }
  return text.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
}

export function isTransientError(err) {
  if (!err) return true;
  if (err instanceof OutageError) return true;
  const code = String(err.code ?? "").toLowerCase();
  if (code && DEFINITIVE_ERROR_CODES.has(code)) return false;
  if (code && TRANSIENT_PATTERN.test(code)) return true;
  const msg = String(err.message ?? "");
  if (TRANSIENT_PATTERN.test(msg)) return true;
  // Errors without a definitive business code from fetch/runtime are treated as transient/unknown.
  return !code;
}

export function normalizeRecord(raw, wrapperKey, textField = "text") {
  if (!raw || typeof raw !== "object") return {};
  const nested =
    wrapperKey && raw[wrapperKey] && typeof raw[wrapperKey] === "object" && !Array.isArray(raw[wrapperKey])
      ? raw[wrapperKey]
      : null;
  const merged = nested ? { ...nested } : {};
  for (const [k, v] of Object.entries(raw)) {
    if (nested && k === wrapperKey) continue;
    const isBlankTop = v === undefined || v === null || (typeof v === "string" && v.trim() === "");
    const hasNestedVal = nested && nested[k] !== undefined && nested[k] !== null && (typeof nested[k] !== "string" || nested[k].trim() !== "");
    if (isBlankTop && hasNestedVal) continue;
    merged[k] = v;
  }
  if (textField && nested) {
    const topText = typeof raw[textField] === "string" ? raw[textField].trim() : "";
    const nestedText = typeof nested[textField] === "string" ? nested[textField].trim() : "";
    merged[textField] = topText || nestedText || "";
  }
  return merged;
}

export function parseAmount(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return null;
}

function mapIdItem(item) {
  if (typeof item === "string" || typeof item === "number") return String(item).trim();
  if (item && typeof item === "object") {
    const id = item.id ?? item.ticket_id ?? item.ticketId ?? item.order_id ?? item.orderId;
    return id !== undefined && id !== null ? String(id).trim() : "";
  }
  return "";
}

export function extractIdList(raw, keyCandidates = ["ids", "tickets", "orders", "results", "items"]) {
  if (Array.isArray(raw)) {
    return raw.map(mapIdItem).filter(Boolean);
  }
  if (!raw || typeof raw !== "object") return [];
  for (const key of keyCandidates) {
    if (Array.isArray(raw[key])) {
      return raw[key].map(mapIdItem).filter(Boolean);
    }
  }
  for (const wrapKey of ["result", "data"]) {
    if (raw[wrapKey] && typeof raw[wrapKey] === "object") {
      const nested = extractIdList(raw[wrapKey], keyCandidates);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

function validateCall(tool, args, facts) {
  if (!ALLOWED_TOOLS.has(tool)) {
    const err = new Error(`Tool '${tool}' is not in the 23 declared service tools`);
    err.code = "unknown_tool";
    throw err;
  }
  const cleanArgs = { ...(args ?? {}) };
  if ("idempotency_key" in cleanArgs) {
    delete cleanArgs.idempotency_key;
  }
  if (tool === "teamchat_post" || tool === "teamchat_request_approval") {
    if (typeof cleanArgs.channel === "string") {
      cleanArgs.channel = stripChannelPrefix(cleanArgs.channel);
    }
  }
  if (tool === "helpdesk_set_status") {
    if (!VALID_STATUSES.has(cleanArgs.status)) {
      const err = new Error(`Invalid ticket status '${cleanArgs.status}'`);
      err.code = "invalid_argument";
      throw err;
    }
  }
  if (MUTATING_TOOL_SET.has(tool)) {
    if (!Array.isArray(facts) || facts.length === 0) {
      const err = new Error(`State-changing tool '${tool}' requires deterministic facts`);
      err.code = "invalid_argument";
      throw err;
    }
  }
  return cleanArgs;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createWorldClient(options = {}) {
  const rawCallTool = options.callTool ?? defaultWorld.callTool;
  const rawListTools = options.listTools ?? defaultWorld.listTools;
  const maxRetries = options.maxRetries ?? 2;
  const retryDelayMs = options.retryDelayMs ?? 15;

  async function listTools() {
    const tools = await rawListTools();
    return Array.isArray(tools) ? tools.filter((t) => ALLOWED_TOOLS.has(t?.name)) : [];
  }

  async function callTool(tool, args = {}, facts = undefined) {
    const cleanArgs = validateCall(tool, args, facts);
    const callFacts = MUTATING_TOOL_SET.has(tool) ? facts.map((v) => String(v)) : undefined;

    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await rawCallTool(tool, cleanArgs, callFacts);
      } catch (err) {
        lastErr = err;
        if (!isTransientError(err)) {
          throw err;
        }
        if (attempt < maxRetries && retryDelayMs > 0) {
          await sleep(retryDelayMs * (attempt + 1));
        }
      }
    }
    const safeMsg = redactSecrets(lastErr?.message ?? "downstream service unavailable");
    throw new OutageError(lastErr?.code ?? "service_unavailable", `${tool}: ${safeMsg}`, lastErr);
  }

  return {
    listTools,
    callTool,
    getTicket: (ticketId) => callTool("helpdesk_get_ticket", { ticket_id: ticketId }),
    searchTickets: (query) => callTool("helpdesk_search", { query }),
    mergeTicket: (ticketId, intoTicketId, facts) =>
      callTool("helpdesk_merge", { ticket_id: ticketId, into_ticket_id: intoTicketId }, facts ?? ["helpdesk_merge", ticketId, intoTicketId]),
    replyTicket: (ticketId, text, facts) =>
      callTool("helpdesk_reply", { ticket_id: ticketId, text }, facts ?? ["helpdesk_reply", ticketId, text.slice(0, 40)]),
    setTicketStatus: (ticketId, status, facts) =>
      callTool("helpdesk_set_status", { ticket_id: ticketId, status }, facts ?? ["helpdesk_set_status", ticketId, status]),
    getCutoffs: () => callTool("kitchen_get_cutoffs", {}),
    filePackingReport: (week, summary, facts) =>
      callTool("kitchen_file_packing_report", { week, summary }, facts ?? ["kitchen_file_packing_report", week]),
    getOrder: (orderId) => callTool("orders_get", { order_id: orderId }),
    searchOrders: (customer) => callTool("orders_search", { customer }),
    getSubscription: (subscriptionId) => callTool("orders_get_subscription", { subscription_id: subscriptionId }),
    updateOrderAddress: (orderId, address, facts) =>
      callTool("orders_update_address", { order_id: orderId, address }, facts ?? ["orders_update_address", orderId, address.slice(0, 40)]),
    getPayment: (orderId) => callTool("payments_get", { order_id: orderId }),
    issueCredit: (orderId, amount, reason, facts) =>
      callTool("payments_issue_credit", { order_id: orderId, amount, reason }, facts),
    refundPayment: (orderId, amount, reason, facts) =>
      callTool("payments_refund", { order_id: orderId, amount, reason }, facts),
    listPolicies: () => callTool("policy_list", {}),
    readPolicy: (pageId) => callTool("policy_read", { page_id: pageId }),
    cancelSubscription: (subscriptionId, facts) =>
      callTool("subscription_cancel", { subscription_id: subscriptionId }, facts),
    pauseSubscription: (subscriptionId, untilWeek, facts) =>
      callTool("subscription_pause", { subscription_id: subscriptionId, until_week: untilWeek }, facts),
    skipSubscription: (subscriptionId, week, facts) =>
      callTool("subscription_skip", { subscription_id: subscriptionId, week }, facts),
    swapSubscription: (subscriptionId, meal, facts) =>
      callTool("subscription_swap", { subscription_id: subscriptionId, meal }, facts),
    getApproval: (approvalId) => callTool("teamchat_get_approval", { approval_id: approvalId }),
    postTeamChat: (channel, text, facts) =>
      callTool("teamchat_post", { channel: stripChannelPrefix(channel), text }, facts),
    requestApproval: (channel, subject, amount, reason, facts) =>
      callTool("teamchat_request_approval", { channel: stripChannelPrefix(channel), subject, amount, reason }, facts),
  };
}
