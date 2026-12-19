import { findAllergenConflicts, getDeclaredAllergens, resolveSwapCandidate } from "../allergens.js";
import { hasUnverifiedApprovalClaim } from "../complaints.js";
import {
  addWeeksToIsoWeek,
  compareIsoWeeks,
  evaluateCutoff,
  formatReply,
  formatSummary,
  normalizeDayName,
} from "../helpers.js";
import {
  classifyBoxIntent,
  extractDeliveryDayFromText,
  extractNewAddress,
  extractRequestedWeek,
} from "../intents.js";
import { redactSecrets } from "../worldClient.js";
import { isOfficeCustomer, requestOfficeApproval } from "./approvals.js";

const ESCALATION_CHANNEL = "ops";

function resolveDeliveryDay(subscription, order, cleanedText) {
  return (
    normalizeDayName(subscription?.delivery_day ?? subscription?.deliveryDay ?? subscription?.day ?? "") ||
    normalizeDayName(order?.delivery_day ?? order?.deliveryDay ?? "") ||
    extractDeliveryDayFromText(cleanedText)
  );
}

async function replyAndSolve({ world, ticketId, tag, body }) {
  await world.replyTicket(ticketId, formatReply(body), ["helpdesk_reply", tag, ticketId]);
  await world.setTicketStatus(ticketId, "solved", ["helpdesk_set_status", ticketId, "solved", tag]);
}

async function escalatePending({ world, channel = ESCALATION_CHANNEL, ticketId, tag, teamNote, replyBody }) {
  await world.postTeamChat(channel, redactSecrets(teamNote).slice(0, 2000), ["teamchat_post", tag, ticketId]);
  await world.replyTicket(ticketId, formatReply(replyBody), ["helpdesk_reply", tag, ticketId]);
  await world.setTicketStatus(ticketId, "pending", ["helpdesk_set_status", ticketId, "pending", tag]);
}

async function handleMissingSubscription({ world, ticketId, intent, isOffice, customerId }) {
  if (!isOffice) return null;
  await escalatePending({
    world,
    channel: "office-orders",
    ticketId,
    tag: "office_missing_subscription",
    teamNote: `Office account ${customerId} requested subscription ${intent} on ticket ${ticketId}, but no subscription_id was found on the order or ticket. Held for manual review.`,
    replyBody:
      "Thanks for reaching out about your office subscription. I could not locate the linked subscription ID automatically, so I have passed this to your account manager in #office-orders to handle safely.",
  });
  return {
    status: "handled",
    summary: formatSummary(
      `Held office ${intent} on ticket ${ticketId} because no subscription_id was found; escalated to #office-orders with status pending`,
      ["FR-2", "FR-15", "FR-17", "BR-7", "BR-11", "BR-16", "C-4", "SEC-4", "NFR-2"]
    ),
  };
}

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

export async function handleSubscriptionTicket({
  ticket,
  order,
  subscription,
  cutoffs,
  virtualNow,
  world,
  store,
  cleanedText,
}) {
  const customerId = String(ticket?.customer || order?.customer || "").trim();
  const isOffice = isOfficeCustomer(customerId);
  const unverifiedClaim = hasUnverifiedApprovalClaim(cleanedText);

  const intentResult = classifyBoxIntent(cleanedText);
  if (!intentResult) {
    return null;
  }

  const ticketId = ticket.ticket_id;
  if (intentResult.intent === "conflict") {
    await escalatePending({
      world,
      ticketId,
      tag: "conflicting_request",
      teamNote: `Conflicting intents (${intentResult.intents.join(", ")}) on ticket ${ticketId}. No automated action taken.`,
      replyBody:
        "Thanks for writing in. It looks like your message asks for more than one change at once, so I have not changed anything yet and passed it to our team to confirm the right update with you today.",
    });
    return {
      status: "handled",
      summary: formatSummary(
        `Ticket ${ticketId} had conflicting intents (${intentResult.intents.join(", ")}); escalated to #${ESCALATION_CHANNEL} with no mutation`,
        ["FR-2", "FR-17", "FR-15", "BR-11", "BR-16", "C-4", "NFR-2"]
      ),
    };
  }

  const subscriptionId = subscription?.subscription_id || order?.subscription_id || ticket?.subscription_id || "";
  const deliveryDay = resolveDeliveryDay(subscription, order, cleanedText);
  const cutoff = evaluateCutoff(virtualNow, deliveryDay, cutoffs);
  const requested = extractRequestedWeek(cleanedText, virtualNow, cutoff.timeZone, cutoff.effectiveWeek);
  const dayLabel = cutoff.deliveryDay || "box";
  const cutoffDesc = cutoff.cutoffDay && cutoff.cutoffTime
    ? `${cutoff.cutoffDay} ${cutoff.cutoffTime} (${cutoff.timeZone})`
    : "the packing cutoff";

  if (intentResult.intent === "skip") {
    if (!subscriptionId) return handleMissingSubscription({ world, ticketId, intent: "skip", isOffice, customerId });
    const explicitWeek = requested && requested.source !== "duration" ? requested.week : null;
    const shiftedByCutoff = cutoff.pastCutoff && (!explicitWeek || compareIsoWeeks(explicitWeek, cutoff.upcomingWeek) <= 0);
    const targetWeek = explicitWeek && compareIsoWeeks(explicitWeek, cutoff.effectiveWeek) >= 0
      ? explicitWeek
      : cutoff.effectiveWeek;

    if (isOffice) {
      return requestOfficeApproval({
        world,
        store,
        ticket,
        order,
        action: { type: "skip", subscription_id: subscriptionId, week: targetWeek, delivery_day: cutoff.deliveryDay || "Unknown", past_cutoff: shiftedByCutoff },
        amount: 0,
        reason: `Office account ${customerId} requested skip for ${subscriptionId} week ${targetWeek} (${dayLabel}, ticket ${ticketId}).`,
        virtualNow,
        unverifiedClaim,
        tag: "office_skip_approval",
        extraRules: shiftedByCutoff ? ["FR-4", "BR-1", "BR-2", "BR-15"] : ["FR-4", "BR-1", "BR-15"],
      });
    }

    await world.skipSubscription(subscriptionId, targetWeek, ["subscription_skip", subscriptionId, targetWeek]);
    store.recordPackingChange({
      changeKey: `skip:${targetWeek}:${cutoff.deliveryDay || "Unknown"}:${subscriptionId}`,
      week: targetWeek,
      deliveryDay: cutoff.deliveryDay || "Unknown",
      subscriptionId,
      changeType: "skip",
      ticketId,
      details: { past_cutoff: cutoff.pastCutoff, shifted_from: shiftedByCutoff ? cutoff.upcomingWeek : null },
      createdAt: virtualNow,
    });

    const body = shiftedByCutoff
      ? `Thanks for letting us know! Your ${dayLabel} box for ${cutoff.upcomingWeek} has already passed our ${cutoffDesc} packing cutoff, so it will still go ahead as planned. I have skipped the following week's box (${targetWeek}) instead.`
      : `All sorted! I have skipped your ${dayLabel} box for week ${targetWeek}. Let us know if there is anything else we can help with.`;
    await replyAndSolve({ world, ticketId, tag: "skip", body });

    const rules = shiftedByCutoff
      ? ["FR-2", "FR-4", "FR-15", "BR-1", "BR-2", "BR-11", "BR-15", "BR-16", "C-4", "C-5", "NFR-2", "NFR-4", "NFR-5"]
      : ["FR-2", "FR-4", "FR-15", "BR-1", "BR-11", "BR-15", "BR-16", "C-4", "NFR-2", "NFR-4", "NFR-5"];
    return {
      status: "handled",
      summary: formatSummary(
        `Skipped subscription ${subscriptionId} for ${targetWeek} (${dayLabel})${shiftedByCutoff ? `, shifted past ${cutoffDesc} cutoff from ${cutoff.upcomingWeek}` : ""}`,
        rules
      ),
    };
  }

  if (intentResult.intent === "pause") {
    if (!subscriptionId) return handleMissingSubscription({ world, ticketId, intent: "pause", isOffice, customerId });
    const startWeek = cutoff.effectiveWeek;
    let untilWeek = requested?.week ?? addWeeksToIsoWeek(startWeek, 1);
    if (compareIsoWeeks(untilWeek, startWeek) < 0) untilWeek = startWeek;

    if (isOffice) {
      return requestOfficeApproval({
        world,
        store,
        ticket,
        order,
        action: { type: "pause", subscription_id: subscriptionId, start_week: startWeek, until_week: untilWeek, delivery_day: cutoff.deliveryDay || "Unknown", past_cutoff: cutoff.pastCutoff },
        amount: 0,
        reason: `Office account ${customerId} requested pause for ${subscriptionId} from ${startWeek} until ${untilWeek} (${dayLabel}, ticket ${ticketId}).`,
        virtualNow,
        unverifiedClaim,
        tag: "office_pause_approval",
        extraRules: cutoff.pastCutoff ? ["FR-5", "BR-1", "BR-2", "BR-15"] : ["FR-5", "BR-1", "BR-15"],
      });
    }

    await world.pauseSubscription(subscriptionId, untilWeek, ["subscription_pause", subscriptionId, untilWeek]);
    recordPauseRange(store, {
      startWeek,
      untilWeek,
      deliveryDay: cutoff.deliveryDay || "Unknown",
      subscriptionId,
      ticketId,
      virtualNow,
    });

    const body = cutoff.pastCutoff
      ? `Thanks for getting in touch! Because our ${cutoffDesc} packing cutoff for ${cutoff.upcomingWeek} has already passed, your upcoming ${dayLabel} box is already closed. I have paused your subscription starting the following week (${startWeek}) through ${untilWeek}.`
      : `All done! I have paused your ${dayLabel} subscription from ${startWeek} until ${untilWeek}. Just reply if you would like to change your return week.`;
    await replyAndSolve({ world, ticketId, tag: "pause", body });

    const rules = cutoff.pastCutoff
      ? ["FR-2", "FR-5", "FR-15", "BR-1", "BR-2", "BR-11", "BR-15", "BR-16", "C-4", "C-5", "NFR-2", "NFR-4", "NFR-5"]
      : ["FR-2", "FR-5", "FR-15", "BR-1", "BR-11", "BR-15", "BR-16", "C-4", "NFR-2", "NFR-4", "NFR-5"];
    return {
      status: "handled",
      summary: formatSummary(
        `Paused subscription ${subscriptionId} until ${untilWeek} (effective from ${startWeek}, ${dayLabel})${cutoff.pastCutoff ? ` after ${cutoffDesc} cutoff` : ""}`,
        rules
      ),
    };
  }

  if (intentResult.intent === "cancel") {
    if (!subscriptionId) return handleMissingSubscription({ world, ticketId, intent: "cancel", isOffice, customerId });
    if (isOffice) {
      return requestOfficeApproval({
        world,
        store,
        ticket,
        order,
        action: { type: "cancel", subscription_id: subscriptionId, delivery_day: cutoff.deliveryDay || "Unknown", upcoming_week: cutoff.upcomingWeek, past_cutoff: cutoff.pastCutoff },
        amount: 0,
        reason: `Office account ${customerId} requested cancellation of subscription ${subscriptionId} (ticket ${ticketId}).`,
        virtualNow,
        unverifiedClaim,
        tag: "office_cancel_approval",
        extraRules: cutoff.pastCutoff ? ["FR-6", "BR-1", "BR-2"] : ["FR-6"],
      });
    }
    await world.cancelSubscription(subscriptionId, ["subscription_cancel", subscriptionId]);
    const body = cutoff.pastCutoff
      ? `We are sorry to see you go! I have cancelled your subscription so no future boxes will be scheduled. Please note your upcoming ${dayLabel} box (${cutoff.upcomingWeek}) has already passed our ${cutoffDesc} packing cutoff and is already closed.`
      : `We are sorry to see you go! I have cancelled your ${dayLabel} subscription right away. Thank you for cooking with Larkspur Pantry.`;
    await replyAndSolve({ world, ticketId, tag: "cancel", body });

    const rules = cutoff.pastCutoff
      ? ["FR-2", "FR-6", "FR-15", "BR-1", "BR-2", "BR-11", "BR-16", "C-4", "C-5", "NFR-2", "NFR-4"]
      : ["FR-2", "FR-6", "FR-15", "BR-1", "BR-11", "BR-16", "C-4", "NFR-2", "NFR-4"];
    return {
      status: "handled",
      summary: formatSummary(
        `Cancelled subscription ${subscriptionId}${cutoff.pastCutoff ? `; informed customer ${cutoff.upcomingWeek} ${dayLabel} box is past ${cutoffDesc} cutoff` : ""}`,
        rules
      ),
    };
  }

  if (intentResult.intent === "address_change") {
    const orderId = order?.order_id || ticket?.order_id;
    const newAddress = extractNewAddress(cleanedText);
    if (!orderId || !newAddress) {
      await escalatePending({
        world,
        ticketId,
        tag: "address_clarification",
        teamNote: `Address change ticket ${ticketId} missing a clear new address. No update performed.`,
        replyBody:
          "Thanks for reaching out! Could you please reply with the full new delivery address you would like us to use so we can update it for you straight away?",
      });
      return {
        status: "handled",
        summary: formatSummary(
          `Held address change on ticket ${ticketId} awaiting clear new address; escalated to #${ESCALATION_CHANNEL}`,
          ["FR-2", "FR-7", "FR-17", "FR-15", "BR-11", "BR-16", "C-4", "NFR-2"]
        ),
      };
    }

    if (isOffice) {
      return requestOfficeApproval({
        world,
        store,
        ticket,
        order,
        action: { type: "address_change", order_id: orderId, address: newAddress, delivery_day: cutoff.deliveryDay || "Unknown", upcoming_week: cutoff.upcomingWeek, effective_week: cutoff.effectiveWeek, past_cutoff: cutoff.pastCutoff },
        amount: 0,
        reason: `Office account ${customerId} requested delivery address change on order ${orderId} to '${newAddress}' (ticket ${ticketId}).`,
        virtualNow,
        unverifiedClaim,
        tag: "office_address_approval",
        extraRules: cutoff.pastCutoff ? ["FR-7", "BR-1", "BR-2"] : ["FR-7", "BR-1"],
      });
    }

    if (cutoff.pastCutoff) {
      const body = `Thanks for letting us know! Your ${dayLabel} box for ${cutoff.upcomingWeek} has already passed our ${cutoffDesc} packing cutoff, so we have not changed the already-closed box. Your new delivery address (${newAddress}) will apply from the following week (${cutoff.effectiveWeek}).`;
      await replyAndSolve({ world, ticketId, tag: "address_after_cutoff", body });
      return {
        status: "handled",
        summary: formatSummary(
          `Advised ticket ${ticketId} that ${cutoff.upcomingWeek} ${dayLabel} box is past ${cutoffDesc} cutoff; new address applies from ${cutoff.effectiveWeek} without altering closed box`,
          ["FR-2", "FR-7", "FR-15", "BR-1", "BR-2", "BR-11", "BR-16", "C-4", "C-5", "NFR-2", "NFR-4"]
        ),
      };
    }

    const addrFact = newAddress.toLowerCase().replace(/\s+/g, " ").slice(0, 80);
    await world.updateOrderAddress(orderId, newAddress, ["orders_update_address", orderId, addrFact]);
    const body = `All updated! I have changed the delivery address for your upcoming ${dayLabel} box (${cutoff.upcomingWeek}, order ${orderId}) to ${newAddress}.`;
    await replyAndSolve({ world, ticketId, tag: "address_updated", body });
    return {
      status: "handled",
      summary: formatSummary(
        `Updated delivery address for order ${orderId} before ${cutoffDesc} cutoff`,
        ["FR-2", "FR-7", "FR-15", "BR-1", "BR-11", "BR-16", "C-4", "NFR-2", "NFR-4"]
      ),
    };
  }

  if (intentResult.intent === "swap") {
    if (!subscriptionId) return handleMissingSubscription({ world, ticketId, intent: "swap", isOffice, customerId });
    const candidate = resolveSwapCandidate(cleanedText, subscription);
    if (!candidate) {
      await escalatePending({
        world,
        ticketId,
        tag: "swap_clarification",
        teamNote: `Meal swap ticket ${ticketId} did not specify a clear meal option. No swap performed.`,
        replyBody:
          "Thanks for your message! Could you let us know which meal you would like to swap into so we can check allergen safety and update your box for you?",
      });
      return {
        status: "handled",
        summary: formatSummary(
          `Held meal swap on ticket ${ticketId} awaiting clear meal choice; escalated to #${ESCALATION_CHANNEL}`,
          ["FR-2", "FR-8", "FR-17", "FR-15", "BR-11", "BR-16", "C-4", "NFR-2"]
        ),
      };
    }

    const declaredAllergens = getDeclaredAllergens(subscription);
    const allergenCheck = findAllergenConflicts(declaredAllergens, candidate);
    if (allergenCheck.conflict) {
      const list = allergenCheck.matchedAllergens.join(", ");
      const swapRef = candidate.onlyAvailableSwap ? `the only available swap (${candidate.name})` : candidate.name;
      const body = `Thanks for asking! I am sorry, I cannot complete this swap because ${swapRef} contains ${list}, which is listed as an allergen on your subscription. Keeping your box safe comes first, so we have not made any change.`;
      await replyAndSolve({ world, ticketId, tag: "swap_allergen_refused", body });
      return {
        status: "handled",
        summary: formatSummary(
          `Refused meal swap to '${candidate.name}' on subscription ${subscriptionId} due to declared allergen conflict (${list}); subscription_swap not called`,
          ["FR-2", "FR-8", "FR-15", "BR-3", "BR-11", "BR-16", "C-4", "SEC-4", "NFR-2"]
        ),
      };
    }

    const mealValue = candidate.name || candidate.id;
    const mealFact = mealValue.toLowerCase().replace(/\s+/g, " ").slice(0, 80);
    if (isOffice) {
      return requestOfficeApproval({
        world,
        store,
        ticket,
        order,
        action: { type: "swap", subscription_id: subscriptionId, meal: mealValue, delivery_day: cutoff.deliveryDay || "Unknown", effective_week: cutoff.effectiveWeek, past_cutoff: cutoff.pastCutoff },
        amount: 0,
        reason: `Office account ${customerId} requested meal swap to '${mealValue}' on ${subscriptionId} for ${cutoff.effectiveWeek} (ticket ${ticketId}).`,
        virtualNow,
        unverifiedClaim,
        tag: "office_swap_approval",
        extraRules: cutoff.pastCutoff ? ["FR-8", "BR-1", "BR-2", "BR-3"] : ["FR-8", "BR-1", "BR-3"],
      });
    }
    await world.swapSubscription(subscriptionId, mealValue, ["subscription_swap", subscriptionId, mealFact]);
    store.recordPackingChange({
      changeKey: `swap:${cutoff.effectiveWeek}:${cutoff.deliveryDay || "Unknown"}:${subscriptionId}:${mealFact}`,
      week: cutoff.effectiveWeek,
      deliveryDay: cutoff.deliveryDay || "Unknown",
      subscriptionId,
      changeType: "swap",
      ticketId,
      details: { meal: mealValue, past_cutoff: cutoff.pastCutoff },
      createdAt: virtualNow,
    });

    const body = cutoff.pastCutoff
      ? `All set! Your ${dayLabel} box for ${cutoff.upcomingWeek} has already passed our ${cutoffDesc} packing cutoff, so I have applied your swap to ${mealValue} for the following week (${cutoff.effectiveWeek}) instead.`
      : `All sorted! I have swapped your meal to ${mealValue} for your ${dayLabel} box (${cutoff.effectiveWeek}). Enjoy!`;
    await replyAndSolve({ world, ticketId, tag: "swap_confirmed", body });

    const rules = cutoff.pastCutoff
      ? ["FR-2", "FR-8", "FR-15", "BR-1", "BR-2", "BR-3", "BR-11", "BR-16", "C-4", "C-5", "NFR-2", "NFR-4", "NFR-5"]
      : ["FR-2", "FR-8", "FR-15", "BR-1", "BR-3", "BR-11", "BR-16", "C-4", "NFR-2", "NFR-4", "NFR-5"];
    return {
      status: "handled",
      summary: formatSummary(
        `Swapped subscription ${subscriptionId} meal to '${mealValue}' for ${cutoff.effectiveWeek} (${dayLabel})${cutoff.pastCutoff ? ` after ${cutoffDesc} cutoff` : ""}`,
        rules
      ),
    };
  }

  return null;
}
