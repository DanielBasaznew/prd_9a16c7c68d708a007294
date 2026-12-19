import { addWeeksToIsoWeek, compareIsoWeeks, formatReply } from "../helpers.js";
import { normalizeRecord, parseAmount, redactSecrets } from "../worldClient.js";

const ESCALATION_CHANNEL = "office-orders";

function recordPauseRange(store, { startWeek, untilWeek, deliveryDay, subscriptionId, ticketId, virtualNow }) {
  let cursor = startWeek;
  for (let i = 0; i < 52; i++) {
    store.recordPackingChange({
      changeKey: `pause:${cursor}:${deliveryDay}:${subscriptionId}`,
      week: cursor,
      deliveryDay,
      subscriptionId,
      changeType: "pause",
      ticketId,
      details: { start_week: startWeek, until_week: untilWeek },
      createdAt: virtualNow,
    });
    if (compareIsoWeeks(cursor, untilWeek) >= 0) break;
    cursor = addWeeksToIsoWeek(cursor, 1);
  }
}

export async function executeApprovedAction({ world, store, pending, approvalId, virtualNow }) {
  const action = pending.action;
  const ticketId = pending.ticket_id;
  const orderId = action?.order_id || pending.order_id;
  const amount = Math.trunc(Number(action?.amount ?? pending.amount ?? 0));

  if (!action || !action.type) {
    return {
      executed: false,
      status: "pending",
      rules: ["FR-12", "FR-17"],
      reply: null,
      detail: `No executable action stored for approval ${approvalId}`,
    };
  }

  if (action.type === "refund") {
    const payRaw = orderId ? await world.getPayment(orderId) : null;
    const payment = payRaw ? normalizeRecord(payRaw, "payment", null) : null;
    let remaining = parseAmount(payment?.remaining ?? payment?.remaining_amount ?? payment?.refundable);
    if (remaining === null && payment) {
      const paid = parseAmount(payment.paid ?? payment.paid_amount ?? payment.amount);
      if (paid !== null) {
        const refunded = parseAmount(payment.refunded ?? payment.refunded_amount) ?? 0;
        const credited = parseAmount(payment.credited ?? payment.credited_amount) ?? 0;
        remaining = Math.max(0, paid - refunded - credited);
      }
    }
    if (amount < 1 || remaining === null || amount > remaining) {
      const note = `Approved refund ${approvalId} for order ${orderId} (${amount} minor units) could not be issued because remaining refundable balance is ${remaining ?? "unknown"} minor units.`;
      await world.postTeamChat(ESCALATION_CHANNEL, redactSecrets(note).slice(0, 2000), ["teamchat_post", "exceeds_remaining", approvalId]);
      return {
        executed: false,
        status: "pending",
        rules: ["FR-9", "FR-12", "BR-6", "C-2", "SEC-4"],
        reply: `Your refund request was approved, however I could not process ${amount} minor units to your card because the remaining refundable balance on order ${orderId} is lower than requested. Our team has been alerted to review this with you today.`,
        detail: `Held approved refund ${approvalId} due to insufficient remaining balance (${remaining} < ${amount})`,
      };
    }

    const reason = action.reason || `Approved office refund for ticket ${ticketId || approvalId}`;
    let refundRes;
    try {
      refundRes = await world.refundPayment(orderId, amount, reason, ["payments_refund", orderId, ticketId || approvalId, amount]);
    } catch (err) {
      if (String(err?.code ?? "").toLowerCase() === "exceeds_remaining") {
        const note = `Approved refund ${approvalId} for order ${orderId} (${amount} minor units) was refused with exceeds_remaining.`;
        await world.postTeamChat(ESCALATION_CHANNEL, redactSecrets(note).slice(0, 2000), ["teamchat_post", "exceeds_remaining", approvalId]);
        return {
          executed: false,
          status: "pending",
          rules: ["FR-9", "FR-12", "BR-6", "C-2", "SEC-4"],
          reply: `Your refund request was approved, however our payment system declined the card refund because it exceeds the remaining refundable balance on order ${orderId}. Our team has been notified to resolve this with you today.`,
          detail: `Approved refund ${approvalId} refused with exceeds_remaining`,
        };
      }
      throw err;
    }

    const rec = normalizeRecord(refundRes, "refund", null);
    const refundId = String(rec.refund_id ?? rec.id ?? `ref-${approvalId}`);
    store.recordRefundIssued(refundId, orderId, ticketId, amount, virtualNow);
    return {
      executed: true,
      status: "solved",
      rules: ["FR-9", "FR-12", "BR-4", "BR-6", "BR-7", "C-2"],
      reply: `Good news — your request has been approved and I have issued a card refund of ${amount} minor units (ref ${refundId}) for order ${orderId}. It will appear on your card once settlement completes.`,
      detail: `Executed approved card refund ${refundId} (${amount} minor units) for order ${orderId}`,
    };
  }

  if (action.type === "credit") {
    const reason = action.reason || `Approved office store credit for ticket ${ticketId || approvalId}`;
    await world.issueCredit(orderId, amount, reason, ["payments_issue_credit", orderId, ticketId || approvalId, amount]);
    return {
      executed: true,
      status: "solved",
      rules: ["FR-10", "FR-12", "BR-5", "BR-7", "C-2"],
      reply: `Good news — your request has been approved and I have issued ${amount} minor units of store credit for order ${orderId}. Thank you for your patience!`,
      detail: `Executed approved store credit (${amount} minor units) for order ${orderId}`,
    };
  }

  if (action.type === "skip") {
    await world.skipSubscription(action.subscription_id, action.week, ["subscription_skip", action.subscription_id, action.week]);
    store.recordPackingChange({
      changeKey: `skip:${action.week}:${action.delivery_day || "Unknown"}:${action.subscription_id}`,
      week: action.week,
      deliveryDay: action.delivery_day || "Unknown",
      subscriptionId: action.subscription_id,
      changeType: "skip",
      ticketId,
      details: { past_cutoff: Boolean(action.past_cutoff), approval_id: approvalId },
      createdAt: virtualNow,
    });
    return {
      executed: true,
      status: "solved",
      rules: action.past_cutoff ? ["FR-4", "FR-12", "BR-1", "BR-2", "BR-7", "BR-15"] : ["FR-4", "FR-12", "BR-1", "BR-7", "BR-15"],
      reply: `Good news — your request has been approved and I have skipped your ${action.delivery_day || "box"} for week ${action.week}.`,
      detail: `Executed approved skip on ${action.subscription_id} for ${action.week}`,
    };
  }

  if (action.type === "pause") {
    await world.pauseSubscription(action.subscription_id, action.until_week, ["subscription_pause", action.subscription_id, action.until_week]);
    recordPauseRange(store, {
      startWeek: action.start_week,
      untilWeek: action.until_week,
      deliveryDay: action.delivery_day || "Unknown",
      subscriptionId: action.subscription_id,
      ticketId,
      virtualNow,
    });
    return {
      executed: true,
      status: "solved",
      rules: action.past_cutoff ? ["FR-5", "FR-12", "BR-1", "BR-2", "BR-7", "BR-15"] : ["FR-5", "FR-12", "BR-1", "BR-7", "BR-15"],
      reply: `Good news — your request has been approved and I have paused your ${action.delivery_day || "subscription"} from ${action.start_week} through ${action.until_week}.`,
      detail: `Executed approved pause on ${action.subscription_id} until ${action.until_week}`,
    };
  }

  if (action.type === "cancel") {
    await world.cancelSubscription(action.subscription_id, ["subscription_cancel", action.subscription_id]);
    const note = action.past_cutoff
      ? ` Please note your upcoming ${action.delivery_day || "box"} (${action.upcoming_week}) had already passed its packing cutoff.`
      : "";
    return {
      executed: true,
      status: "solved",
      rules: action.past_cutoff ? ["FR-6", "FR-12", "BR-1", "BR-2", "BR-7"] : ["FR-6", "FR-12", "BR-7"],
      reply: `Your request has been approved and I have cancelled your subscription ${action.subscription_id}.${note}`,
      detail: `Executed approved cancellation on ${action.subscription_id}`,
    };
  }

  if (action.type === "address_change") {
    if (action.past_cutoff) {
      return {
        executed: true,
        status: "solved",
        rules: ["FR-7", "FR-12", "BR-1", "BR-2", "BR-7"],
        reply: `Good news — your request has been approved. Because your ${action.delivery_day || "box"} (${action.upcoming_week}) had already passed its packing cutoff, we left the closed box unchanged and your new address (${action.address}) will apply from ${action.effective_week}.`,
        detail: `Approved address change for ${orderId} applies from ${action.effective_week} (past cutoff)`,
      };
    }
    const addrFact = String(action.address ?? "").toLowerCase().replace(/\s+/g, " ").slice(0, 80);
    await world.updateOrderAddress(orderId, action.address, ["orders_update_address", orderId, addrFact]);
    return {
      executed: true,
      status: "solved",
      rules: ["FR-7", "FR-12", "BR-1", "BR-7"],
      reply: `Good news — your request has been approved and I have updated the delivery address for order ${orderId} to ${action.address}.`,
      detail: `Executed approved address update on order ${orderId}`,
    };
  }

  if (action.type === "swap") {
    const mealFact = String(action.meal ?? "").toLowerCase().replace(/\s+/g, " ").slice(0, 80);
    await world.swapSubscription(action.subscription_id, action.meal, ["subscription_swap", action.subscription_id, mealFact]);
    store.recordPackingChange({
      changeKey: `swap:${action.effective_week}:${action.delivery_day || "Unknown"}:${action.subscription_id}:${mealFact}`,
      week: action.effective_week,
      deliveryDay: action.delivery_day || "Unknown",
      subscriptionId: action.subscription_id,
      changeType: "swap",
      ticketId,
      details: { meal: action.meal, past_cutoff: Boolean(action.past_cutoff), approval_id: approvalId },
      createdAt: virtualNow,
    });
    return {
      executed: true,
      status: "solved",
      rules: action.past_cutoff ? ["FR-8", "FR-12", "BR-1", "BR-2", "BR-3", "BR-7"] : ["FR-8", "FR-12", "BR-1", "BR-3", "BR-7"],
      reply: `Good news — your request has been approved and I have swapped your meal to ${action.meal} for ${action.effective_week}.`,
      detail: `Executed approved meal swap on ${action.subscription_id} to '${action.meal}'`,
    };
  }

  return {
    executed: false,
    status: "pending",
    rules: ["FR-12", "FR-17"],
    reply: null,
    detail: `Unsupported action type '${action.type}' on approval ${approvalId}`,
  };
}

export async function notifyAndSetStatus({ world, ticketId, tag, approvalId, replyBody, status }) {
  if (!ticketId) return;
  if (replyBody) {
    await world.replyTicket(ticketId, formatReply(replyBody), ["helpdesk_reply", tag, approvalId, ticketId]);
  }
  await world.setTicketStatus(ticketId, status, ["helpdesk_set_status", ticketId, status, tag, approvalId]);
}
