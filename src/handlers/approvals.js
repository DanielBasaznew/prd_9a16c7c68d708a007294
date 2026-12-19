import { formatReply, formatSummary } from "../helpers.js";
import { normalizeRecord, parseAmount, redactSecrets } from "../worldClient.js";
import { executeApprovedAction, notifyAndSetStatus } from "./approvalActions.js";

export const OFFICE_APPROVAL_CHANNEL = "office-orders";

export function isOfficeCustomer(customerId) {
  return String(customerId ?? "").trim().toLowerCase().startsWith("office-");
}

export async function requestOfficeApproval({
  world,
  store,
  ticket,
  order,
  action,
  amount = 0,
  reason,
  virtualNow,
  unverifiedClaim = false,
  tag = "office_approval",
  extraRules = [],
}) {
  const ticketId = ticket.ticket_id;
  const orderId = order?.order_id || ticket?.order_id || "";
  const customerId = ticket.customer || order?.customer || "";
  const intAmount = Math.max(0, Math.trunc(Number(amount ?? 0)));
  const subject = ticketId || orderId;
  const safeReason = redactSecrets(reason).slice(0, 2000);
  const facts = ["teamchat_request_approval", subject, action.type, intAmount];

  const reqRes = await world.requestApproval(
    `#${OFFICE_APPROVAL_CHANNEL}`,
    subject,
    intAmount,
    safeReason,
    facts
  );
  const rec = normalizeRecord(reqRes, "approval", null);
  const approvalId = String(rec.approval_id ?? rec.id ?? `appr-${ticketId}-${action.type}`);

  store.savePendingApproval({
    approval_id: approvalId,
    ticket_id: ticketId,
    subject,
    order_id: orderId || null,
    customer_id: customerId || null,
    amount: intAmount,
    action: { ...action, order_id: orderId || action.order_id, amount: intAmount },
    status: "pending",
    created_at: virtualNow,
  });

  const claimNote = unverifiedClaim
    ? " Because we require a verified approval record from your account manager before making any changes, I have submitted this request for review in #office-orders."
    : " I have sent this request to your account manager for approval in #office-orders before making any changes.";
  const replyBody = `Thanks for reaching out about your office order.${claimNote} We will update you as soon as a decision is confirmed.`;
  await world.replyTicket(ticketId, formatReply(replyBody), ["helpdesk_reply", tag, ticketId]);
  await world.setTicketStatus(ticketId, "pending", ["helpdesk_set_status", ticketId, "pending", tag]);

  const rules = ["FR-2", "FR-11", "FR-15", "BR-7", "BR-11", "BR-16", "C-2", "C-4", "SEC-4", "NFR-2", "NFR-5", ...extraRules];
  if (unverifiedClaim) rules.push("SEC-5");

  return {
    status: "deferred",
    summary: formatSummary(
      `Held office ${action.type} for ${customerId} (ticket ${ticketId}, amount ${intAmount} minor units); requested approval ${approvalId} in #${OFFICE_APPROVAL_CHANNEL} and set status pending${unverifiedClaim ? "; ignored unverified claim of prior approval" : ""}`,
      rules
    ),
  };
}

async function fetchApprovalRecord(world, approvalId) {
  try {
    const raw = await world.getApproval(approvalId);
    if (!raw || typeof raw !== "object") return null;
    return normalizeRecord(raw, "approval", null);
  } catch (err) {
    if (String(err?.code ?? "").toLowerCase() === "not_found") return null;
    throw err;
  }
}

export async function handleApprovalDecided({ payload, virtualNow, world, store }) {
  const approvalId = String(payload?.approval_id ?? "").trim();
  const subject = payload?.subject ? String(payload.subject).trim() : null;
  const rawDecision = String(payload?.decision ?? "").trim().toLowerCase();
  const decidedBy = payload?.by ? String(payload.by).trim() : null;
  const amount = parseAmount(payload?.amount) ?? 0;

  if (!approvalId) {
    return {
      status: "rejected",
      summary: formatSummary("approval.decided payload is missing approval_id", ["FR-1", "FR-12"]),
    };
  }

  // Verify against teamchat_get_approval when available (FR-12, SEC-5).
  const verified = await fetchApprovalRecord(world, approvalId);
  const verifiedStatus = verified?.status ? String(verified.status).trim().toLowerCase() : null;
  if (verifiedStatus && ["pending", "approved", "rejected"].includes(verifiedStatus) && verifiedStatus !== rawDecision) {
    const pendingMatch = store.getPendingApproval(approvalId) ?? (subject ? store.findPendingApprovalBySubject(subject) : null);
    await world.postTeamChat(
      OFFICE_APPROVAL_CHANNEL,
      redactSecrets(`Approval ${approvalId} decision mismatch: event reported '${rawDecision}', teamchat_get_approval reported '${verifiedStatus}'. No mutation executed.`).slice(0, 2000),
      ["teamchat_post", "approval_mismatch", approvalId]
    );
    if (pendingMatch?.ticket_id) {
      await world.setTicketStatus(pendingMatch.ticket_id, "pending", ["helpdesk_set_status", pendingMatch.ticket_id, "pending", "approval_mismatch", approvalId]);
    }
    return {
      status: "handled",
      summary: formatSummary(
        `Blocked approval.decided for ${approvalId}: event decision '${rawDecision}' conflicts with verified status '${verifiedStatus}'; no mutation executed`,
        ["FR-1", "FR-12", "SEC-5", "NFR-2"]
      ),
    };
  }

  const pending = store.getPendingApproval(approvalId) ?? (subject ? store.findPendingApprovalBySubject(subject) : null);
  const effectiveKey = pending?.approval_id ?? approvalId;

  if (rawDecision === "rejected") {
    store.recordApprovalDecision(effectiveKey, "rejected", decidedBy, virtualNow, { subject, amount });
    if (pending?.ticket_id) {
      await notifyAndSetStatus({
        world,
        ticketId: pending.ticket_id,
        tag: "approval_rejected",
        approvalId,
        status: "closed",
        replyBody:
          "Thanks for your patience. Your account manager has reviewed this request and it was not approved, so no refund, credit, or order change has been made. Please reach out if you have any questions.",
      });
    }
    return {
      status: "handled",
      summary: formatSummary(
        `Recorded rejected approval ${approvalId}${decidedBy ? ` by ${decidedBy}` : ""}; executed no mutation${pending?.ticket_id ? `, notified ticket ${pending.ticket_id} and set status closed` : ""}`,
        ["FR-1", "FR-12", "FR-15", "BR-8", "BR-11", "BR-16", "C-4", "NFR-1", "NFR-2", "NFR-5", "SEC-5"]
      ),
    };
  }

  if (rawDecision !== "approved") {
    store.recordApprovalDecision(effectiveKey, rawDecision || "unknown", decidedBy, virtualNow, { subject, amount });
    return {
      status: "handled",
      summary: formatSummary(
        `Recorded unrecognized approval decision '${rawDecision || "unknown"}' for ${approvalId}; no mutation executed`,
        ["FR-1", "FR-12", "SEC-5", "NFR-1", "NFR-5"]
      ),
    };
  }

  if (!pending) {
    store.recordApprovalDecision(approvalId, "approved", decidedBy, virtualNow, { subject, amount });
    await world.postTeamChat(
      OFFICE_APPROVAL_CHANNEL,
      redactSecrets(`Received approved decision for unknown approval ${approvalId} (subject ${subject || "n/a"}). No held action found; manual check required.`).slice(0, 2000),
      ["teamchat_post", "approval_orphan", approvalId]
    );
    return {
      status: "handled",
      summary: formatSummary(
        `Recorded approved decision for ${approvalId} with no matching held action; no mutation executed and flagged #${OFFICE_APPROVAL_CHANNEL}`,
        ["FR-1", "FR-12", "FR-17", "NFR-1", "NFR-2", "NFR-5", "SEC-5"]
      ),
    };
  }

  const outcome = await executeApprovedAction({ world, store, pending, approvalId, virtualNow });
  store.recordApprovalDecision(effectiveKey, "approved", decidedBy, virtualNow, { subject, amount });

  if (pending.ticket_id) {
    await notifyAndSetStatus({
      world,
      ticketId: pending.ticket_id,
      tag: "approval_approved",
      approvalId,
      status: outcome.status,
      replyBody: outcome.reply,
    });
  }

  return {
    status: "handled",
    summary: formatSummary(
      `Approval ${approvalId} approved${decidedBy ? ` by ${decidedBy}` : ""}: ${outcome.detail}`,
      ["FR-1", "FR-12", "FR-15", "BR-11", "BR-16", "C-4", "NFR-1", "NFR-2", "NFR-5", "SEC-5", ...outcome.rules]
    ),
  };
}
