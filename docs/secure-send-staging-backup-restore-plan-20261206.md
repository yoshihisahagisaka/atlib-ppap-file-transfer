# Secure Send Staging backup restore rehearsal plan

Planning only. This document does not authorize instance creation, restore, IAM/Secret/network changes, SQL writes, or deletion. The source `secure-send-stg-db` must never be selected as the restore destination.

## Fixed evidence and scope

- Project: `atlib-secure-send-stg`
- Source instance: `secure-send-stg-db`
- Fixed standard backup ID: `1796526638440`
- Observed backup: `SUCCESSFUL`, `ON_DEMAND`, PostgreSQL 17, completed 2026-12-06 03:11:39 UTC
- Source shape: `asia-northeast1`, zonal, `db-f1-micro`, 10 GiB PD SSD, Connector Enforcement `REQUIRED`, public IP with zero authorized networks
- Candidate target ID: `secure-send-stg-restore-20261206-<approved-operation-suffix>`

Google documents that a backup can be restored to a new instance, that the new target must use the same database major version, and that specifying networking flags replaces the complete `ipConfiguration` rather than merging it. Source: <https://cloud.google.com/sql/docs/postgres/backup-recovery/restoring>.

## Separate execution Gate

1. Obtain explicit approval for the target ID, operator, four-hour maximum window, estimated cost, validation queries, and deletion.
2. Re-read the source and backup metadata. STOP unless the source name and fixed backup ID above match, the backup remains `SUCCESSFUL`, and the target ID does not exist.
3. Record a source/target distinction check in the protected operation record. The restore destination must be the new candidate ID; never use `secure-send-stg-db` or any existing instance.
4. Restore backup `1796526638440` to the new instance in project `atlib-secure-send-stg`, region `asia-northeast1`, PostgreSQL 17, zonal `db-f1-micro`, and at least 10 GiB SSD. Use the official `gcloud sql backups restore BACKUP_ID --restore-instance=TARGET --backup-instance=SOURCE` workflow only after reviewing its full effective settings.
5. Preserve an empty authorized-network list and Connector Enforcement `REQUIRED`. Do not attach Cloud Run, add a VPC/private address, create a new IAM binding, or change the source. If networking flags are supplied, explicitly supply the complete reviewed IP configuration because Cloud SQL replaces the block.
6. Disable scheduled target backups/PITR for this short-lived rehearsal unless the approval explicitly requires them. Enable deletion protection during validation; removing it and deleting the target are separate approved cleanup actions.
7. Connect only through Cloud SQL Auth Proxy using existing approved operator access and the restored `send_readonly`/`send_migrator` credentials from existing Staging Secret Manager. Do not print or copy credentials and do not create a new Secret or DB role.

## Read-only acceptance

Run `BEGIN READ ONLY` with timeouts and record only names, counts, booleans, and hashes:

- `current_database`, PostgreSQL 17 and expected database owner `send_migrator`
- exact nine-row migration ledger and approved filenames
- exactly 17 ordinary public tables
- required Identity tables: `organizations`, `users`, `user_identities`, `memberships`
- table owners and role attributes
- `send_readonly` default read-only state and SELECT-only effective ACL
- `send_runtime` restricted boundary, including no schema/database CREATE and no unauthorized Identity DML
- `send_migrator` fixture/rollback privileges using `scripts/validation/commercial-identity-fixture-acl-preflight.sql`
- zero SQL writes; no registration, rollback, migration, repair, ANALYZE, or test DML

Any ledger/table/owner/ACL difference is FAIL and STOP. Do not repair the restored instance during the rehearsal and do not infer that the source changed.

## Cost envelope

The public Tokyo shared-core price displayed on 2026-12-06 is USD 0.0105 per `db-f1-micro` instance-hour. SSD storage is USD 0.000232877 per GiB-hour, so 10 GiB adds about USD 0.00233/hour. The base temporary target is therefore about USD 0.01283/hour; a four-hour validation window is about USD 0.0513 before any public IPv4, backup, or network charges. As a conservative ceiling, including the published USD 0.01/hour idle IPv4 item gives about USD 0.02283/hour or USD 0.0913 for four hours. Confirm the current billing-account currency/SKUs at approval time. Source: <https://cloud.google.com/sql/pricing>.

## Cleanup and STOP conditions

Delete only the independently named restore target after all of the following are recorded: validation result, operation ID, target ID, source/backup IDs, no consumers/endpoints, and explicit cleanup approval. First remove target deletion protection, then delete the target, and finally prove the target is absent while `secure-send-stg-db` remains `RUNNABLE`. Never delete the source backup as part of this rehearsal.

STOP before or during the Gate if the backup/source/target identity differs; target already exists; permissions require IAM changes; Connector Enforcement or zero-authorized-network isolation cannot be retained; a Secret/role must be created; the source would be overwritten; restore settings are ambiguous; costs exceed the approved window; validation requires DML/DDL; or cleanup cannot be uniquely limited to the target.
