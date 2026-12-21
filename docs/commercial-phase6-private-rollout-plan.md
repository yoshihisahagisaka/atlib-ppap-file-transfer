# Phase 6 private release plan (2026-12-20 JST; no production execution authorization)

## Fixed preflight evidence
Owner read-only/Cleanup PASS. Project atlib-secure-send-stg (747923289662), asia-northeast1,
secure-send-stg-db PG17 ENTERPRISE db-f1-micro 10GiB ZONAL; secure_send_staging
10,049,203 bytes; max_connections=25, reserved_connections=3, all/target clients=1.
RUNNABLE, Connector Enforcement REQUIRED, deletion protection on, IPv4 enabled,
authorized networks 0. Backup disabled, PITR not confirmed, log retention metadata 7 days.
Successful on-demand backup IDs 1797095146310, 1797010759532, 1796526638440 (not fresh backup).
Ledger exact filenames for 001,002,003,004,006–014 (13); checksum column absent.
Five existing login roles unchanged; nine existing listed routines owner send_migrator,
SECURITY DEFINER and no PUBLIC EXECUTE. One active organization and membership,
zero active senders, three transfer groups. Do not reset or delete any existing data.

## Proposed, not approved to apply
- Reuse existing instance; dedicated db-custom-1-3840 (1 vCPU, 3.75 GiB) candidate; keep
  ZONAL/10GiB, existing connector enforcement/deletion protection/network perimeter.
  Confirm availability, cost and downtime before approval; no HA cost commitment implied.
- Daily automated backup at 18:00 UTC (03:00 JST), retention 14 backups, PITR 7 days.
  A new successful on-demand backup is required before any DB changes and fresh
  backup before Migration. No restore over existing instance; a restore drill if needed
  uses isolated target per existing runbook, explicit separate approval.
- Upload pool 5 + customer writer 3 per instance, Download/Scan 5;
  admin read/write 2 each proposed. Cap admin both revision and service policy documented
  separately. Bound other service scale using existing config; no inferred service cap
  from revision annotation. Overlap estimate (old upload 10 + new upload 16 +
  download 10 + scan 10 + old admin 10 + new admin 4) = 60, reserve 20 minimum.
  Gate actual usable connections >=80 before private rollout, and verify actual
  concurrent revision limits, connection usage and headroom; scale limits are not a
  strict instantaneous connection guarantee. Payment/receipt workers still off.
- Existing Cloud Monitoring: connection utilization warning 70%, critical 85%;
  CPU/memory, disk, error/latency, backups and worker errors; use verified existing
  notification channel only. Billing Export: use verified account-level approved
  destination, no fabricated cost and no unapproved exports.
- NOLOGIN candidate roles remain NOLOGIN. Preserve existing LOGIN roles and ACL.
- Follow prior approved Secure Send 4-B exact-ledger/checksum, backup, role/ACL
  separation, transaction + ledger/audit, read-only independent checks. No shared
  migrations directory edits. This package checks numbered candidate originals
  inside disposable PG17, not the real DB. Final formal production migration remains
  blocked by test-only payment/receipt/operations semantics and real DB role bootstrap
  authority. No password, credential, role login, grant or new deployment authorized.
- Reuse existing Cloud Build + Security Gate on changed Upload/Admin images only.
  Pin actual approved digest, 0% private revision, IAP/anonymous denial, existing
  isolation/role checks, Owner UI acceptance, rollback to existing revision.
  No Change Traffic/Merge/Public until separately approved.
- Merchant HTTP only; no REST API contract. Existing verified PoC and 100 JPY test
  policy preserved. Actual result authenticity/correlation and formal receipt info
  still required. Provider ACK != verified capture. No live trigger or payout,
  card mutation, refund, receipt send or automatic retries are implemented.
- Existing official freee paperwork and public corporate website are authoritative.
  Do not fabricate issuer/tax numbers, contact or document details. Test-only
  staff projections are not actual revenue reporting.
