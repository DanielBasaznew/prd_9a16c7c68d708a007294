import {
  calculateMealPriceMinorUnits,
  classifyComplaintIntent,
  getOrderRestrictionFlags,
  hasVerifiablePhotoEvidence,
} from "../complaints.js";
import { formatReply, formatSummary } from "../helpers.js";
import { classifyBoxIntent } from "../intents.js";
import { normalizeRecord, parseAmount, redactSecrets } from "../worldClient.js";
import { isOfficeCustomer, OFFICE_APPROVAL_CHANNEL, requestOfficeApproval } from "./approvals.js";

const REVIEW_CHANNEL = "ops";

async function escalatePending({ world, channel = REVIEW_CHANNEL, ticketId, tag, teamNote, replyBody }) {
  await world.postTeamChat(channel, redactSecrets(teamNote).slice(0, 2000), ["teamchat_post", tag, ticketId]);
  await world.replyTicket(ticketId, formatReply(replyBody), ["helpdesk_reply", tag, ticketId]);
  await world.setTicketStatus(ticketId, "pending", ["helpdesk_set_status", ticketId, "pending", tag]);
}

async function replyAndSetStatus({ world, ticketId, tag, body, status }) {
  await world.replyTicket(ticketId, formatReply(body), ["helpdesk_reply", tag, ticketId]);
  await world.setTicketStatus(ticketId, status, ["helpdesk_set_status", ticketId, status, tag]);
}

export async function handleComplaintTicket({
  ticket,
  order,
  subscription,
  payment,
  virtualNow,
  world,
  store,
  cleanedText,
}) {
  const boxIntent = classifyBoxIntent(cleanedText);
  if (boxIntent?.intent === "conflict") return null;

  const complaint = classifyComplaintIntent(cleanedText);
  if (!complaint) return null;

  const ticketId = ticket.ticket_id;
  const orderId = order?.order_id || ticket?.order_id || "";
  const customerId = String(ticket?.customer || order?.customer || "").trim();
  const office = isOfficeCustomer(customerId);

  if (complaint.intent === "conflict") {
    await escalatePending({
      world,
      ticketId,
      tag: "complaint_conflict",
      teamNote: `Ticket ${ticketId} (order ${orderId || "n/a"}) mentions both missing and spoiled items. Holding automated financial mutation for human review.`,
      replyBody:
        "Thanks for getting in touch. Because your message mentions both a missing item and a spoiled item, I have not issued anything automatically yet and passed it to our team to review and sort out with you today.",
    });
    return {
      status: "handled",
      summary: formatSummary(
        `Held conflicting missing/spoiled complaint on ticket ${ticketId}; escalated to #${REVIEW_CHANNEL} with no financial mutation`,
        ["FR-2", "FR-15", "FR-17", "BR-11", "BR-16", "C-4", "NFR-2"]
      ),
    };
  }

  // 1. Hold financial mutations for final_sale or gift_card orders (BR-13, AC-18).
  const restrictions = getOrderRestrictionFlags(order);
  if (restrictions.restricted) {
    const channel = office ? OFFICE_APPROVAL_CHANNEL : REVIEW_CHANNEL;
    const flagList = restrictions.flags.join(", ");
    await escalatePending({
      world,
      channel,
      ticketId,
      tag: "restricted_order_review",
      teamNote: `Order ${orderId} (ticket ${ticketId}, customer ${customerId}) is flagged ${flagList}. Financial mutation held for manual review before any refund or credit.`,
      replyBody:
        "Thank you for letting us know. Because this order has a special restriction on it, I have passed your request to our team for review before issuing any refund or credit. We will follow up with you today.",
    });
    const ruleSet = ["FR-2", "FR-15", "FR-17", "BR-11", "BR-13", "BR-16", "C-4", "NFR-2"];
    if (complaint.intent === "missing" || complaint.intent === "refund_request") ruleSet.push("FR-9");
    if (complaint.intent === "spoiled") ruleSet.push("FR-10");
    return {
      status: "handled",
      summary: formatSummary(
        `Held financial mutation on ticket ${ticketId} because order ${orderId} is flagged ${flagList}; posted review note to #${channel} and set status pending`,
        ruleSet
      ),
    };
  }

  // 2. Spoiled items require verifiable photo evidence before any credit or approval (FR-10, BR-5, SEC-5, AC-16).
  if (complaint.intent === "spoiled" && !hasVerifiablePhotoEvidence(ticket)) {
    await replyAndSetStatus({
      world,
      ticketId,
      tag: "spoiled_photo_required",
      status: "pending",
      body:
        "I am really sorry to hear a meal arrived spoiled. To issue store credit for it, could you please reply with a clear photo of the item? Once we receive the photo, we will get that sorted for you right away.",
    });
    return {
      status: "handled",
      summary: formatSummary(
        `Spoiled item claim on ticket ${ticketId} lacks verifiable photo evidence; moved no money, requested a photo, and set status pending`,
        ["FR-2", "FR-10", "FR-15", "BR-5", "BR-11", "BR-16", "C-4", "SEC-5", "NFR-2"]
      ),
    };
  }

  // 3. Generic refund requests without missing/spoiled context:
  //    - non-office: escalate to staff review (never guess a remedy)
  //    - office: route through #office-orders approval (BR-7, AC-19, AC-29)
  if (complaint.intent === "refund_request") {
    if (!office) return null;
    const remaining = parseAmount(payment?.remaining ?? payment?.remaining_amount ?? payment?.refundable);
    const total = parseAmount(order?.total ?? order?.total_amount ?? order?.amount);
    const amount = complaint.explicitAmountMinor ?? (remaining && remaining >= 1 ? remaining : total && total >= 1 ? total : 0);
    return requestOfficeApproval({
      world,
      store,
      ticket,
      order,
      action: {
        type: "refund",
        order_id: orderId,
        reason: `Office refund request from ticket ${ticketId}${complaint.unverifiedApprovalClaim ? " (unverified prior-approval claim ignored)" : ""}`,
      },
      amount,
      reason: `Office account ${customerId} requested refund of ${amount} minor units on order ${orderId} (ticket ${ticketId}).`,
      virtualNow,
      unverifiedClaim: complaint.unverifiedApprovalClaim,
      tag: "office_refund_approval",
      extraRules: ["FR-9"],
    });
  }

  // 4. Calculate single-meal price strictly in integer minor units (BR-12, C-2, AC-15).
  const pricing = calculateMealPriceMinorUnits(order, subscription, cleanedText, complaint.mealCount);
  if (pricing.amount === null || pricing.amount < 1) {
    const channel = office ? OFFICE_APPROVAL_CHANNEL : REVIEW_CHANNEL;
    await escalatePending({
      world,
      channel,
      ticketId,
      tag: "meal_price_review",
      teamNote: `Could not derive single-meal price for ticket ${ticketId} (order ${orderId}): ${pricing.ambiguityReasons.join("; ")}. Financial mutation held.`,
      replyBody:
        "I am sorry about the issue with your box. I have passed your request to our team to confirm the exact meal price before issuing your refund or credit, and we will update you today.",
    });
    return {
      status: "handled",
      summary: formatSummary(
        `Held ${complaint.intent} claim on ticket ${ticketId} because single-meal price could not be derived safely; escalated to #${channel}`,
        ["FR-2", "FR-15", "FR-17", "BR-11", "BR-12", "BR-16", "C-2", "C-4", "NFR-2"]
      ),
    };
  }

  if (pricing.ambiguous) {
    await world.postTeamChat(
      OFFICE_APPROVAL_CHANNEL,
      redactSecrets(
        `Pricing review note for ticket ${ticketId} (order ${orderId}): derived ${pricing.amount} minor units (${pricing.unitAmount} x ${complaint.mealCount}) via ${pricing.ambiguityReasons.join("; ")}.`
      ).slice(0, 2000),
      ["teamchat_post", "meal_price_ambiguity", ticketId]
    );
  }

  // 5. Office-account gate before any refund or store credit (BR-7, FR-11, SEC-4, AC-19, AC-29).
  if (office) {
    const isSpoiled = complaint.intent === "spoiled";
    const actionType = isSpoiled ? "credit" : "refund";
    return requestOfficeApproval({
      world,
      store,
      ticket,
      order,
      action: {
        type: actionType,
        order_id: orderId,
        reason: `Office ${isSpoiled ? "spoiled item store credit" : "missing item card refund"} for ticket ${ticketId}`,
      },
      amount: pricing.amount,
      reason: `Office account ${customerId} ${isSpoiled ? "spoiled item (photo verified) store credit" : "missing item card refund"} of ${pricing.amount} minor units on order ${orderId} (ticket ${ticketId}).`,
      virtualNow,
      unverifiedClaim: complaint.unverifiedApprovalClaim,
      tag: isSpoiled ? "office_credit_approval" : "office_refund_approval",
      extraRules: isSpoiled ? ["FR-10", "BR-5"] : ["FR-9", "BR-4"],
    });
  }

  // 6. Spoiled item WITH photo proof -> store credit only (FR-10, BR-5, C-2, AC-17).
  if (complaint.intent === "spoiled") {
    const reason = `Store credit for photo-verified spoiled item (ticket ${ticketId})`;
    await world.issueCredit(orderId, pricing.amount, reason, ["payments_issue_credit", orderId, ticketId, pricing.amount]);
    await replyAndSetStatus({
      world,
      ticketId,
      tag: "spoiled_credit_issued",
      status: "solved",
      body: `I am so sorry that meal arrived spoiled — thank you for sending over the photo. I have added ${pricing.amount} minor units of store credit to your account for order ${orderId}.`,
    });
    const rules = ["FR-2", "FR-10", "FR-15", "BR-5", "BR-11", "BR-16", "C-2", "C-4", "NFR-2"];
    if (pricing.derivedByDivision) rules.push("BR-12");
    return {
      status: "handled",
      summary: formatSummary(
        `Issued ${pricing.amount} minor units store credit for photo-verified spoiled item on order ${orderId} (ticket ${ticketId}) and set status solved${pricing.derivedByDivision ? "; derived via floor division and flagged for review" : ""}`,
        rules
      ),
    };
  }

  // 7. Missing item -> card refund capped at payments_get.remaining (FR-9, BR-4, BR-6, C-2, SEC-4, AC-13, AC-14).
  let remaining = parseAmount(payment?.remaining ?? payment?.remaining_amount ?? payment?.refundable);
  if (remaining === null && payment) {
    const paid = parseAmount(payment.paid ?? payment.paid_amount ?? payment.amount);
    if (paid !== null) {
      const refunded = parseAmount(payment.refunded ?? payment.refunded_amount) ?? 0;
      const credited = parseAmount(payment.credited ?? payment.credited_amount) ?? 0;
      remaining = Math.max(0, paid - refunded - credited);
    }
  }
  if (remaining === null) {
    await escalatePending({
      world,
      ticketId,
      tag: "payment_record_missing",
      teamNote: `Refused automated refund on ticket ${ticketId} (order ${orderId}): no verified payment balance returned by payments_get.`,
      replyBody: `I am sorry about the missing meal. I could not verify the remaining refundable balance on order ${orderId} right now, so I have asked our team to review and sort this out with you today.`,
    });
    const rules = ["FR-2", "FR-9", "FR-15", "FR-17", "BR-4", "BR-6", "BR-11", "BR-16", "C-2", "C-4", "SEC-5", "NFR-2"];
    if (pricing.derivedByDivision) rules.push("BR-12");
    return {
      status: "handled",
      summary: formatSummary(
        `Held missing-item refund for order ${orderId} on ticket ${ticketId} because payments_get returned no verified remaining balance; alerted #${REVIEW_CHANNEL} and set status pending`,
        rules
      ),
    };
  }
  if (pricing.amount > remaining) {
    await escalatePending({
      world,
      ticketId,
      tag: "exceeds_remaining",
      teamNote: `Refused over-cap refund on ticket ${ticketId} (order ${orderId}): calculated ${pricing.amount} minor units exceeds remaining refundable balance ${remaining} minor units.`,
      replyBody: `I am sorry about the missing meal. I could not issue a card refund of ${pricing.amount} minor units because order ${orderId} only has ${remaining} minor units remaining to refund. I have flagged this for our team to review and follow up with you today.`,
    });
    const rules = ["FR-2", "FR-9", "FR-15", "FR-17", "BR-4", "BR-6", "BR-11", "BR-16", "C-2", "C-4", "SEC-4", "NFR-2"];
    if (pricing.derivedByDivision) rules.push("BR-12");
    return {
      status: "handled",
      summary: formatSummary(
        `Refused over-cap refund (${pricing.amount} > remaining ${remaining} minor units) for order ${orderId} on ticket ${ticketId}; alerted #${REVIEW_CHANNEL} and set status pending`,
        rules
      ),
    };
  }

  const reason = `Card refund for missing item (ticket ${ticketId})`;
  let refundRes;
  try {
    refundRes = await world.refundPayment(orderId, pricing.amount, reason, ["payments_refund", orderId, ticketId, pricing.amount]);
  } catch (err) {
    if (String(err?.code ?? "").toLowerCase() === "exceeds_remaining") {
      await escalatePending({
        world,
        ticketId,
        tag: "exceeds_remaining",
        teamNote: `payments_refund refused ${pricing.amount} minor units on order ${orderId} (ticket ${ticketId}) with exceeds_remaining.`,
        replyBody: `I am sorry about the missing meal. Our payment system declined the card refund of ${pricing.amount} minor units because it exceeds the remaining refundable balance on order ${orderId}. I have alerted our team to review this with you today.`,
      });
      const rules = ["FR-2", "FR-9", "FR-15", "FR-17", "BR-4", "BR-6", "BR-11", "BR-16", "C-2", "C-4", "SEC-4", "NFR-2"];
      if (pricing.derivedByDivision) rules.push("BR-12");
      return {
        status: "handled",
        summary: formatSummary(
          `payments_refund returned exceeds_remaining for ${pricing.amount} minor units on order ${orderId} (ticket ${ticketId}); no false refund claimed, alerted #${REVIEW_CHANNEL}`,
          rules
        ),
      };
    }
    throw err;
  }

  const refundRec = normalizeRecord(refundRes, "refund", null);
  const refundId = String(refundRec.refund_id ?? refundRec.id ?? `ref-${ticketId}-${orderId}`);
  store.recordRefundIssued(refundId, orderId, ticketId, pricing.amount, virtualNow);

  await replyAndSetStatus({
    world,
    ticketId,
    tag: "missing_refund_issued",
    status: "solved",
    body: `I am really sorry a meal was missing from your box. I have issued a card refund of ${pricing.amount} minor units (ref ${refundId}) back to the original payment card for order ${orderId}. It will appear once bank settlement completes.`,
  });

  const rules = ["FR-2", "FR-9", "FR-15", "BR-4", "BR-6", "BR-11", "BR-16", "C-2", "C-4", "NFR-2", "NFR-5"];
  if (pricing.derivedByDivision) rules.push("BR-12");
  return {
    status: "handled",
    summary: formatSummary(
      `Issued card refund ${refundId} of ${pricing.amount} minor units for missing item on order ${orderId} (ticket ${ticketId}), recorded pending settlement, and set status solved${pricing.derivedByDivision ? "; derived via floor division and flagged for review" : ""}`,
      rules
    ),
  };
}
