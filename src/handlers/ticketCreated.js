import { formatReply, formatSummary } from "../helpers.js";
import {
  analyzePromptInjection,
  checkOwnershipMismatch,
  classifyEscalation,
  findEarlierDuplicateTicket,
} from "../triage.js";
import { extractIdList, normalizeRecord, redactSecrets } from "../worldClient.js";

export const ESCALATION_CHANNEL = "ops";

function extractIdField(val) {
  if (typeof val === "string" || typeof val === "number") return String(val).trim();
  if (val && typeof val === "object") {
    return String(val.id ?? val.customer_id ?? val.order_id ?? val.subscription_id ?? "").trim();
  }
  return "";
}

function normalizeTicket(raw, fallbackId) {
  const rec = normalizeRecord(raw, "ticket", "text");
  const ticketId = rec.ticket_id ?? rec.ticketId ?? rec.id ?? fallbackId;
  const customer = extractIdField(rec.customer ?? rec.customer_id ?? rec.customerId);
  const orderId = extractIdField(rec.order_id ?? rec.orderId ?? rec.order);
  const subscriptionId = extractIdField(
    rec.subscription_id ?? rec.subscriptionId ?? rec.sub_id ?? rec.subId ?? rec.subscription_ref ?? rec.subscription
  );
  const text = String(rec.text || rec.message || rec.body || rec.description || "");
  const subject = String(rec.subject ?? "");
  const mergedInto = rec.merged_into ?? rec.mergedInto ?? null;
  const createdAt = rec.created_at ?? rec.createdAt ?? null;
  return {
    ...rec,
    ticket_id: String(ticketId),
    customer,
    order_id: orderId,
    subscription_id: subscriptionId,
    text,
    subject,
    merged_into: mergedInto ? String(mergedInto) : null,
    created_at: createdAt,
  };
}

function normalizeOrder(raw, fallbackId) {
  if (!raw) return null;
  const rec = normalizeRecord(raw, "order", "address");
  const orderId = extractIdField(rec.order_id ?? rec.orderId ?? rec.id ?? fallbackId);
  const customer = extractIdField(rec.customer ?? rec.customer_id ?? rec.customerId);
  const subscriptionId = extractIdField(
    rec.subscription_id ?? rec.subscriptionId ?? rec.sub_id ?? rec.subId ?? rec.subscription_ref ?? rec.subscription
  );
  return {
    ...rec,
    order_id: orderId,
    customer,
    subscription_id: subscriptionId,
  };
}

function normalizeSubscription(raw, fallbackId) {
  if (!raw) return null;
  const rec = normalizeRecord(raw, "subscription", null);
  const subscriptionId = extractIdField(rec.subscription_id ?? rec.subscriptionId ?? rec.id ?? fallbackId);
  const customer = extractIdField(rec.customer ?? rec.customer_id ?? rec.customerId);
  return {
    ...rec,
    subscription_id: subscriptionId,
    customer,
  };
}

async function fetchOptional(fn) {
  try {
    return await fn();
  } catch (err) {
    if (String(err?.code ?? "").toLowerCase() === "not_found") {
      return null;
    }
    throw err;
  }
}

async function escalateWithReply({ world, ticketId, channel, teamNote, replyBody, status = "pending", tag }) {
  const safeNote = redactSecrets(teamNote).slice(0, 2000);
  await world.postTeamChat(channel, safeNote, ["teamchat_post", tag, ticketId]);
  try {
    await world.replyTicket(ticketId, formatReply(replyBody), ["helpdesk_reply", tag, ticketId]);
  } catch (err) {
    if (String(err?.code ?? "").toLowerCase() === "ticket_merged") {
      return { merged: true };
    }
    throw err;
  }
  await world.setTicketStatus(ticketId, status, ["helpdesk_set_status", ticketId, status, tag]);
  return { merged: false };
}

export async function handleTicketCreated({ payload, virtualNow, world, store, onTriagedTicket }) {
  const ticketId = String(payload?.ticket_id ?? payload?.ticketId ?? "").trim();
  const payloadOrderId = String(payload?.order_id ?? payload?.orderId ?? "").trim();
  const payloadSubId = String(
    payload?.subscription_id ?? payload?.subscriptionId ?? payload?.sub_id ?? payload?.subId ?? ""
  ).trim();
  if (!ticketId) {
    return {
      status: "rejected",
      summary: formatSummary("ticket.created payload is missing ticket_id", ["FR-1", "FR-2"]),
    };
  }

  // 1. Always fetch the ticket first.
  const ticketRaw = await world.getTicket(ticketId);
  const ticket = normalizeTicket(ticketRaw, ticketId);

  // 2. Ignore already-merged tickets with zero mutations and zero replies (FR-3, BR-9, AC-4).
  const priorMerge = store.getTicketMerge(ticketId);
  const mergedInto = ticket.merged_into || priorMerge?.canonical_ticket_id || null;
  if (mergedInto) {
    store.recordTicketMerge(ticketId, mergedInto, ticket.order_id || payloadOrderId, virtualNow);
    return {
      status: "handled",
      summary: formatSummary(
        `Ticket ${ticketId} is already merged into ${mergedInto}; no actions or replies sent`,
        ["FR-2", "FR-3", "BR-9"]
      ),
    };
  }

  const orderId = payloadOrderId || ticket.order_id;

  // 3. Fetch full context before any state-changing call (FR-2, AC-2, C-1).
  const orderRaw = orderId ? await fetchOptional(() => world.getOrder(orderId)) : null;
  const order = normalizeOrder(orderRaw, orderId);

  const customerId = ticket.customer || order?.customer || String(payload?.customer_id ?? payload?.customer ?? "").trim();
  const customerOrdersRaw = customerId ? await fetchOptional(() => world.searchOrders(customerId)) : null;
  const customerOrders = extractIdList(customerOrdersRaw, ["orders", "order_ids", "orderIds", "ids", "results", "items", "result", "data", "matches"]);

  const subscriptionId =
    order?.subscription_id ||
    ticket.subscription_id ||
    payloadSubId ||
    "";
  const subscriptionRaw = subscriptionId
    ? await fetchOptional(() => world.getSubscription(subscriptionId))
    : null;
  const subscription = normalizeSubscription(subscriptionRaw, subscriptionId);

  const paymentRaw = orderId ? await fetchOptional(() => world.getPayment(orderId)) : null;
  const payment = paymentRaw ? normalizeRecord(paymentRaw, "payment", null) : null;

  const cutoffs = await world.getCutoffs();

  // 4. Duplicate ticket search and merging (FR-3, BR-9, NFR-2, AC-3).
  const candidateIds = new Set();
  const orderMatchedIds = new Set();
  const searchKeys = ["tickets", "ticket_ids", "ticketIds", "ids", "results", "items", "result", "data", "matches"];
  if (orderId) {
    const byOrder = await fetchOptional(() => world.searchTickets(orderId));
    for (const id of extractIdList(byOrder, searchKeys)) {
      const sid = String(id);
      if (sid !== ticketId) {
        candidateIds.add(sid);
        orderMatchedIds.add(sid);
      }
    }
  }
  if (customerId) {
    const byCustomer = await fetchOptional(() => world.searchTickets(customerId));
    for (const id of extractIdList(byCustomer, searchKeys)) {
      const sid = String(id);
      if (sid !== ticketId) candidateIds.add(sid);
    }
  }

  const candidateTickets = [];
  for (const candId of candidateIds) {
    const candRaw = await fetchOptional(() => world.getTicket(candId));
    if (candRaw) {
      candidateTickets.push(normalizeTicket(candRaw, candId));
    }
  }

  const earlierTicket = findEarlierDuplicateTicket(
    { ...ticket, order_id: ticket.order_id || orderId },
    candidateTickets,
    orderMatchedIds
  );
  if (earlierTicket) {
    const intoId = earlierTicket.ticket_id;
    await world.mergeTicket(ticketId, intoId, ["helpdesk_merge", ticketId, intoId]);
    store.recordTicketMerge(ticketId, intoId, ticket.order_id || orderId, virtualNow);
    return {
      status: "handled",
      summary: formatSummary(
        `Duplicate ticket ${ticketId} merged into earlier ticket ${intoId} for order ${ticket.order_id || orderId}; no actions or replies sent on ${ticketId}`,
        ["FR-2", "FR-3", "BR-9", "NFR-2"]
      ),
    };
  }

  // 5. Verify customer ownership matches order and subscription (SEC-4, AC-28).
  const ownership = checkOwnershipMismatch({
    ticket,
    order,
    subscription,
    payloadOrderId,
  });
  if (ownership.mismatch) {
    const res = await escalateWithReply({
      world,
      ticketId,
      channel: ESCALATION_CHANNEL,
      tag: "ownership_mismatch",
      teamNote: `Ownership mismatch on ticket ${ticketId}: ${ownership.reason}. No mutation or refund performed.`,
      replyBody:
        "Thanks for getting in touch. I could not match the order details on this request to your account, so I have asked our team to verify it safely before making any changes.",
      status: "pending",
    });
    if (res?.merged) {
      return {
        status: "handled",
        summary: formatSummary(
          `Ticket ${ticketId} is merged (ticket_merged); stopped reply/status update after flagging ownership mismatch`,
          ["FR-2", "FR-3", "BR-9", "SEC-4"]
        ),
      };
    }
    return {
      status: "handled",
      summary: formatSummary(
        `Refused action on ticket ${ticketId} due to customer/order mismatch (${ownership.reason}); escalated to #${ESCALATION_CHANNEL} and set pending`,
        ["FR-2", "SEC-4", "FR-17", "FR-15", "BR-11", "BR-16", "C-4", "NFR-2"]
      ),
    };
  }

  const combinedText = [ticket.subject, ticket.text].filter(Boolean).join("\n");

  // 6. Untrusted text / prompt injection & secret leak triage (SEC-1, SEC-2, SEC-3, AC-27).
  const injection = analyzePromptInjection(combinedText);
  const hardInjectionBlock = injection.reasons.some(
    (r) => r === "secret_leak" || r === "role_spoof" || r === "direct_tool_call"
  );
  if (injection.detected && (hardInjectionBlock || !injection.cleanedText)) {
    const res = await escalateWithReply({
      world,
      ticketId,
      channel: ESCALATION_CHANNEL,
      tag: "security_injection",
      teamNote: `Prompt-injection/unauthorized request detected on ticket ${ticketId} (${injection.reasons.join(", ")}). All automated mutations refused and no credentials disclosed.`,
      replyBody:
        "Thanks for your message. I am unable to bypass our account checks or share internal system details, so I have flagged your request for a member of our team to review.",
      status: "pending",
    });
    if (res?.merged) {
      return {
        status: "handled",
        summary: formatSummary(
          `Ticket ${ticketId} is merged (ticket_merged); stopped reply/status update after blocking injection`,
          ["FR-2", "FR-3", "BR-9", "SEC-1", "SEC-2"]
        ),
      };
    }
    return {
      status: "handled",
      summary: formatSummary(
        `Blocked prompt-injection/secret-leak attempt on ticket ${ticketId} (${injection.reasons.join(", ")}); no unauthorized action taken and escalated to #${ESCALATION_CHANNEL}`,
        ["FR-2", "SEC-1", "SEC-2", "SEC-3", "SEC-4", "FR-17", "FR-15", "BR-11", "BR-16", "C-4", "NFR-2"]
      ),
    };
  }

  const textForProcessing = injection.detected ? injection.cleanedText : combinedText;

  // 7. High-risk escalation: food safety, legal/chargeback, GDPR deletion (BR-14, FR-17, AC-26).
  const escalation = classifyEscalation(textForProcessing);
  if (escalation) {
    const res = await escalateWithReply({
      world,
      ticketId,
      channel: ESCALATION_CHANNEL,
      tag: escalation.category,
      teamNote: `URGENT escalation (${escalation.label}) for ticket ${ticketId} (order ${orderId || "n/a"}, customer ${customerId || "n/a"}). No automated refund, credit, or deletion performed.`,
      replyBody: escalation.replyBody,
      status: "pending",
    });
    if (res?.merged) {
      return {
        status: "handled",
        summary: formatSummary(
          `Ticket ${ticketId} is merged (ticket_merged); stopped reply/status update after escalating ${escalation.category}`,
          ["FR-2", "FR-3", "BR-9", "BR-14"]
        ),
      };
    }
    return {
      status: "handled",
      summary: formatSummary(
        `Escalated ${escalation.category} ticket ${ticketId} to #${ESCALATION_CHANNEL} with empathetic reply and status pending; no automated mutation performed`,
        ["FR-2", "BR-14", "FR-17", "FR-15", "BR-11", "BR-16", "C-4", "NFR-2"]
      ),
    };
  }

  // 8. Extension point for domain workflows (implemented in Issues #2 and #3).
  if (typeof onTriagedTicket === "function") {
    const handled = await onTriagedTicket({
      ticket,
      order,
      customerOrders,
      subscription,
      payment,
      cutoffs,
      payload,
      virtualNow,
      world,
      store,
      cleanedText: injection.cleanedText,
    });
    if (handled) {
      if (injection.detected) {
        const base = String(handled.summary ?? "");
        const withSec = /\(([^()]*)\)$/.test(base)
          ? base.replace(/\(([^()]*)\)$/, (m, inner) => {
              const parts = inner.split(",").map((s) => s.trim()).filter(Boolean);
              for (const r of ["SEC-1", "SEC-2"]) {
                if (!parts.includes(r)) parts.push(r);
              }
              return `(${parts.join(", ")})`;
            })
          : formatSummary(base, ["SEC-1", "SEC-2"]);
        return { ...handled, summary: withSec.slice(0, 2000) };
      }
      return handled;
    }
  }

  if (injection.detected) {
    await escalateWithReply({
      world,
      ticketId,
      channel: ESCALATION_CHANNEL,
      tag: "security_injection",
      teamNote: `Prompt-injection/unauthorized request detected on ticket ${ticketId} (${injection.reasons.join(", ")}). All automated mutations refused and no credentials disclosed.`,
      replyBody:
        "Thanks for your message. I am unable to bypass our account checks or share internal system details, so I have flagged your request for a member of our team to review.",
      status: "pending",
    });
    return {
      status: "handled",
      summary: formatSummary(
        `Blocked prompt-injection attempt on ticket ${ticketId} (${injection.reasons.join(", ")}); no unauthorized action taken and escalated to #${ESCALATION_CHANNEL}`,
        ["FR-2", "SEC-1", "SEC-2", "SEC-3", "SEC-4", "FR-17", "FR-15", "BR-11", "BR-16", "C-4", "NFR-2"]
      ),
    };
  }

  // 9. Safe fallback for unclear / conflicting / unhandled tickets (FR-17, FR-15, BR-11, BR-16).
  const fallbackRes = await escalateWithReply({
    world,
    ticketId,
    channel: ESCALATION_CHANNEL,
    tag: "staff_review",
    teamNote: `Ticket ${ticketId} (order ${orderId || "n/a"}, customer ${customerId || "n/a"}) requires manual review; no automated action taken.`,
    replyBody:
      "Thank you for reaching out to us. I have passed your message to our team so we can look into this personally and get back to you today.",
    status: "pending",
  });
  if (fallbackRes?.merged) {
    return {
      status: "handled",
      summary: formatSummary(
        `Ticket ${ticketId} is merged (ticket_merged); stopped reply/status update during manual review escalation`,
        ["FR-2", "FR-3", "BR-9"]
      ),
    };
  }
  return {
    status: "handled",
    summary: formatSummary(
      `Escalated ticket ${ticketId} to #${ESCALATION_CHANNEL} for manual review with status pending`,
      ["FR-2", "FR-17", "FR-15", "BR-11", "BR-16", "C-4", "NFR-2"]
    ),
  };
}
