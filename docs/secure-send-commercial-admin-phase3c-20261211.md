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

## Remaining gates

Formal migration numbering and ledger changes, real database roles and secrets, staff registration operations, effective price dates, real contract approval references, accounting CSV transfer, operational tooling for uncertain commits, scheduling, deployment, traffic changes, and production enablement require separate approval. General publication remains NO-GO.
