# Secure Send commercial administration Phase 3-A

Status: isolated implementation candidate. No Cloud, production DB, migration ledger, IAM, deploy, billing finalization or publication change.

## Canonical and reused assets

- Parent: Draft PR #21 `ca3b3cde57a979ad6d85c0b59ae96cf8e5cf9d82`.
- Decisions: Issues #12/#13/#14/#16 and the operations/billing Fit/Gap dated 2026-12-06.
- Reused authorization: verified `issuer + subject`, active organization/user/membership, per-request resolution, `assertCustomerAdmin`, Origin/CSRF boundary, `/api/usage` and `/api/audit-logs`.
- Reused technical capacity: `plan_versions`, assignments, usage periods/events and the existing allowance service. Contracted seats, not active sender count, drive the price preview and full-month capacity.
- Fixed validation ledger remains unchanged. The Phase 3-A SQL file is outside `migrations/` and is not in the manifest.

## Implemented isolated slice

`commercialPricing.ts` is a pure tax-exclusive preview. It accepts only the two Issue #13 candidate version IDs and contracted sender seats. Boundaries 1/10/11/50 calculate integer JPY and `5,000,000,000 * seats`; 51+ returns `QUOTE_REQUIRED`. UN special pricing requires an explicit eligibility approval input. It does not calculate tax, proration, discounts, extra capacity, initial fees, payment or invoice finalization.

`GET /api/management/users` is mounted before the existing commercial `/api` catch-all. Existing commercial session middleware re-resolves membership on every request; the new router then requires customer admin. SQL binds the resolved organization ID and returns only user ID, user/membership status, role, `canSend` and creation time. Query-selected organization IDs are rejected. Responses are paged and `no-store`; issuer, subject, email, token and secrets are excluded.

The unmounted `public/commercial-management-candidate` page demonstrates the existing HTML/JavaScript/blue UI approach. It uses `textContent`, no inline script, a restrictive CSP and read-only endpoints. It is deliberately not served by `upload-server.ts` and therefore cannot become an environment feature through this branch alone.

## Staff boundary: Fit / Gap / STOP

Fit: `iapGoogleIdentity.ts` already verifies ES256, Google IAP issuer, a fixed audience, token lifetime, Google identity source and an allowed operator. This is reusable cryptographic verification.

Gap: no approved Secure Send staff service, dedicated audience, staff principal registration procedure or permission administration exists. Searches of the repository found no external shared staff asset suitable for importing. Customer `admin` must never imply staff access.

STOP: `/operator` routes and UI are not mounted. A later gate must approve a separate entrypoint/service, fixed service audience, registered staff `issuer + subject`, explicit permission rows, per-request database revalidation, Origin/CSRF controls and least-privilege read-only ACL. The staging identity-observation feature and Sales Tools session must not be reused as staff authentication.

## Update design (not implemented)

For sender activation or future contract application: acquire advisory lock `send-usage:<organization>`; lock the organization row; revalidate actor and target membership; verify active next-period contract/assignment/period; count active senders; apply `canActivateSender`; update and append audit in the same transaction. Protect the last active admin, reject self-escalation, tenant crossing and customer contract changes, and never let customer admin alter global user status.

The existing allowance store owns its transaction. A future write slice must expose a transaction-bound internal operation or prove an equivalent precondition hook; it must not nest a second connection/lock or claim atomicity across partial commits. An operation key, canonical hash and append-only evidence are required for unknown COMMIT reconciliation. Initial contract changes are next-period only because same-period plan/seat/capacity reduction remains a separate business and technical decision.

## Schema candidate and review points

The non-applied SQL proposes registered staff principals/permissions, approved price versions, non-overlapping contract revisions, immutable entitlement snapshots, and versioned billing statements/lines with organization-qualified keys. Review must decide migration numbering, `btree_gist` availability, append-only triggers, role/ACL names, effective dates, price seeding, UN eligibility proof, tax/proration/cancellation/correction rules and whether statement previews should be persisted at all.

No real contract, price seed or fixture promotion is included. Billing finalization remains disabled.
