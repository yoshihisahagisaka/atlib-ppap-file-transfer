# Secure Send commercial operations and billing Fit/Gap (2026-12-06)

## Confirmed responsibility boundary

Secure Send is a standalone service. Sales Tools may link to its URL, but no DB,
API, or session is shared. Secure Send must eventually own operator administration,
customer-company administration, contract history, price versions, monthly billing
finalization, and the immutable entitlement snapshot supplied to the existing
capacity core. This document is design preparation only; it creates no billing DB,
API, UI, role, or price.

The existing send/receive, Google identity, tenant authorization, quota, history,
and audit cores remain unchanged. The future contract layer calculates and approves
an entitlement snapshot; `CommercialUsageService.applyAllowance()` applies that
snapshot. The usage CLI remains a Staging fixture tool, not an operator console.

## Existing asset inventory

| Asset | Fit | Gap / boundary |
| --- | --- | --- |
| `organizations`, `users`, `user_identities`, `memberships` | Active tenant, identity, membership, role, and `can_send` boundary. | No complete operator/customer contract-admin permission model, invitation lifecycle, or billing responsibility. |
| `plan_versions`, `organization_plan_assignments` | Versioned technical limits and sender limit can be attached to an organization. | Not a price list, signed order, contract revision ledger, invoice, or proration engine. |
| `applyAllowance()` and allowance events | Idempotent technical entitlement application with append-only evidence. | Must consume an approved snapshot; it must not calculate prices or decide commercial terms. |
| Sender-limit checks / `canActivateSender()` | Prevent activation over the contracted technical limit. | Contracted sender IDs, active senders, and admin-only identities require explicit lifecycle rules in the future contract layer. |
| Usage/reservation APIs | Reserve/finalize/release bytes, warnings, stop at capacity, anomaly observation. | No monthly financial close, rated line item, correction, credit, refund, or invoice state. |
| Audit and customer history CSV APIs | Tenant-scoped transfer and authorization evidence. | Not a billing ledger or monthly statement export; operator access model still needs design. |
| Existing internal audit UI/routes | Evidence that staff-only views exist in the legacy/internal surface. | Commercial routes deliberately block them. They are not an approved customer or operator administration UI. |
| Other atLIB staff authentication, admin UI, billing assets | Potential reuse candidate. | UNKNOWN in this repository. Their canonical repositories, authorization boundary, and license/operational ownership must be inventoried before reuse. No shared session is allowed. |

## Confirmed charging rules

- Organization base fee plus contracted sender-ID fee.
- Admin-only ID is free and consumes no sender seat.
- An admin who is also a sender consumes one sender seat.
- Recipients are free.
- Shared capacity is contracted sender IDs multiplied by 5 GB.
- Issue #13 remains the price source: general 1–10 base JPY 1,500 plus JPY 300/sender; 11–50 base JPY 3,000 plus JPY 300/sender; 51+ quote. UN special 1–10 base JPY 1,200 plus JPY 200/sender; 11–50 base JPY 2,500 plus JPY 200/sender; 51+ quote. Values are monthly and tax-exclusive as recorded there.

A future immutable price version must identify the channel/eligibility, tier,
currency, tax treatment, effective dates, base price, sender unit price, and approval
source. A contract revision selects a price version and sender count. A separately
approved entitlement snapshot derives sender limit and capacity, without embedding
invoice calculation in the quota service.

## Required future commercial records (design inputs, not implementation)

- Contract/order and revision history with effective dates and approval source.
- Immutable price versions, channel/eligibility, and tier/quote reference.
- Contracted sender count distinct from currently active `can_send` memberships.
- Entitlement snapshot hash and linkage to the resulting plan assignment/allowance.
- Monthly statement, immutable line items, close/reopen/correction controls, and
  payment reference outside the usage-event ledger.
- Additional-capacity order and entitlement adjustment.
- Discount rule/version and explicit application evidence.
- Separate atLIB operator roles and customer organization-admin roles, with
  least-privilege APIs and audit events.

## Unknowns and STOP items

The following must not be inferred from test fixtures: partial-month/proration rules,
billing start/change/cancellation dates, additional-capacity unit price and expiry,
discounts (including the unapproved Guard bundle candidate), initial fee, payment
method/timing, tax display/rounding, refunds/credits, quote procedure, and the exact
scope/proof of UN eligibility. Formal UI and API design also requires approved staff
authentication assets and a threat/tenant-boundary review.

Until those decisions exist, the Staging E2E snapshot is non-billable test data and
must not be described as a commercial contract. General publication remains NO-GO.

## Administration design handoff

No administration UI or billing schema is implemented by this gate. The next
central design should retain PostgreSQL, server-rendered/static HTML and JavaScript,
and Express where they fit the existing service. The minimum navigation is:

- atLIB operator: Home, Organizations, Billing, Settings;
- customer organization: Usage, Users, Send history / Audit.

The organization detail should aggregate the approved contract revision, contracted
sender count, active sender count, capacity/usage and audit references without
turning the Staging fixture CLI into a management API. Initial scope excludes invoice
issuance, payment processing, complex order workflows, extra services and a new
billing platform. Before implementation, central design must select existing staff
authentication assets and approve the smallest schema/API permission model. The
Issue #13 price source, sender-ID charging, free admin-only IDs, free recipients and
Sales Tools URL-only boundary remain unchanged.
