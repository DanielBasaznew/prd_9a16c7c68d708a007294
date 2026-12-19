# #2 Subscription changes, address updates, packing cutoffs, allergen checks, and weekly packing report

- State: closed (by the commit with the trailer "Issue: #2" that changes this line)
- Order: larkspur-order-1
- Run: 01a28f4f-1839-7697-81e4-865689f28717
- Remote: https://github.com/DanielBasaznew/prd_9a16c7c68d708a007294/issues/2
- Requirements: FR-4, FR-5, FR-6, FR-7, FR-8, FR-14, FR-15, NFR-4, NFR-5, BR-1, BR-2, BR-3, BR-10, BR-11, BR-15, BR-16, C-5, SEC-4
- Acceptance criteria: AC-5, AC-6, AC-7, AC-8, AC-9, AC-10, AC-11, AC-12, AC-23
- Opened: 2026-12-19T17:26:54.654Z

Implement delivery-day packing cutoff evaluation using virtual_now converted to the kitchen timezone returned by kitchen_get_cutoffs (default Europe/Dublin): Tuesday boxes close Sunday 18:00, Thursday boxes close Tuesday 18:00, and Saturday boxes close Thursday 18:00. Ignore the outdated 48-hour 'Changing your box' public policy page. Use ISO week format (YYYY-Www) for week and until_week parameters, shifting effective weeks to the following week whenever virtual_now >= cutoff.

Implement household (non-office) handlers for:
- Subscription skip (subscription_skip): apply to upcoming week before cutoff or following week at/after cutoff, explain clearly, reply signed 'The Larkspur Pantry team', set status solved.
- Subscription pause (subscription_pause with until_week): shift start week to following week if at/after cutoff, reply warmly, set status solved.
- Subscription cancel (subscription_cancel): cancel subscription and inform the customer if the already-closed box is past cutoff, reply warmly, set status solved.
- Delivery address change (orders_update_address): apply before cutoff or apply/advise for the following week after cutoff, reply warmly, set status solved.
- Meal swap (subscription_swap): normalize declared subscription allergens from orders_get_subscription and requested meal identifiers/ingredients (case-insensitive, trimmed); refuse the swap without calling subscription_swap if any allergen conflicts and explain why warmly.

Persist every successful skip, pause, and swap locally keyed by ISO week (YYYY-Www), delivery day (Tuesday, Thursday, Saturday), and subscription_id. Implement the schedule.packing_report handler: determine the target week (payload.week if provided, otherwise previous ISO week relative to virtual_now in Irish time), aggregate skips, pauses, and swaps per delivery day, file once via kitchen_file_packing_report with a deterministic idempotency_key scoped to that week, and record the report as filed to prevent duplicate filings. Add tests covering AC-5 through AC-12 and AC-23.
