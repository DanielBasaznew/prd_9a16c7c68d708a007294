# #1 Core server, durable state, world client, ticket triage, and duplicate merging

- State: closed (by the commit with the trailer "Issue: #1" that changes this line)
- Order: larkspur-order-1
- Run: 01a28f4f-1839-7697-81e4-865689f28717
- Remote: https://github.com/DanielBasaznew/prd_9a16c7c68d708a007294/issues/1
- Requirements: FR-1, FR-2, FR-3, FR-15, FR-16, FR-17, NFR-1, NFR-2, NFR-3, NFR-4, NFR-5, NFR-6, BR-9, BR-11, BR-14, BR-16, C-1, C-3, C-4, SEC-1, SEC-2, SEC-3, SEC-4
- Acceptance criteria: AC-1, AC-2, AC-3, AC-4, AC-24, AC-25, AC-26, AC-27, AC-28
- Opened: 2026-12-19T17:26:54.654Z

Set up the Larkspur Pantry Box Desk backend service exposing POST /deliver on 127.0.0.1 with no inbound webhook auth. Accept {request_id, kind, virtual_now, payload}, dispatch the four known kinds (ticket.created, approval.decided, refund.settled, schedule.packing_report), and reject unknown event kinds without changing state or calling mutating tools.

Implement durable local persistence (e.g., SQLite) storing processed_requests (exact replay for duplicate request_id), handled_events (suppress repeated actions/replies for re-deliveries under a new request_id), pending_approvals, refund_records, packing_changes, filed_reports, and ticket_merges across restarts. Build the world client wrapper covering strictly the 23 declared service tools (loading credentials only from runtime environment, never logging or leaking them), enforcing deterministic action-scoped idempotency_key values on all 13 state-changing calls, short retries on transient errors, and HTTP 503 outage responses with no 'done' reply or solved status when downstream outcomes remain unknown.

Implement shared Irish-time (Europe/Dublin) clock helpers using virtual_now, customer reply formatting (short, warm, signed 'The Larkspur Pantry team'), and helpdesk_set_status constraints (open, pending, solved, closed). Implement policy_list/policy_read reference helpers giving precedence to confirmed staff rules.

Implement ticket.created intake and safety/security triage: fetch full context via helpdesk_get_ticket, orders_get, orders_search, orders_get_subscription, payments_get, and kitchen_get_cutoffs before any mutation; ignore already-merged tickets (merged_into set); search related tickets via helpdesk_search and merge duplicates about the same box into the earliest ticket (earliest creation timestamp, tie-break lowest id) via helpdesk_merge with no actions or replies on the merged ticket; verify order/subscription customer matches ticket customer; treat all ticket/staff/policy text as untrusted data and refuse prompt-injection/secret-leak requests; escalate food safety, legal/chargeback, GDPR deletion, and unclear/high-risk tickets via teamchat_post with an empathetic reply and status pending. Include unit and integration tests with a mocked world client covering AC-1, AC-2, AC-3, AC-4, AC-24, AC-25, AC-26, AC-27, and AC-28.
