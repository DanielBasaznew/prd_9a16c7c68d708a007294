import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS processed_requests (
  request_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS handled_events (
  event_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_approvals (
  approval_id TEXT PRIMARY KEY,
  ticket_id TEXT,
  subject TEXT,
  order_id TEXT,
  customer_id TEXT,
  amount INTEGER NOT NULL DEFAULT 0,
  action_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  decision TEXT,
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refund_records (
  refund_id TEXT PRIMARY KEY,
  order_id TEXT,
  ticket_id TEXT,
  amount INTEGER,
  status TEXT NOT NULL,
  issued_at TEXT,
  settled_at TEXT
);

CREATE TABLE IF NOT EXISTS packing_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  change_key TEXT UNIQUE NOT NULL,
  week TEXT NOT NULL,
  delivery_day TEXT NOT NULL,
  subscription_id TEXT,
  change_type TEXT NOT NULL,
  ticket_id TEXT,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS filed_reports (
  week TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  filed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ticket_merges (
  merged_ticket_id TEXT PRIMARY KEY,
  canonical_ticket_id TEXT NOT NULL,
  order_id TEXT,
  merged_at TEXT NOT NULL
);
`;

export function createStore(stateDir) {
  if (!stateDir) {
    throw new Error("PRODUCT_STATE_DIR is required to initialize durable state");
  }
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, "box-desk.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA_SQL);

  return {
    dbPath,

    getProcessedRequest(requestId) {
      const row = db
        .prepare("SELECT response_json FROM processed_requests WHERE request_id = ?")
        .get(requestId);
      return row ? JSON.parse(row.response_json) : null;
    },

    saveProcessedRequest(requestId, kind, response, createdAt) {
      db.prepare(
        `INSERT OR IGNORE INTO processed_requests (request_id, kind, status, summary, response_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(requestId, kind, response.status, response.summary, JSON.stringify(response), createdAt);
    },

    getHandledEvent(eventKey) {
      const row = db
        .prepare("SELECT event_key, kind, status, summary, result_json, created_at FROM handled_events WHERE event_key = ?")
        .get(eventKey);
      if (!row) return null;
      return {
        eventKey: row.event_key,
        kind: row.kind,
        status: row.status,
        summary: row.summary,
        result: row.result_json ? JSON.parse(row.result_json) : null,
        createdAt: row.created_at,
      };
    },

    saveHandledEvent(eventKey, kind, status, summary, result, createdAt) {
      db.prepare(
        `INSERT OR REPLACE INTO handled_events (event_key, kind, status, summary, result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(eventKey, kind, status, summary, result ? JSON.stringify(result) : null, createdAt);
    },

    savePendingApproval(record) {
      db.prepare(
        `INSERT OR REPLACE INTO pending_approvals
         (approval_id, ticket_id, subject, order_id, customer_id, amount, action_json, status, decision, decided_by, decided_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        record.approval_id,
        record.ticket_id ?? null,
        record.subject ?? null,
        record.order_id ?? null,
        record.customer_id ?? null,
        record.amount ?? 0,
        record.action ? JSON.stringify(record.action) : null,
        record.status ?? "pending",
        record.decision ?? null,
        record.decided_by ?? null,
        record.decided_at ?? null,
        record.created_at
      );
    },

    getPendingApproval(approvalId) {
      const row = db.prepare("SELECT * FROM pending_approvals WHERE approval_id = ?").get(approvalId);
      if (!row) return null;
      return { ...row, action: row.action_json ? JSON.parse(row.action_json) : null };
    },

    findPendingApprovalBySubject(subject) {
      if (!subject) return null;
      const row = db
        .prepare(
          `SELECT * FROM pending_approvals
           WHERE status = 'pending' AND (subject = ? OR ticket_id = ? OR order_id = ?)
           ORDER BY rowid DESC LIMIT 1`
        )
        .get(subject, subject, subject);
      if (!row) return null;
      return { ...row, action: row.action_json ? JSON.parse(row.action_json) : null };
    },

    recordApprovalDecision(approvalId, decision, decidedBy, decidedAt, extra = {}) {
      const existing = this.getPendingApproval(approvalId);
      if (existing) {
        db.prepare(
          `UPDATE pending_approvals SET status = ?, decision = ?, decided_by = ?, decided_at = ? WHERE approval_id = ?`
        ).run(decision, decision, decidedBy ?? null, decidedAt, approvalId);
      } else {
        this.savePendingApproval({
          approval_id: approvalId,
          subject: extra.subject ?? null,
          amount: extra.amount ?? 0,
          status: decision,
          decision,
          decided_by: decidedBy ?? null,
          decided_at: decidedAt,
          created_at: decidedAt,
        });
      }
    },

    recordRefundIssued(refundId, orderId, ticketId, amount, issuedAt) {
      db.prepare(
        `INSERT OR IGNORE INTO refund_records (refund_id, order_id, ticket_id, amount, status, issued_at, settled_at)
         VALUES (?, ?, ?, ?, 'pending', ?, NULL)`
      ).run(refundId, orderId ?? null, ticketId ?? null, amount ?? null, issuedAt);
    },

    recordRefundSettled(refundId, orderId, amount, settledAt) {
      const existing = db.prepare("SELECT refund_id FROM refund_records WHERE refund_id = ?").get(refundId);
      if (existing) {
        db.prepare(
          `UPDATE refund_records SET status = 'settled', settled_at = COALESCE(settled_at, ?), order_id = COALESCE(order_id, ?), amount = COALESCE(amount, ?) WHERE refund_id = ?`
        ).run(settledAt, orderId ?? null, amount ?? null, refundId);
      } else {
        db.prepare(
          `INSERT INTO refund_records (refund_id, order_id, ticket_id, amount, status, issued_at, settled_at)
           VALUES (?, ?, NULL, ?, 'settled', NULL, ?)`
        ).run(refundId, orderId ?? null, amount ?? null, settledAt);
      }
    },

    getRefundRecord(refundId) {
      return db.prepare("SELECT * FROM refund_records WHERE refund_id = ?").get(refundId) ?? null;
    },

    recordPackingChange({ changeKey, week, deliveryDay, subscriptionId, changeType, ticketId, details, createdAt }) {
      db.prepare(
        `INSERT OR IGNORE INTO packing_changes
         (change_key, week, delivery_day, subscription_id, change_type, ticket_id, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        changeKey,
        week,
        deliveryDay,
        subscriptionId ?? null,
        changeType,
        ticketId ?? null,
        details ? JSON.stringify(details) : null,
        createdAt
      );
    },

    getPackingChangesForWeek(week) {
      return db
        .prepare("SELECT * FROM packing_changes WHERE week = ? ORDER BY id ASC")
        .all(week)
        .map((r) => ({ ...r, details: r.details_json ? JSON.parse(r.details_json) : null }));
    },

    recordFiledReport(week, status, summary, filedAt) {
      db.prepare(
        `INSERT OR REPLACE INTO filed_reports (week, status, summary, filed_at) VALUES (?, ?, ?, ?)`
      ).run(week, status, summary, filedAt);
    },

    getFiledReport(week) {
      return db.prepare("SELECT * FROM filed_reports WHERE week = ?").get(week) ?? null;
    },

    recordTicketMerge(mergedTicketId, canonicalTicketId, orderId, mergedAt) {
      db.prepare(
        `INSERT OR REPLACE INTO ticket_merges (merged_ticket_id, canonical_ticket_id, order_id, merged_at)
         VALUES (?, ?, ?, ?)`
      ).run(mergedTicketId, canonicalTicketId, orderId ?? null, mergedAt);
    },

    getTicketMerge(mergedTicketId) {
      return db.prepare("SELECT * FROM ticket_merges WHERE merged_ticket_id = ?").get(mergedTicketId) ?? null;
    },

    close() {
      db.close();
    },
  };
}
