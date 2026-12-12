#!/usr/bin/env bash
set -Eeuo pipefail
# Reuse the approved Phase 4-A isolated PG17 bootstrap through ledger 013 only.
source <(sed -n '1,47p' scripts/validation/secure-send-vm-commercial-admin-phase4a-test.sh)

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

sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -c "
INSERT INTO staff_principals(issuer,subject,status) VALUES('https://cloud.google.com/iap','accounts.google.com:44444444444444444444','active');
INSERT INTO staff_principal_permissions(issuer,subject,permission) VALUES
 ('https://cloud.google.com/iap','accounts.google.com:44444444444444444444','dashboard:read'),
 ('https://cloud.google.com/iap','accounts.google.com:44444444444444444444','costs:write');"

if sudo -n docker exec "$postgres" psql -X -q -U commercial_staff_writer -d secure_send_staging -c "UPDATE commercial_monthly_cost_snapshots SET total_yen=0" >/dev/null 2>&1; then stop COST_UPDATE_ALLOWED; fi
if sudo -n docker exec "$postgres" psql -X -q -U commercial_staff_writer -d secure_send_staging -c "TRUNCATE commercial_monthly_cost_snapshots" >/dev/null 2>&1; then stop COST_TRUNCATE_ALLOWED; fi
if sudo -n docker exec "$postgres" psql -X -q -U commercial_staff_readonly -d secure_send_staging -c "INSERT INTO commercial_monthly_cost_snapshots DEFAULT VALUES" >/dev/null 2>&1; then stop READ_ROLE_INSERT_ALLOWED; fi

sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace:ro" -w /tmp \
  -e SECURE_SEND_STAFF_READ_PG_URL="postgres://commercial_staff_readonly@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_STAFF_WRITE_PG_URL="postgres://commercial_staff_writer@${postgres}:5432/secure_send_staging" \
  "$NODE_IMAGE" bash -euc 'mkdir /tmp/work;cp -a /workspace/. /tmp/work/;cd /tmp/work;npm ci --ignore-scripts >/dev/null;npm run build >/dev/null;node --test test/commercialPhase4c.test.cjs test/commercialPhase4c.postgres.test.cjs'

state="$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d secure_send_staging -c "SELECT count(*)||':'||COALESCE(sum(total_yen),0)||':'||(SELECT count(*) FROM audit_logs WHERE event='commercial_cost_snapshot_committed') FROM commercial_monthly_cost_snapshots")"
[[ "$state" == '1:36:1' ]] || stop PHASE4C_STATE_MISMATCH
echo '{"status":"PASS","postgres":17,"ledger":13,"costSnapshots":1,"appendOnly":true,"httpServicePg":true,"cleanup":"trap"}'
