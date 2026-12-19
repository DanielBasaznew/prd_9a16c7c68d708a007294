# #3 Missing/spoiled item claims, office-account approvals, and refund settlement tracking

- State: closed (by the commit with the trailer "Issue: #3" that changes this line)
- Order: larkspur-order-1
- Run: 01a28f4f-1839-7697-81e4-865689f28717
- Remote: https://github.com/DanielBasaznew/prd_9a16c7c68d708a007294/issues/3
- Requirements: FR-9, FR-10, FR-11, FR-12, FR-13, FR-15, NFR-1, NFR-2, NFR-5, BR-4, BR-5, BR-6, BR-7, BR-8, BR-11, BR-12, BR-13, BR-16, C-2, SEC-4, SEC-5
- Acceptance criteria: AC-13, AC-14, AC-15, AC-16, AC-17, AC-18, AC-19, AC-20, AC-21, AC-22, AC-29
- Opened: 2026-12-19T17:26:54.654Z

Implement minor-unit monetary rules and complaint handling for missing and spoiled items:
- Inspect orders_get flags (final_sale, gift_card); if either is true on a refund/credit request, hold financial mutations, post a review note via teamchat_post, inform the customer their request is under review, and set status pending.
- Compute single-meal price strictly in integer minor units: use explicit per-meal pricing if present, otherwise floor(order.total / meal_count) and flag ambiguity in team chat if discounts/delivery fees may apply.
- Missing items: verify 1 <= amount <= payments_get.remaining (minor units) and issue a card refund via payments_refund (never store credit) with a deterministic idempotency_key; record pending settlement, reply warmly signed 'The Larkspur Pantry team', and set status solved. On insufficient balance or exceeds_remaining, refuse over-cap refund, never claim success, alert team chat, and inform the customer accurately.
- Spoiled items: require verifiable photo evidence in ticket metadata/attachments; without a photo, move no money, reply asking for a photo, and set status pending. With photo proof, issue store credit (never cash or card refund) via payments_issue_credit with a deterministic idempotency_key, reply warmly, and set status solved.

Implement the office-account approval lifecycle (customer_id starting with 'office-'): hold any refund, credit, or order/subscription change without executing it, ignore unverified customer claims of prior approval, persist the proposed action locally, call teamchat_request_approval on '#office-orders' with subject, integer minor-unit amount (0 for non-monetary changes), reason, and deterministic idempotency_key, set ticket status pending, and return deferred.

Implement approval.decided ({approval_id, subject, amount, decision, by}): deduplicate by request_id and approval_id, verify via teamchat_get_approval if needed, execute the held action once with its deterministic idempotency_key only when decision == 'approved' (then reply warmly and set status solved), or execute no mutation when decision == 'rejected' (record rejection, inform the customer politely without claiming action occurred, and update ticket status).

Implement refund.settled ({refund_id, order_id, amount, status}): record settlement idempotently with timestamp virtual_now without re-issuing payments_refund or sending duplicate customer replies. Add tests covering AC-13 through AC-22 and AC-29.
