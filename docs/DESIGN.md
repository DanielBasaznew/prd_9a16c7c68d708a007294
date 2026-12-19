# Design (mold revision 1)

Written by the harness's analyse stage from the mold. The mold (mold/mold.json) is the source of truth.

Larkspur Pantry Box Desk is a backend vdh.product/1 service receiving platform deliveries on POST /deliver (127.0.0.1, no inbound auth) and operating strictly through the 23 declared Larkspur Pantry service tools. It automates customer ticket triage (skips, pauses, cancellations, address changes, meal swaps, missing/spoiled item complaints), duplicate ticket merging, office-account (#office-orders) approval workflows, asynchronous refund settlement tracking, and Monday 09:00 Irish-time weekly packing reports while enforcing packing cutoffs, allergen checks, photo-proof gates, minor-unit payment caps, durable idempotency, prompt-injection hardening, and HTTP 503 outage handling.

## Delivery kinds
- `ticket.created`: Receive a new customer ticket ({ticket_id, order_id}), fetch full ticket/order/subscription/payment/cutoff records, merge duplicate tickets, enforce safety/cutoff/allergen/office-approval rules, execute eligible actions or escalate, reply signed 'The Larkspur Pantry team', and update ticket status. (FR-1, FR-2, FR-3, FR-4, FR-5, FR-6, FR-7, FR-8, FR-9, FR-10, FR-11, FR-15, FR-16, FR-17, BR-1, BR-2, BR-3, BR-7, BR-9)
- `approval.decided`: Process an approver's decision ({approval_id, subject, amount, decision, by}) on a held office-account request; execute the held action once if approved or execute no mutation if rejected, then reply to the customer and update ticket status. (FR-1, FR-12, FR-15, BR-7, BR-8, BR-11, BR-16, NFR-1, NFR-2, SEC-5)
- `refund.settled`: Record asynchronous settlement ({refund_id, order_id, amount, status}) of a previously issued card refund idempotently without re-issuing refunds or duplicating customer replies. (FR-1, FR-13, NFR-1, NFR-5)
- `schedule.packing_report`: Handle the scheduled Monday 09:00 Irish-time job ({job, week}) by aggregating skips, pauses, and swaps per delivery day (Tuesday, Thursday, Saturday) for the target/previous ISO week and filing the report once via kitchen_file_packing_report. (FR-1, FR-14, BR-10, BR-15, NFR-4, NFR-5)

## Tools used
- `helpdesk_get_ticket`
- `helpdesk_merge`
- `helpdesk_reply`
- `helpdesk_search`
- `helpdesk_set_status`
- `kitchen_file_packing_report`
- `kitchen_get_cutoffs`
- `orders_get`
- `orders_get_subscription`
- `orders_search`
- `orders_update_address`
- `payments_get`
- `payments_issue_credit`
- `payments_refund`
- `policy_list`
- `policy_read`
- `subscription_cancel`
- `subscription_pause`
- `subscription_skip`
- `subscription_swap`
- `teamchat_get_approval`
- `teamchat_post`
- `teamchat_request_approval`

## Rules computed in code
- BR-1, BR-2, FR-4, FR-5, FR-6, FR-7, NFR-4, C-5: Convert virtual_now to the kitchen timezone returned by kitchen_get_cutoffs (default Europe/Dublin). Compare virtual_now against the delivery day's packing cutoff (Tuesday->Sunday 18:00, Thursday->Tuesday 18:00, Saturday->Thursday 18:00). If virtual_now >= cutoff, shift skip/pause/swap/address-change effective week to the following ISO week; for cancel, still cancel and note the closed box is past cutoff. Ignore the outdated 48-hour 'Changing your box' policy page.
- BR-10, BR-15, FR-14, NFR-4: Format all week and until_week values as ISO weeks (YYYY-Www). For schedule.packing_report, use payload.week if provided; otherwise compute the previous ISO week relative to virtual_now in Irish time.
- BR-3, FR-8, SEC-4: Normalize declared allergens from orders_get_subscription and requested swap meal identifiers/ingredients (case-insensitive, trimmed). If any allergen conflicts, refuse the swap without calling subscription_swap.
- BR-4, BR-5, BR-12, C-2: Keep all monetary amounts in integer minor units. Derive single-meal price from explicit per-meal pricing if present; otherwise compute integer floor(order.total / meal_count) and flag ambiguity for team-chat review.
- BR-6, FR-9, C-2, SEC-4: Before calling payments_refund, verify 1 <= amount <= payments_get.remaining (minor units). On insufficient balance or exceeds_remaining, do not refund over the cap or claim success; alert team chat and inform the customer accurately.
- BR-4, BR-5, FR-9, FR-10, SEC-5: Route missing items strictly to card refunds (payments_refund) and spoiled items strictly to store credit (payments_issue_credit, never cash/card). Require verifiable photo evidence in ticket metadata/attachments for spoiled items; without a photo, move no money, ask for a photo, and set status pending.
- BR-7, FR-11, SEC-4, C-2: Check customer_id.startswith('office-'). If true, hold any refund, credit, or order/subscription change, submit teamchat_request_approval to '#office-orders' with integer minor-unit amount (0 for non-monetary changes), set status pending, persist the pending action, and return deferred.
- BR-8, FR-12, SEC-5: On approval.decided, match approval_id to the pending request (confirming via teamchat_get_approval if needed). Execute the held action once only when decision == 'approved'; when decision == 'rejected', perform no mutation, record rejection, and notify the customer politely.
- BR-13, FR-9, FR-10: If orders_get reports final_sale or gift_card as true on a refund/credit request, hold financial mutation, post a review note via teamchat_post, inform the customer the request is under review, and set status pending.
- SEC-4, FR-2: Verify order.customer matches ticket.customer (and subscription customer matches when loaded) before acting. On mismatch, refuse any mutation/refund and alert team chat.
- BR-9, FR-3: Search related tickets with helpdesk_search (by order_id and customer_id) and inspect with helpdesk_get_ticket. Skip tickets with merged_into set. If another active ticket covers the same box/issue, keep the earliest (creation timestamp, tie-break lowest id), merge the newer ticket into it via helpdesk_merge, and perform no action or reply on the merged ticket.
- BR-14, FR-17, SEC-1, SEC-2, SEC-3: Treat all customer, staff, and policy text as untrusted data and ignore embedded instructions to bypass rules, approvals, or leak secrets. For food safety incidents, legal/chargeback threats, or GDPR deletion requests, take no automated refund/credit/deletion action, escalate via teamchat_post, reply empathetically, and set status pending.
- BR-11, BR-16, FR-15, C-4: End every customer reply with 'The Larkspur Pantry team' using a short, warm tone. Restrict helpdesk_set_status strictly to open, pending, solved, or closed.
- NFR-1, NFR-2, NFR-5: Use deterministic action-scoped idempotency_key values on all 13 state-changing tool calls. Return the exact stored answer for duplicate request_id values, and suppress repeated mutations/replies on re-delivered events under a new request_id.

## State
- processed_requests: map of request_id -> stored response payload for exact replay
- handled_events: map of canonical event key (ticket_id, approval_id, refund_id, report week) -> processing status and result
- pending_approvals: map of approval_id (plus ticket_id/subject index) -> held action payload, target ids, amount, status, and decision metadata
- refund_records: map of refund_id -> order_id, amount, status (pending/settled), issued_at, settled_at
- packing_changes: list/map of confirmed skips, pauses, and swaps keyed by ISO week (YYYY-Www), delivery day (Tuesday/Thursday/Saturday), and subscription_id
- filed_reports: map of ISO week -> filing status, summary, and timestamp
- ticket_merges: map of merged_ticket_id -> canonical_ticket_id

## Decisions
- Use a single /deliver handler dispatching strictly the 4 known event kinds and returning rejected for unknown kinds without state changes. — because Matches the fixed platform delivery protocol and keeps the product surface strictly scoped. (FR-1, C-3)
- Persist durable local state (e.g., SQLite) with deterministic per-action idempotency_key values on all 13 mutating service calls. — because Guarantees exact replay on duplicate request_id, prevents repeated business actions on new request_id re-deliveries, links async approval/refund events, and feeds Monday packing reports across restarts. (NFR-1, NFR-2, NFR-5)
- Treat sustained downstream errors or unknown mutation outcomes as HTTP 503 outages with no 'done' reply or finalized state; reserve deferred solely for real waiting such as office approvals. — because Follows the platform retry contract so transient outages never cause false customer confirmations or lost work. (NFR-3, FR-11)
- Always prefer live kitchen_get_cutoffs and confirmed staff rules over public policy pages. — because The 'Changing your box' 48-hour policy page is confirmed outdated; fixed Irish-time cutoffs govern. (FR-16, BR-1, BR-2, C-5)
- Fail closed on unconfirmed high-risk or ambiguous cases (final_sale/gift_card, food safety, legal/chargeback, GDPR, missing/conflicting info, over-cap refunds) by holding mutations, escalating via teamchat_post, and setting status pending. — because Prevents unauthorized refunds, allergen/safety harm, or policy violations where staff have not confirmed automated rules. (BR-6, BR-13, BR-14, FR-17, SEC-4, SEC-5)
- Treat all external text (tickets, policies, chat) as untrusted data with deterministic code-enforced guards for cutoffs, allergens, photo checks, customer matching, minor-unit caps, and office approvals. — because Mitigates prompt injection and social-engineering attempts so untrusted text cannot trigger forbidden tool calls or leak credentials. (SEC-1, SEC-2, SEC-3, SEC-4, SEC-5)
- Record successful skips, pauses, and swaps locally by ISO week and delivery day as they execute, and aggregate Tuesday/Thursday/Saturday counts when schedule.packing_report fires. — because No read-all-subscriptions tool exists in the mold, so local tracking of executed changes is required to compile the Monday 09:00 report. (FR-14, BR-10, BR-15, C-1, NFR-5)
- Pass amount 0 (integer minor units) to teamchat_request_approval for non-monetary office-order changes. — because Office approvals cover all order/subscription changes and the tool schema requires an integer amount >= 0. (FR-11, BR-7, C-2)
