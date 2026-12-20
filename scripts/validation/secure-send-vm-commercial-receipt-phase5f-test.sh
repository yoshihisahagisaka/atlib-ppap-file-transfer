#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stop(){ echo "STOP:$1" >&2; exit 2; }
[[ "$(hostname -s)" == "atlib-test-runner" ]] || stop WRONG_HOST
[[ "$(git hash-object --no-filters scripts/validation/secure-send-vm-commercial-admin-phase4a-test.sh)" == c6ef763b400dc999b95eaf6dc57a947b33363fbe ]] || stop BASE_RUNNER_CHANGED
[[ "$(git hash-object --no-filters docs/commercial-admin-dashboard-costs.phase4c.draft.sql)" == aceb2545ed5a2597c0cbe4b4206e08f56eeaf26d ]] || stop BASE_014_CHANGED
[[ "$(git hash-object --no-filters scripts/validation/secure-send-vm-commercial-payment-phase5b-test.sh)" == f503132d871eb7570aef2207e676eecaf54eb2a3 ]] || stop BASE_5B_RUNNER_CHANGED
[[ "$(git hash-object --no-filters scripts/validation/secure-send-vm-commercial-payment-phase5c-test.sh)" == a11b9dd5d7497db5659c48c56121298b5b0bc8ae ]] || stop BASE_5C_RUNNER_CHANGED
[[ "$(git hash-object --no-filters scripts/validation/secure-send-vm-commercial-signup-phase5d-test.sh)" == bd509617b463c73e7a7fc06c24eb68adf8895f5f ]] || stop BASE_5D_RUNNER_CHANGED
[[ "$(git hash-object --no-filters scripts/validation/secure-send-vm-commercial-customer-phase5e-test.sh)" == 7633f0c40a773002087494fe9e6106d7b0ebf0dc ]] || stop BASE_5E_RUNNER_CHANGED
[[ "$(git hash-object --no-filters docs/commercial-customer-management.phase5e.draft.sql)" == 7acdee4efa527c710f5c1c87e450487e5fe6588f ]] || stop BASE_5E_SCHEMA_CHANGED
[[ "$(git hash-object --no-filters scripts/validation/secure-send-vm-commercial-invite-phase5e-test.sh)" == 86c1862fc8ec4aa41c666a478e3860f1b1c8bb14 ]] || stop BASE_INVITE_RUNNER_CHANGED
[[ "$(git hash-object --no-filters docs/commercial-customer-invite.phase5e.draft.sql)" == 88d28ca322744e9e0b9ecf0d3d217da396714d6b ]] || stop BASE_INVITE_SCHEMA_CHANGED
[[ "$(sudo -n docker image inspect node:24-bookworm --format '{{.Id}}')" == sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 ]] || stop NODE_IMAGE_MISMATCH
# Approved Phase4A/4C: bootstrap exclusively in disposable local PG17, 001..013.
# Preserve pinned image, no pull, no Cloud SQL, no new VM.
source <(sed -n '1,47p' scripts/validation/secure-send-vm-commercial-admin-phase4a-test.sh)
# Do not run Phase4C fixture again; reuse its exact 014 migration wrapper.
wrapper="$bundle/014_commercial_admin_dashboard_costs.sql"
{
  echo 'BEGIN;'
  echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';"
  cat docs/commercial-admin-dashboard-costs.phase4c.draft.sql
  echo "INSERT INTO schema_migrations(filename)VALUES('014_commercial_admin_dashboard_costs.sql');"
  echo 'COMMIT;'
} > "$wrapper"
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f /mnt/014_commercial_admin_dashboard_costs.sql
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d secure_send_staging -c 'SELECT count(*) FROM schema_migrations')" == 13 ]] || stop PHASE4C_LEDGER_MISMATCH
# Candidate only, isolated container. It must never be placed in shared migrations/.
[[ "$postgres" == ss-phase4a-pg-* && "$bundle" == "$PRIVATE_ROOT"/phase4a-* ]] || stop BAD_FIXTURE_TARGET
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -f - < docs/commercial-payment-role.phase5b.draft.sql
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_bootstrap -d secure_send_staging -c "SELECT rolcanlogin FROM pg_roles WHERE rolname='commercial_payment_writer'")" == f ]] || stop PAYMENT_ROLE_NOT_NOLOGIN
wrapper="$bundle/015_commercial_prepaid_payment_isolated_candidate.sql"
{
  echo 'BEGIN;'
  echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';"
  cat docs/commercial-prepaid-payment.phase5b.draft.sql
  cat docs/commercial-payment-acl.phase5b.draft.sql
  echo "INSERT INTO schema_migrations(filename)VALUES('015_commercial_prepaid_payment_isolated_candidate.sql');"
  echo 'COMMIT;'
} > "$wrapper"
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f /mnt/015_commercial_prepaid_payment_isolated_candidate.sql
# Scope is still the disposable PG17 fixture created by the unchanged Phase4A prefix.
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c 'CREATE ROLE commercial_payment_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;'
wrapper="$bundle/phase5c_connector_isolated_candidate.sql"
{
  echo 'BEGIN;'
  echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';"
  cat docs/commercial-subscpay-attempt.phase5c.draft.sql
  echo 'COMMIT;'
} > "$wrapper"
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f /mnt/phase5c_connector_isolated_candidate.sql

wrapper="$bundle/phase5d_signup_isolated_candidate.sql"
{
 echo 'BEGIN;'
 echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';"
 cat docs/commercial-signup.phase5d.draft.sql
 echo 'COMMIT;'
} > "$wrapper"
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f /mnt/phase5d_signup_isolated_candidate.sql
wrapper="$bundle/phase5e_customer_isolated_candidate.sql"
{
 echo 'BEGIN;'
 echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';"
 cat docs/commercial-customer-management.phase5e.draft.sql
 echo 'COMMIT;'
} > "$wrapper"
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f /mnt/phase5e_customer_isolated_candidate.sql
wrapper="$bundle/phase5e_invitation_isolated_candidate.sql"
{
 echo 'BEGIN;'
 echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';"
 cat docs/commercial-customer-invite.phase5e.draft.sql
 echo 'COMMIT;'
} > "$wrapper"
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f /mnt/phase5e_invitation_isolated_candidate.sql
# Phase5F receipt role, only in disposable PG17.
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -f - < docs/commercial-receipt-role.phase5f.draft.sql
wrapper="$bundle/phase5f_receipt_isolated_candidate.sql"
{
 echo 'BEGIN;'
 echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';"
 cat docs/commercial-receipt.phase5f.draft.sql
 echo 'COMMIT;'
} > "$wrapper"
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f /mnt/phase5f_receipt_isolated_candidate.sql
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_bootstrap -d secure_send_staging -c "SELECT rolcanlogin FROM pg_roles WHERE rolname='commercial_receipt_writer'")" == f ]] || stop RECEIPT_ROLE_NOT_NOLOGIN
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c 'GRANT CONNECT ON DATABASE secure_send_staging TO commercial_payment_writer; ALTER ROLE commercial_payment_writer LOGIN;'
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c 'GRANT CONNECT ON DATABASE secure_send_staging TO commercial_receipt_writer; ALTER ROLE commercial_receipt_writer LOGIN;'

sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace:ro" -w /tmp \
  -e SECURE_SEND_ADMIN_PG_URL="postgres://send_migrator@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_RUNTIME_PG_URL="postgres://send_runtime@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_PAYMENT_PG_URL="postgres://commercial_payment_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_CUSTOMER_WRITE_PG_URL="postgres://commercial_customer_admin_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_STAFF_WRITE_PG_URL="postgres://commercial_staff_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_RECEIPT_PG_URL="postgres://commercial_receipt_writer@$postgres:5432/secure_send_staging" \
  "$NODE_IMAGE" bash -euc 'mkdir /tmp/work;cp -a /workspace/. /tmp/work/;cd /tmp/work;[[ "$(node -p "process.versions.node.split(\".\")[0]")" == 24 ]];npm ci --ignore-scripts >/dev/null;npm run typecheck:commercial;./node_modules/.bin/tsc -p test/tsconfig.receipt.phase5f.json;npm run build;node --check public/commercial-customer-candidate/receipt-management.js;node --test test/commercialReceiptCandidate.test.cjs test/commercialReceiptCandidate.postgres.test.cjs'
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c 'ALTER ROLE commercial_payment_writer NOLOGIN; REVOKE CONNECT ON DATABASE secure_send_staging FROM commercial_payment_writer;'
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c 'ALTER ROLE commercial_receipt_writer NOLOGIN; REVOKE CONNECT ON DATABASE secure_send_staging FROM commercial_receipt_writer;'
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_bootstrap -d secure_send_staging -c "SELECT count(*) FROM pg_roles WHERE rolname='commercial_receipt_writer' AND NOT rolcanlogin")" == 1 ]] || stop RECEIPT_LOGIN_REMAINS
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_bootstrap -d secure_send_staging -c "SELECT count(*) FROM pg_roles WHERE rolname IN('commercial_payment_writer','commercial_payment_connector') AND NOT rolcanlogin")" == 2 ]] || stop LOGIN_REMAINS
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d secure_send_staging -c 'SELECT count(*) FROM schema_migrations')" == 14 ]] || stop LEDGER_CHANGED
echo '{"status":"PASS","postgres":17,"node":24,"ledger":14,"paymentRolesNoLogin":true,"receiptRoleNoLogin":true,"scope":"isolated Phase5F receipt delta only","pdf":"mock renderer only","cleanup":"inherited trap"}'
