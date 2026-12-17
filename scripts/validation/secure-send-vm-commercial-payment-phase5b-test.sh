#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stop(){ echo "STOP:$1" >&2; exit 2; }
[[ "$(hostname -s)" == "atlib-test-runner" ]] || stop WRONG_HOST
[[ "$(git hash-object scripts/validation/secure-send-vm-commercial-admin-phase4a-test.sh)" == c6ef763b400dc999b95eaf6dc57a947b33363fbe ]] || stop BASE_RUNNER_CHANGED
[[ "$(git hash-object docs/commercial-admin-dashboard-costs.phase4c.draft.sql)" == aceb2545ed5a2597c0cbe4b4206e08f56eeaf26d ]] || stop BASE_014_CHANGED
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
# The production role candidate remains NOLOGIN. Temporary LOGIN in the existing
# disposable trust-authenticated test container only, no password or external binding.
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c 'GRANT CONNECT ON DATABASE secure_send_staging TO commercial_payment_writer; ALTER ROLE commercial_payment_writer LOGIN;'
sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace:ro" -w /tmp \
  -e SECURE_SEND_ADMIN_PG_URL="postgres://send_migrator@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_PAYMENT_PG_URL="postgres://commercial_payment_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_STAFF_READ_PG_URL="postgres://commercial_staff_readonly@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_STAFF_WRITE_PG_URL="postgres://commercial_staff_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_CUSTOMER_WRITE_PG_URL="postgres://commercial_customer_admin_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_RUNTIME_PG_URL="postgres://send_runtime@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_LEGACY_READ_PG_URL="postgres://send_readonly@${postgres}:5432/secure_send_staging" \
  "$NODE_IMAGE" bash -euc 'mkdir /tmp/work;cp -a /workspace/. /tmp/work/;cd /tmp/work;[[ "$(node -p "process.versions.node.split(\".\")[0]")" == 24 ]];npm ci --ignore-scripts >/dev/null;npm run typecheck:commercial;npm run build;node --experimental-transform-types --test test/commercialContractPeriod.test.cjs test/commercialPayment.test.cjs test/commercialPaymentGrantTransaction.test.cjs test/commercialPaymentReconcile.test.cjs test/commercialUsage.test.cjs test/commercialPayment.postgres.test.cjs'
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c 'ALTER ROLE commercial_payment_writer NOLOGIN; REVOKE CONNECT ON DATABASE secure_send_staging FROM commercial_payment_writer;'
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_bootstrap -d secure_send_staging -c "SELECT rolcanlogin FROM pg_roles WHERE rolname='commercial_payment_writer'")" == f ]] || stop LOGIN_REMAINS
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d secure_send_staging -c "SELECT count(*) FROM schema_migrations WHERE filename='015_commercial_prepaid_payment_isolated_candidate.sql'")" == 1 ]] || stop PAYMENT_LEDGER_MISMATCH
# Existing cleanup trap from Phase4A removes exactly its disposable container/network/bundle.
echo '{"status":"PASS","postgres":17,"node":24,"ledger":14,"paymentRoleNoLogin":true,"scope":"isolated candidate only","cleanup":"trap"}'
