#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stop(){ echo "STOP:$1" >&2; exit 2; }
[[ "$(hostname -s)" == atlib-test-runner ]] || stop WRONG_HOST
[[ "$(git hash-object --no-filters scripts/validation/secure-send-vm-commercial-receipt-phase5f-test.sh)" == f6b08149846c7c78e8fa23c78facd8034f525baa ]] || stop BASE_5F_RUNNER_CHANGED
[[ "$(git hash-object --no-filters docs/commercial-receipt.phase5f.draft.sql)" == fa904af30d59afeed3e19c421c8b564139fa384b ]] || stop BASE_5F_SCHEMA_CHANGED
[[ "$(git hash-object --no-filters public/commercial-staff-candidate/staff.css)" == 1cd60727c798051bebd60b465d273de7dae1ec80 ]] || stop BASE_STAFF_CSS_CHANGED
# Reuse the exact Phase5F R3 bootstrap only. No prior test suite, no new cloud resource.
source <(sed -n '1,89p' scripts/validation/secure-send-vm-commercial-receipt-phase5f-test.sh)
[[ "$postgres" == ss-phase4a-pg-* && "$bundle" == "$PRIVATE_ROOT"/phase4a-* ]] || stop BAD_FIXTURE_TARGET
wrapper="$bundle/phase5gh_operations_isolated_candidate.sql"
{
  echo 'BEGIN;'
  echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';"
  cat docs/commercial-operations.phase5gh.draft.sql
  echo 'COMMIT;'
} > "$wrapper"
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f /mnt/phase5gh_operations_isolated_candidate.sql
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c 'GRANT CONNECT ON DATABASE secure_send_staging TO commercial_payment_writer; ALTER ROLE commercial_payment_writer LOGIN;'
sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace:ro" -w /tmp \
  -e SECURE_SEND_ADMIN_PG_URL="postgres://send_migrator@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_RUNTIME_PG_URL="postgres://send_runtime@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_PAYMENT_PG_URL="postgres://commercial_payment_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_CUSTOMER_WRITE_PG_URL="postgres://commercial_customer_admin_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_STAFF_WRITE_PG_URL="postgres://commercial_staff_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_STAFF_READ_PG_URL="postgres://commercial_staff_readonly@${postgres}:5432/secure_send_staging" \
  "$NODE_IMAGE" bash -euc 'mkdir /tmp/work;cp -a /workspace/. /tmp/work/;cd /tmp/work;[[ "$(node -p "process.versions.node.split(\".\")[0]")" == 24 ]];npm ci --ignore-scripts >/dev/null;npm run typecheck:commercial;./node_modules/.bin/tsc -p test/tsconfig.operations.phase5gh.json;npm run build;node --check public/commercial-staff-candidate/operations.js;node --check public/commercial-staff-candidate/help.js;node --test test/commercialOperationsCandidate.test.cjs test/commercialOperationsCandidate.postgres.test.cjs'
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c 'ALTER ROLE commercial_payment_writer NOLOGIN; REVOKE CONNECT ON DATABASE secure_send_staging FROM commercial_payment_writer;'
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_bootstrap -d secure_send_staging -c "SELECT count(*) FROM pg_roles WHERE rolname IN('commercial_payment_writer','commercial_payment_connector','commercial_receipt_writer') AND NOT rolcanlogin")" == 3 ]] || stop LOGIN_REMAINS
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d secure_send_staging -c 'SELECT count(*) FROM schema_migrations')" == 14 ]] || stop LEDGER_CHANGED
echo '{"status":"PASS","postgres":17,"node":24,"ledger":14,"paymentRolesNoLogin":true,"receiptRoleNoLogin":true,"scope":"isolated Phase5GH operations delta only","cleanup":"inherited trap"}'
