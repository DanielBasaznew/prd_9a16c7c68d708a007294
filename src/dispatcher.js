import { formatSummary, getPreviousIsoWeek } from "./helpers.js";
import { handleTicketCreated } from "./handlers/ticketCreated.js";

export const KNOWN_KINDS = new Set([
  "ticket.created",
  "approval.decided",
  "refund.settled",
  "schedule.packing_report",
]);

function deriveEventKey(kind, payload, virtualNow) {
  switch (kind) {
    case "ticket.created":
      return payload?.ticket_id ? `ticket:${payload.ticket_id}` : null;
    case "approval.decided":
      return payload?.approval_id ? `approval:${payload.approval_id}` : null;
    case "refund.settled":
      return payload?.refund_id ? `refund:${payload.refund_id}` : null;
    case "schedule.packing_report": {
      const week = payload?.week ? String(payload.week).trim() : getPreviousIsoWeek(virtualNow);
      return `report:${week}`;
    }
    default:
      return null;
  }
}

export function createDispatcher({ world, store, onTriagedTicket }) {
  return async function deliver(delivery) {
    const requestId = String(delivery?.request_id ?? "").trim();
    const kind = String(delivery?.kind ?? "").trim();
    const virtualNow = String(delivery?.virtual_now ?? "").trim();
    const payload = delivery?.payload && typeof delivery.payload === "object" ? delivery.payload : {};

    // Reject unknown event kinds without changing stored state or calling tools (FR-1, C-3, AC-1).
    if (!KNOWN_KINDS.has(kind)) {
      return {
        status: "rejected",
        summary: formatSummary(
          `Unknown delivery kind '${kind || "(empty)"}'; rejected without state changes or tool calls`,
          ["FR-1", "C-3"]
        ),
      };
    }

    if (!requestId || !virtualNow) {
      return {
        status: "rejected",
        summary: formatSummary(
          "Delivery missing required request_id or virtual_now field",
          ["FR-1", "NFR-4"]
        ),
      };
    }

    // Exact replay for duplicate request_id (NFR-1, NFR-5, AC-24).
    const priorRequest = store.getProcessedRequest(requestId);
    if (priorRequest) {
      return priorRequest;
    }

    // Suppress repeated actions/replies for re-deliveries under a new request_id (NFR-1, NFR-5, AC-24).
    const eventKey = deriveEventKey(kind, payload, virtualNow);
    if (eventKey) {
      const priorEvent = store.getHandledEvent(eventKey);
      if (priorEvent) {
        const replayed = {
          status: priorEvent.status,
          summary: priorEvent.summary,
        };
        store.saveProcessedRequest(requestId, kind, replayed, virtualNow);
        return replayed;
      }
    }

    let response;
    if (kind === "ticket.created") {
      response = await handleTicketCreated({
        payload,
        virtualNow,
        world,
        store,
        onTriagedTicket,
      });
    } else if (kind === "approval.decided") {
      const approvalId = String(payload?.approval_id ?? "").trim();
      const decision = String(payload?.decision ?? "").trim();
      if (!approvalId) {
        response = {
          status: "rejected",
          summary: formatSummary("approval.decided payload is missing approval_id", ["FR-1"]),
        };
      } else {
        store.recordApprovalDecision(approvalId, decision || "unknown", payload?.by, virtualNow, {
          subject: payload?.subject,
          amount: Number.isFinite(Number(payload?.amount)) ? Math.trunc(Number(payload.amount)) : 0,
        });
        response = {
          status: "handled",
          summary: formatSummary(
            `Recorded approval.decided for ${approvalId} with decision '${decision || "unknown"}'`,
            ["FR-1", "NFR-1", "NFR-5"]
          ),
        };
      }
    } else if (kind === "refund.settled") {
      const refundId = String(payload?.refund_id ?? "").trim();
      if (!refundId) {
        response = {
          status: "rejected",
          summary: formatSummary("refund.settled payload is missing refund_id", ["FR-1"]),
        };
      } else {
        const amount = Number.isFinite(Number(payload?.amount)) ? Math.trunc(Number(payload.amount)) : null;
        store.recordRefundSettled(refundId, payload?.order_id ? String(payload.order_id) : null, amount, virtualNow);
        response = {
          status: "handled",
          summary: formatSummary(
            `Recorded settlement for refund ${refundId} without repeating refunds or notifications`,
            ["FR-1", "NFR-1", "NFR-5"]
          ),
        };
      }
    } else if (kind === "schedule.packing_report") {
      const week = payload?.week ? String(payload.week).trim() : getPreviousIsoWeek(virtualNow);
      response = {
        status: "handled",
        summary: formatSummary(
          `Accepted schedule.packing_report for week ${week}; awaiting report filing handler`,
          ["FR-1", "NFR-4", "NFR-5"]
        ),
      };
    }

    if (eventKey && response.status !== "rejected") {
      store.saveHandledEvent(eventKey, kind, response.status, response.summary, null, virtualNow);
    }
    store.saveProcessedRequest(requestId, kind, response, virtualNow);
    return response;
  };
}
