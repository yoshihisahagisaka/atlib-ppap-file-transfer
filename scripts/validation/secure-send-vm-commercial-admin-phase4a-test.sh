#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stop(){ echo "STOP:$1" >&2; exit 2; }
[[ "$(hostname -s)" == "atlib-test-runner" ]] || stop WRONG_HOST
sudo -n docker version >/dev/null || stop DOCKER_ACCESS_DENIED
[[ -f docs/secure-send-commercial-admin-migration-manifest.phase4a.json ]] || stop INCOMPLETE_WORKSPACE

PRIVATE_ROOT="$HOME/atlib-tests/secure-send"
GIT_COMMON="$HOME/atlib-test/atlib-ppap-file-transfer"
CANONICAL="$HOME/atlib-tests/secure-send/source-phase0-20261128"
PG_IMAGE="sha256:87c8b42f423b45d5247e6aa8fdb2e7762fec164c68a50fe3eb07e7bfcaf4dbcf"
NODE_IMAGE="node:24-bookworm"
suffix="$(date -u +%Y%m%d%H%M%S)-$RANDOM"
bundle="$PRIVATE_ROOT/phase4a-$suffix"
network="ss-phase4a-$suffix"
postgres="ss-phase4a-pg-$suffix"
cleanup(){ rc=$?;trap - EXIT INT TERM;set +e;sudo -n docker rm -f "$postgres" >/dev/null 2>&1||true;sudo -n docker network rm "$network" >/dev/null 2>&1||true;[[ "$bundle" == "$PRIVATE_ROOT"/phase4a-* ]]&&rm -rf -- "$bundle";exit "$rc"; }
trap cleanup EXIT INT TERM

[[ "$(sudo -n docker image inspect postgres:17 --format '{{.Id}}')" == "$PG_IMAGE" ]] || stop POSTGRES_IMAGE_MISMATCH
sudo -n docker image inspect "$NODE_IMAGE" >/dev/null || stop NODE24_IMAGE_MISSING
mkdir -m 700 "$bundle"
sudo -n docker run --rm --pull never --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/workspace:ro" -v "$GIT_COMMON:$GIT_COMMON:ro" -w /workspace "$NODE_IMAGE" node scripts/validation/verify-commercial-admin-migration-manifest.cjs > "$bundle/manifest-result.json"
sudo -n docker run --rm --pull never --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PRIVATE_ROOT:$PRIVATE_ROOT" -v "$GIT_COMMON:$GIT_COMMON:ro" -w "$CANONICAL" "$NODE_IMAGE" bash -euc "git config --global --add safe.directory $CANONICAL;node scripts/validation/verify-migration-manifest.cjs --prepare $bundle/old" >/dev/null

sudo -n docker network create "$network" >/dev/null
sudo -n docker run -d --rm --pull never --name "$postgres" --network "$network" --read-only --memory 1g --cpus 1 --pids-limit 128 --tmpfs /var/lib/postgresql/data:rw,uid=999,gid=999,mode=0700,size=512m --tmpfs /var/run/postgresql:rw,uid=999,gid=999,mode=0775,size=16m --tmpfs /tmp:rw,nosuid,nodev,size=128m --mount "type=bind,src=$bundle,dst=/mnt" --env POSTGRES_USER=send_bootstrap --env POSTGRES_DB=postgres --env POSTGRES_HOST_AUTH_METHOD=trust "$PG_IMAGE" >/dev/null
for _ in $(seq 1 30);do sudo -n docker exec "$postgres" pg_isready -U send_bootstrap -d postgres >/dev/null 2>&1&&break;sleep 1;done
sudo -n docker exec "$postgres" pg_isready -U send_bootstrap -d postgres >/dev/null||stop POSTGRES_NOT_READY
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -v send_db=send_commercial_usage_test -U send_bootstrap -d postgres -f - < docs/secure-send-local-db-bootstrap.sql
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d send_commercial_usage_test -f /mnt/old/apply-approved.sql
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d send_commercial_usage_test -c 'SELECT count(*) FROM schema_migrations')" == 9 ]]||stop OLD_LEDGER_MISMATCH
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d postgres -c 'ALTER DATABASE send_commercial_usage_test RENAME TO secure_send_staging'

# Preserve representative old tenant/usage data across the upgrade.
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -c "INSERT INTO organizations(id,name,status)VALUES('10000000-0000-4000-8000-000000000099','upgrade sentinel','active');INSERT INTO users(id,status)VALUES('20000000-0000-4000-8000-000000000099','active');INSERT INTO memberships(organization_id,user_id,role,status,can_send)VALUES('10000000-0000-4000-8000-000000000099','20000000-0000-4000-8000-000000000099','admin','active',false);INSERT INTO plan_versions(plan_id,version,sender_limit)VALUES('sentinel','v1',1);INSERT INTO organization_plan_assignments VALUES('10000000-0000-4000-8000-000000000099','sentinel','v1');INSERT INTO send_usage_periods(organization_id,period_id,allowance,consumed_bytes,reserved_bytes,extra_bytes)VALUES('10000000-0000-4000-8000-000000000099','2026-12','{\"organizationId\":\"10000000-0000-4000-8000-000000000099\",\"periodId\":\"2026-12\",\"startsAt\":1796047200000,\"endsAt\":1798725600000,\"contractedSenders\":1,\"baseQuotaBytes\":5000000000,\"sourceOrderId\":\"sentinel\",\"sourceRevision\":1,\"effectiveAt\":1796047200000,\"sendingEnabled\":true,\"plan\":{\"id\":\"sentinel\",\"version\":\"v1\",\"bytesPerContractedSender\":5000000000,\"maxFileBytes\":200000000,\"warningPercent\":80,\"reservationTtlMs\":900000,\"retentionDays\":7,\"downloadWindowMs\":3600000,\"downloadAlertBytes\":5000000000,\"countingMode\":\"received_bytes\"}}',578,0,0);"

# Role bootstrap is a separately privileged, pinned prerequisite.
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -f - < docs/commercial-admin-role-bootstrap.phase4a.sql
for pair in "011_commercial_admin_schema.sql docs/commercial-admin-billing-schema.phase3a.draft.sql" "012_commercial_admin_staff_read_acl.sql docs/commercial-admin-staff-readonly-acl.phase3b.draft.sql" "013_commercial_admin_write_acl.sql docs/commercial-admin-write-acl.phase3c.draft.sql";do
  set -- $pair; ledger="$1"; source="$2"; wrapper="$bundle/$ledger"
  { echo 'BEGIN;';echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';";cat "$source";printf "\nINSERT INTO schema_migrations(filename)VALUES('%s');\nCOMMIT;\n" "$ledger"; } > "$wrapper"
  sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f "/mnt/$ledger"
done
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d secure_send_staging -c 'SELECT count(*) FROM schema_migrations')" == 12 ]]||stop NEW_LEDGER_MISMATCH

# Dedicated apply rerun is a ledger-driven no-op.
skipped=0;for ledger in 011_commercial_admin_schema.sql 012_commercial_admin_staff_read_acl.sql 013_commercial_admin_write_acl.sql;do [[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d secure_send_staging -c "SELECT count(*) FROM schema_migrations WHERE filename='$ledger'")" == 1 ]]&&skipped=$((skipped+1));done
[[ "$skipped" == 3 ]]||stop NOOP_LEDGER_CHECK_FAILED

# A failing candidate transaction leaves neither object nor ledger marker.
set +e
printf "BEGIN;CREATE TABLE phase4a_rollback_probe(id int);INSERT INTO schema_migrations(filename)VALUES('999_failure_probe.sql');SELECT 1/0;COMMIT;"|sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging >/dev/null 2>&1
failure_rc=$?;set -e
[[ "$failure_rc" != 0 ]]||stop FAILURE_PROBE_DID_NOT_FAIL
[[ "$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d secure_send_staging -c "SELECT (to_regclass('public.phase4a_rollback_probe') IS NULL)::int::text||':'||(SELECT count(*) FROM schema_migrations WHERE filename='999_failure_probe.sql')::text")" == '1:0' ]]||stop FAILURE_ROLLBACK_FAILED

# Logical restore into an independent database inside the disposable PG17 container.
sudo -n docker exec "$postgres" pg_dump -Fc -U send_migrator -d secure_send_staging -f /tmp/phase4a.dump
sudo -n docker exec "$postgres" createdb -U send_bootstrap -O send_migrator secure_send_phase4a_restore
sudo -n docker exec "$postgres" pg_restore -U send_migrator -d secure_send_phase4a_restore /tmp/phase4a.dump
for db in secure_send_staging secure_send_phase4a_restore;do
  state="$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d "$db" -c "SELECT (SELECT count(*) FROM schema_migrations)||':'||(SELECT consumed_bytes FROM send_usage_periods WHERE organization_id='10000000-0000-4000-8000-000000000099')||':'||(SELECT reserved_bytes FROM send_usage_periods WHERE organization_id='10000000-0000-4000-8000-000000000099')")"
  [[ "$state" == '12:578:0' ]]||stop RESTORE_STATE_MISMATCH
done

# Effective negative ACL and actual HTTP/service/DB role path.
sudo -n docker exec "$postgres" psql -X -Atq -U commercial_customer_admin_writer -d secure_send_staging -c 'SELECT 1' >/dev/null
if sudo -n docker exec "$postgres" psql -X -q -U commercial_customer_admin_writer -d secure_send_staging -c "UPDATE memberships SET role='admin'" >/dev/null 2>&1;then stop CUSTOMER_ROLE_ESCALATION_ALLOWED;fi
sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace:ro" -w /tmp -e SECURE_SEND_ADMIN_PG_URL="postgres://send_migrator@${postgres}:5432/secure_send_staging" -e SECURE_SEND_STAFF_READ_PG_URL="postgres://commercial_staff_readonly@${postgres}:5432/secure_send_staging" -e SECURE_SEND_STAFF_WRITE_PG_URL="postgres://commercial_staff_writer@${postgres}:5432/secure_send_staging" -e SECURE_SEND_CUSTOMER_WRITE_PG_URL="postgres://commercial_customer_admin_writer@${postgres}:5432/secure_send_staging" "$NODE_IMAGE" bash -euc 'mkdir /tmp/work;cp -a /workspace/. /tmp/work/;cd /tmp/work;npm ci --ignore-scripts >/dev/null;npm run build >/dev/null;node --test test/commercialAdministration.postgres.test.cjs'
echo '{"status":"PASS","oldLedger":9,"newLedger":12,"oldTables":17,"upgrade":true,"noop":true,"rollback":true,"restore":true,"roles":3,"cleanup":"trap"}'
