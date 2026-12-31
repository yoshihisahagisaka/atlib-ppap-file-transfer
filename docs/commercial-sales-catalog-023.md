# Secure Send 販売チャネル・料金プラン 023 差分候補

Status: SOURCE_CANDIDATE / isolated PG17 and TypeScript build pending / no staging or production apply.

Base PR #31 head: `59ce1ff25783d9443c94c35ebc2e88e8ceaa158c`.

## Canonical decisions

- Sales channel (`commercial_sales_channels`) and approved pricing plan (`commercial_price_plans`) are independent. Multiple channels can share one plan.
- Seed the existing general (direct) and UN channel only; the discount plan name is generic. Legacy code `un_special` is retained for existing records, not a hardcoded visible grouping. No price version, payment order, contract or invoice record is rewritten. Existing nullable channel attribution resolves via its original immutable price version; new contracts store a channel and an approved price version.
- Existing tax-exclusive tier rules (1–10, 11–50; 51+ quotation), eligibility and JST proration are retained. General unchanged, discount unchanged. Price versions can be appended (future/current effective dates only) but do not override existing contracted price versions. Every newly created non-general plan is eligibility-restricted. Existing approval/eligibility event mechanisms remain mandatory. Channel assignment and plan changes are explicit approved staff operations. No retrospective renaming, deletion, or reassignment; deactivation is outside this change.
- Staff catalog read: existing authenticated billing:preview. Registration: existing signed IAP + same-origin staff-write and DB-side organizations:write AND contracts:write; audit and idempotent identity. No DML by the customer or public.
- Dashboard: dynamically list all master channels, using original contract revision and finalized/corrected billing **line** amounts (not repeating a statement total per line). Unallocated/imbalanced line amounts surface as unknown. Month-end estimate and independently verified live capture subtotal (excluding test; not adjusted for refund/cancellation) are distinct. Never add verified capture totals to finalized revenue. Existing two-key legacy response fields remain only for compatibility; UI uses dynamic list.
- The SubscPay provider fields and existing initial/renewal authorization, stop, cancel and payment confirmation procedures are not changed. New immutable expected orders include channel, rules and eligibility flag; old orders resolve only through the two previously approved immutable rules. No payment API call is part of migration or catalog registration.
- Source candidate only: historical 001–022 SQL and manifest not revised. The existing formal disposable PG17 runner applies 023 only after verified 022 ledger, then executes existing formal fixture extended to demonstrate third channel, plan registration, no cross-role write, existing initial capture, and dynamic aggregation. Expected ledger count: 22. Preserve 023 pre/post protected counts and no provider connection. No new runner or environment.

## Acceptance and release order

1. Apply the candidate diff against the fixed base; check path/sha and diff. Do not overwrite concurrent changes.
2. Run the existing formal PG17 acceptance script once on its authorized disposable VM (existing cached images), after reviewing its exact source and prerequisites. Typecheck/build and the extended fixture must pass. The historical suites that bootstrap only through 011–022 are historical gates, not the new 023 acceptance environment.
3. No staging 023, new image build/scan, deployment, traffic switch or real charge until appropriate release conditions. The static review preview uses synthetic values and its controls do not write.
4. Do not merge or expose the public service while remaining payment/change/refund and public security gates are unresolved.

## Evidence at candidate preparation

- Native Node type-transformation syntax inspection (not full TypeScript compile).
- Existing isolated pure pricing / payment-domain tests plus new generic pricing case: 24 PASS.
- Existing dashboard metric test extended with third channel: 1 PASS.
- UI JS syntax and ID consistency; runner bash syntax. No PostgreSQL executable/dependencies in the preparation environment; actual DDL/ACL and full build not verified here.
