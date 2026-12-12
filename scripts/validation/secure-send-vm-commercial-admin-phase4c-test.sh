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
 ('https://cloud.google.com/iap','accounts.google.com:44444444444444444444','costs:write');
INSERT INTO staff_principals(issuer,subject,status) VALUES('https://cloud.google.com/iap','accounts.google.com:55555555555555555555','active');
INSERT INTO staff_principal_permissions VALUES('https://cloud.google.com/iap','accounts.google.com:55555555555555555555','costs:write');
UPDATE memberships SET can_send=true WHERE organization_id='10000000-0000-4000-8000-000000000099';
UPDATE send_usage_periods SET extra_bytes=100 WHERE organization_id='10000000-0000-4000-8000-000000000099' AND period_id='2026-12';
INSERT INTO commercial_price_versions(price_version_id,channel,currency,tax_treatment,approved_reference,approved_at,effective_from,rules,rules_sha256)
 VALUES('issue-13-general-v1','general','JPY','tax_exclusive','phase4c',now(),(current_timestamp at time zone 'Asia/Tokyo')::date,'{\"quoteFrom\":51,\"lowerBaseYen\":1500,\"lowerTierMax\":10,\"perSenderYen\":300,\"upperBaseYen\":3000}',encode(sha256(convert_to('{\"quoteFrom\":51,\"lowerBaseYen\":1500,\"lowerTierMax\":10,\"perSenderYen\":300,\"upperBaseYen\":3000}'::jsonb::text,'UTF8')),'hex'));
INSERT INTO commercial_contract_revisions(organization_id,revision,approval_reference,effective_from,event_type,contracted_sender_seats,price_version_id,technical_plan_id,technical_plan_version,monthly_subtotal_yen)
 VALUES('10000000-0000-4000-8000-000000000099',1,'phase4c-contract',(current_timestamp at time zone 'Asia/Tokyo')::date,'activated',1,'issue-13-general-v1','sentinel','v1',1800);
INSERT INTO transfer_groups(id,sender_email,sender_name,recipient_note,token_hash,expires_at,max_downloads,organization_id,sender_user_id,notified_at)
 VALUES('30000000-0000-4000-8000-000000000099','masked@example.invalid','masked',NULL,'phase4c-token',now()+interval '1 day',3,'10000000-0000-4000-8000-000000000099','20000000-0000-4000-8000-000000000099',now());
INSERT INTO audit_logs(id,group_id,event,actor,detail) VALUES('40000000-0000-4000-8000-000000000099','30000000-0000-4000-8000-000000000099','notification_started','system','{\"attemptId\":\"40000000-0000-4000-8000-000000000099\"}'),
 (gen_random_uuid(),'30000000-0000-4000-8000-000000000099','notification_accepted','system','{\"attemptId\":\"40000000-0000-4000-8000-000000000099\"}'),
 (gen_random_uuid(),'30000000-0000-4000-8000-000000000099','notification_accepted','system','{\"attemptId\":\"not-a-uuid\"}');"

if sudo -n docker exec "$postgres" psql -X -q -U commercial_staff_writer -d secure_send_staging -c "UPDATE commercial_monthly_cost_snapshots SET total_yen=0" >/dev/null 2>&1; then stop COST_UPDATE_ALLOWED; fi
if sudo -n docker exec "$postgres" psql -X -q -U commercial_staff_writer -d secure_send_staging -c "TRUNCATE commercial_monthly_cost_snapshots" >/dev/null 2>&1; then stop COST_TRUNCATE_ALLOWED; fi
if sudo -n docker exec "$postgres" psql -X -q -U commercial_staff_readonly -d secure_send_staging -c "INSERT INTO commercial_monthly_cost_snapshots DEFAULT VALUES" >/dev/null 2>&1; then stop READ_ROLE_INSERT_ALLOWED; fi
if sudo -n docker exec "$postgres" psql -X -q -U commercial_staff_readonly -d secure_send_staging -c "SELECT * FROM commercial_monthly_cost_snapshots" >/dev/null 2>&1; then stop READ_ROLE_RAW_COST_ALLOWED; fi
if sudo -n docker exec "$postgres" psql -X -q -U commercial_staff_writer -d secure_send_staging -c "SELECT * FROM commercial_monthly_cost_snapshots" >/dev/null 2>&1; then stop WRITE_ROLE_RAW_COST_ALLOWED; fi

sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace:ro" -w /tmp \
  -e SECURE_SEND_STAFF_READ_PG_URL="postgres://commercial_staff_readonly@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_STAFF_WRITE_PG_URL="postgres://commercial_staff_writer@${postgres}:5432/secure_send_staging" \
  "$NODE_IMAGE" bash -euc 'mkdir /tmp/work;cp -a /workspace/. /tmp/work/;cd /tmp/work;npm ci --ignore-scripts >/dev/null;npm run build >/dev/null;node --test test/commercialPhase4c.test.cjs test/commercialPhase4c.postgres.test.cjs'

state="$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d secure_send_staging -c "SELECT count(*)||':'||COALESCE(sum(total_yen),0)||':'||(SELECT count(*) FROM audit_logs WHERE event='commercial_cost_snapshot_committed') FROM commercial_monthly_cost_snapshots")"
[[ "$state" == '1:36:1' ]] || stop PHASE4C_STATE_MISMATCH
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U commercial_staff_writer -d secure_send_staging -c "SELECT commercial_staff_reconcile_cost_snapshot('https://cloud.google.com/iap','accounts.google.com:55555555555555555555','phase4c-cost-http-1','2026-12-01',repeat('0',64))")" == 'STOP' ]] || stop OTHER_ACTOR_RECONCILE_NOT_STOPPED
echo '{"status":"PASS","postgres":17,"ledger":13,"costSnapshots":1,"appendOnly":true,"httpServicePg":true,"cleanup":"trap"}'
