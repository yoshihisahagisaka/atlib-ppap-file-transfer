# Secure Send｜Cloud SQL Staging専用Migration受入（2026-11-29）

## 対象／Goの境界
- GCP project: `atlib-secure-send-stg`, project number `747923289662`.
- Instance: `atlib-secure-send-stg:asia-northeast1:secure-send-stg-db`, PostgreSQL 17, Enterprise, `RUNNABLE`, `connectorEnforcement=REQUIRED`, authorized networks 0.
- Database: `secure_send_staging`, owner `send_migrator`.
- 3 database roles: `send_migrator`, `send_runtime`, `send_readonly` — non-superuser, LOGIN/password set and successful actual login, secrets in Staging Secret Manager.
- `postgres` management password is **already stored** according to the user. Never rotate or re-register it as part of this work.
- This is a newly created **Staging** DB containing only initial schema, not Production or existing `msp-zabbix` PPAP.
- **Out of scope:** existing corporate LP, DNS `send.atlib.jp`, Production project, customer data, real sender/recipient tests, Cloud Run deployment.

## Canonical／原本
Source repository `yoshihisahagisaka/atlib-ppap-file-transfer`. The approved *LOCAL validation* manifest `docs/secure-send-validation-migration-manifest-20261018.json` uses source commit `67262a28ff7c446237bd16babd2012f43b32750a` and pins eight original SQL files by byte count, SHA-256 and Git blob SHA1; 010 ACL is separately pinned by byte count and SHA-256.

Use the previously verified **no-secret** bundle from test VM:
`/home/yoshihisa_hagisaka_atlib_jp/atlib-tests/secure-send/approved-bundle-20261128T105750Z-20540`.
Do not modify/reformat the nine original SQL files or change their hashes. Exclude archived `005_sso_verify_spike.sql`.

The original `apply-approved.sql` **must never run as-is on Cloud SQL**, because it has `current_database()<>'send_commercial_usage_test'` and a local-only manifest scope. On an independently copied, validated bundle, generate `staging-apply.sql` by replacing exactly one DB name guard with `secure_send_staging`. Keep `current_user=send_migrator`, public empty-schema gate, fixed nine `\\ir` entries, file-by-file transaction, 5s lock timeout and 60s statement timeout. This is **Staging-specific** approval, not a declaration that the original validation manifest authorizes Production deployment. Staging ledger filenames `001,002,003,004,006,007,008,009,010` are used **only for this empty Staging validation database**; Production numbering remains a separate review.

## Run order and stop
1. From Cloud Shell, verify project number, connection name, SQL PG17 version, RUNNABLE, Connector Enforcement REQUIRED, authorizedNetworks empty and target DB exists.
2. Securely copy only the preverified non-secret SQL bundle from `atlib-test-runner` via GCP IAP SCP to a new 0700 private Cloud Shell directory. Check manifest source commit, exactly nine source/ACL hashes and bytes, expected file order, existing wrapper guards and `\\ir`/timeout counts before generating a staging-specific wrapper.
3. Start the already installed Cloud SQL Auth Proxy to `127.0.0.1:55434`, verify port free and proxy running. No public IP authorized networks or other instance modifications.
4. Read `secure-send-stg-migrator-password` via Secret Manager into a process environment variable, not shell history/CLI args/disk/chat output. Verify actual PostgreSQL `current_database/current_user/owner` and **public schema has zero tables/index views/sequences**. On failure STOP.
5. Apply only verified `staging-apply.sql` with psql `-X -w -v ON_ERROR_STOP=1`. Each file transaction commits independently. On failure **do not repeat**: earlier committed files may remain. Never use the general application migration runner, never automatically DROP/repair, never change permissions opportunistically.
6. Verify exactly nine ledger filenames and 17 public ordinary tables, runtime/readonly ACL and append-only triggers. Keep private evidence log (no passwords or tokens). Shut down the local proxy in `trap`.
7. After PASS, separately configure runtime/readonly Secret Manager access limited to dedicated Cloud Run SAs, and deploy commercial Cloud Run to Staging. Keep Production Go/No-Go independent.

## Recovery and risk
This Stage DB was verified initially empty (0 staging app roles and DB before bootstrap; following bootstrap app tables remain uncreated). Automated backup on the Staging Cloud SQL instance is disabled by user-approved low-cost test configuration; apply only **before any real customer data** is introduced. If SQL application fails, preserve evidence and inspect ledger/current schema; do not retry or rebuild without focused reconciliation. A future Production environment requires backup/PITR, a tested restore and separate approvals.

Prior validation: 54 application/unit/integration test PASS, 0 FAIL; Phase-3/4 official migration and actual restricted-role ACL PASS on disposable PG17. Those are supporting evidence, **not Cloud SQL Staging migration PASS**.
