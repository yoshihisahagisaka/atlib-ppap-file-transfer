# Secure Send commercial administration Phase 4-A migration candidate

Status: formal candidate preparation only. This document does not authorize Cloud SQL DDL, role/Secret changes, deployment, merge or publication.

## Fixed baseline and numbering

The Staging read-only evidence in Issue #16 comments 7452486206 and 7453514703 records PostgreSQL 17, database `secure_send_staging`, nine ledger rows named 001/002/003/004/006/007/008/009/010, 17 pre-administration public tables, `send_migrator` ownership and the restricted runtime boundary. Phase 4-A reuses that evidence; it does not reconnect merely to repeat it.

The old files, old validation manifest and nine ledger rows are immutable. The formal candidate adds 011 schema, 012 staff-read ACL and 013 write ACL through `docs/secure-send-commercial-admin-migration-manifest.phase4a.json`. These files remain outside `migrations/`, because the shared runner scans every SQL file and could apply commercial administration DDL to the internal service. The dedicated bundle gate must verify database name, PostgreSQL 17, owner, exact prior ledger names and every byte/hash before application.

## Role and owner gate

`commercial-admin-role-bootstrap.phase4a.sql` is a separately privileged prerequisite. It creates no password or membership and stops if an existing role is privileged or inherits another role. It is never run by the application or `send_migrator`. The schema/ACL transactions run as `send_migrator`, which therefore owns tables, triggers and SECURITY DEFINER functions. PUBLIC schema CREATE and function EXECUTE are revoked. All privileged functions have a fixed `pg_catalog,public` search path; none accepts object names from callers.

Credentials remain separated: staff-read, staff-write and customer-write pools are not Upload runtime credentials. `send_runtime` keeps its existing send/receive ACL and receives no staff table, identity evidence, billing finalization or administration function grant.

## Dedicated apply and unknown outcome

1. Read-only preflight verifies target identity, exact nine-row baseline, no 011-013 rows or colliding objects, owners, role attributes/memberships and backup gate.
2. Verify the manifest locally and in the protected execution workspace.
3. Apply each entry as one transaction with 5-second lock and 60-second statement timeout; insert its ledger name only in that same transaction.
4. Before any retry, query the ledger and complete object/ACL fingerprint. A ledger/object mismatch is STOP. Never infer failure from a lost client response.
5. Reapplication reads all three ledger rows and performs no DDL. It is a no-op, not an `IF NOT EXISTS` repair.
6. Failure rolls back only the current entry. Previously committed entries are not deleted automatically. Restore/forward recovery requires the separately approved backup gate.

## Monthly manual operation

The manual endpoint applies only when `effectiveDate` equals the current JST date and is the first day of that month. It selects the latest effective, non-cancelled contract, so an unchanged continuing contract receives that month's approved full allowance. It rejects past/future months, a second operation for the same organization/month, missing approved snapshot, and a sender-seat decrease below the active count. An effective `ended` event stops senders without requiring an allowance and preserves receiving, cancellation, usage and audit history. Unknown commits use read-only operation reconciliation; blind retry is prohibited.

## Deployment candidate boundary

The unmounted candidate requires separate staff-read, staff-write and customer-write pools. Staff uses the fixed IAP audience; customer writes use the existing commercial SSO tenant session. Same-origin/Fetch Metadata, no-store, request limit, rate limit and safe DOM rendering remain mandatory. Identity evidence insertion, real approval values, monthly scheduler, accounting handoff and management UI mounting remain Phase 4-B or later gates.

## Phase 4-B prerequisites

- new backup and independent restore plan for the exact pre-migration state;
- approved role bootstrap operator and protected Secrets;
- final hashes/tree and read-only preflight immediately before DDL;
- isolated upgrade/no-op/failure/restore/role-negative rehearsal PASS;
- explicit authorization for real Cloud SQL migration and subsequent private environment acceptance.

Issue #13 prices remain unchanged. Revenue-return conditions remain undecided and are not implemented or seeded. General publication remains NO-GO.
