# Secure Send commercial administration Phase 3-C candidate

This candidate follows PR #22 comment 7608497795 and the approval in comment 7608653130. It is deliberately outside the formal migration ledger and is not mounted by a production server.

## Transaction and authorization boundary

- Every staff operation verifies the fixed IAP audience and reauthorizes the signed issuer and subject, active staff registration, and the operation-specific permission in the same database transaction.
- Initial registration requires approved organization and user UUIDs, the verified Google issuer and subject, an approval reference, an approved price version, a technical plan, and a canonical policy snapshot. Email alone never establishes identity or membership.
- Contract application starts with the existing organization advisory lock. Organization, actor and target rows, contract rows, plan assignment, allowance event, audit evidence, and operation evidence are processed on one connection and transaction.
- The existing `applyAllowanceInTransaction` path applies the established allowance checks without opening a nested transaction.
- Reuse of an operation ID with the same canonical SHA-256 is a no-op. A different hash is rejected. An uncertain commit must be resolved through the read-only operation lookup before retry or compensation.
- Customer write operations reauthorize the active organization administrator in the same transaction. They are limited to that administrator's organization and enforce sender-seat and last-active-administrator rules.

## Contract schedule

- Contract events are append-only and use JST effective dates. A retroactive insertion is rejected.
- A future event can be cancelled only by an append-only cancellation record. Current assignment data is not rewritten.
- A sender-seat decrease that is below the active sender count is rejected. Users are never selected automatically for suspension.
- Emergency send suspension changes membership permission only; it does not rewrite contract history.

## Billing candidate

- Staff preview derives the amount from the approved contract and price snapshot. Request values cannot assert the amount or special eligibility.
- Full-month, tax-exclusive amounts are used. Proration, discounts, tax, invoice issuance, payment, refunds, additional capacity, and revenue automation are outside this phase.
- The initial finalized statement is version 1. A correction must target the current version and creates exactly the next version under a month-specific advisory lock and operation-id idempotency.
- CSV contains tax-exclusive statement evidence only and applies spreadsheet-formula escaping.

## Candidate UI and mounting

The staff candidate renders organization lists, details, and server-calculated price previews with safe DOM construction. Write routes and UI remain unmounted. Customer administration is confined to the authenticated tenant's membership and usage data. Neither candidate can access file contents, transfer tokens, OTP values, storage secrets, or cross-tenant administration.

## Final operational integration candidate

- An initial `activated` contract starts on its real JST approval date. Its usage period remains the full JST calendar month, approved capacity and price are not prorated, and no retroactive contract event is inserted.
- A `changed` or `ended` event is an append-only reservation for the first day of a future month. Scheduling does not modify the current plan assignment or allowance. The latest future reservation can be cancelled only by an append-only cancellation record.
- The manual monthly-apply endpoint is the first operational adapter. It uses a distinct approved operation, the organization advisory lock, the DB-approved snapshot/policy, and the existing allowance transaction. No scheduler is enabled in this candidate.
- An `ended` monthly event disables sender permissions while preserving memberships, receiving, history, usage, billing and cancellation access.
- Identity registration consumes exactly one pre-approved evidence row bound to organization UUID, operation ID, approval reference, user UUID, Google issuer/subject and email. Email alone is never an identity or tenant join key.
- Customer sender and suspension writes go only through fixed `SECURITY DEFINER` functions. Staff cannot directly mutate the billing current-version pointer. PUBLIC cannot create objects in the application schema or execute the privileged functions.
- Billing CSV evidence includes statement version, approval reference and operation ID. Initial mid-month contracts are included in that month at the unchanged full-month approved price; an `ended` event effective on the next month boundary excludes that next month.
- The responsive candidate management screen uses same-origin JSON routes and safe DOM construction. It remains unmounted and is not a production authorization surface.

## Monthly operating sequence

1. Staff records a separately approved future contract reservation through `POST /api/staff-write/contracts/schedule`.
2. Before its effective date, cancellation uses `POST /api/staff-write/contracts/cancel`; no current allowance is changed.
3. On the JST month boundary, an operator submits a new operation ID and approval reference to `POST /api/staff-write/contracts/monthly-apply`.
4. A lost response is resolved with the read-only operation reconciliation before any retry. A mismatch is STOP; no compensation or automatic duplicate application is attempted.
5. Billing finalization/correction and current CSV remain separate HTTP operations with fixed evidence and append-only statements.

## Remaining gates

Formal migration numbering and ledger changes, real database roles and secrets, staff/identity evidence insertion, effective price dates, real approval references, accounting CSV transfer, scheduler enablement, deployment, traffic changes, and production enablement require separate approval. Revenue-return conditions remain undecided and are not represented by schema, seed, calculation or UI. General publication remains NO-GO.

## Residual-correction boundary

- Entitlement snapshot hashes are generated with the same PostgreSQL `sha256(convert_to(jsonb::text,'UTF8'))` expression enforced by the candidate DDL. The operation hash remains a separate application-level canonical SHA-256 and is never substituted for the database snapshot hash.
- Immediate provisioning accepts the current JST date and grants the unchanged full calendar-month allowance without proration. Future reservations, cancellation, ended application and manual monthly application have isolated HTTP candidates; none is mounted or scheduled.
- Initial administrator creation requires a pre-existing approved identity-evidence row matching approval reference, UUID, verified Google issuer and subject, and email. Evidence acquisition and insertion remain a separately approved operation.
- Customer operation hashes are calculated by the server from organization, actor, action, target, and requested state. Authorization and organization locking occur before a prior global operation ID is examined.
- Billing selection reads the latest non-cancelled event effective at the target JST month boundary, including an `ended` event. An ended month is not billed. Final CSV is read from the authorized current-version pointer, never from an unfinalized preview.
- Separate read, staff-write, and customer-write pool composition is provided only by `createCommercialAdministrationCandidateApp`; no existing Upload or staff server imports or mounts it.
- Production mounting, scheduler activation, approval-evidence insertion, price/eligibility administration and accounting handoff remain separate gates. Read-only operation reconciliation is mandatory after an unknown commit outcome.
