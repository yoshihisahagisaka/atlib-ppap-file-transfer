#!/usr/bin/env bash
# New disposable PostgreSQL cluster ONLY. Never accepts an external DB URL.
set -Eeuo pipefail
umask 077
stop() { echo "STOP: $*" >&2; exit 2; }

[[ "$(hostname -s)" == "atlib-test-runner" ]] || stop WRONG_HOST
[[ $# -eq 1 ]] || stop BUNDLE_PATH_REQUIRED
WORK="$HOME/atlib-tests/secure-send/source-phase0-20261128"
BASE="$HOME/atlib-tests/secure-send"
BUNDLE="$1"
PG_IMAGE="sha256:87c8b42f423b45d5247e6aa8fdb2e7762fec164c68a50fe3eb07e7bfcaf4dbcf"
DB="send_commercial_usage_test"
RESTORE_DB="send_restore_commercial_usage_test"

git -C "$WORK" merge-base --is-ancestor b80d6ea70c413266b9bccb6d3eadf1576ba0b595 HEAD || stop WRONG_SOURCE_ANCESTRY
[[ -z "$(git -C "$WORK" status --porcelain)" ]] || stop DIRTY_SOURCE
[[ "$(readlink -f -- "$BUNDLE")" == "$BUNDLE" ]] || stop BUNDLE_NOT_CANONICAL
[[ "$(dirname -- "$BUNDLE")" == "$BASE" ]] || stop BUNDLE_OUTSIDE_PRIVATE_ROOT
[[ "$(basename -- "$BUNDLE")" == approved-bundle-* ]] || stop BUNDLE_NAME
[[ -d "$BUNDLE" && ! -L "$BUNDLE" ]] || stop BUNDLE_MISSING
[[ "$(stat -c '%a' "$BUNDLE")" == 700 ]] || stop BUNDLE_PERMISSIONS

python3 -B - "$BUNDLE" <<'PY'
import hashlib, json, pathlib, sys
b=pathlib.Path(sys.argv[1])
m=json.loads((b/'manifest.json').read_text(encoding='utf-8'))
names=['001_init.sql','002_transfer_groups.sql','003_sender_name.sql','004_group_download.sql','006_recipient_cc.sql','007_tenant_foundation.sql','008_commercial_transfer_connection.sql','009_commercial_usage.sql','010_validation_runtime_acl.sql']
assert m['sourceCommit']=='67262a28ff7c446237bd16babd2012f43b32750a'
assert [x['ledgerName'] for x in m['entries']+[m['acl']]]==names
assert sorted(p.name for p in b.iterdir())==sorted(names+['apply-approved.sql','manifest.json'])
for e in m['entries']+[m['acl']]:
    raw=(b/e['ledgerName']).read_bytes()
    assert len(raw)==e['bytes'] and hashlib.sha256(raw).hexdigest()==e['sha256']
w=(b/'apply-approved.sql').read_text(encoding='utf-8')
d='$'*2
assert 'DO '+d+' BEGIN' in w and 'END '+d+';' in w
assert w.count('\\ir ')==9 and w.count("SET LOCAL lock_timeout='5s'")==10
assert 'WRONG_TARGET' in w and 'EMPTY_DATABASE_REQUIRED' in w
print('APPROVED_BUNDLE_RECHECK=PASS')
PY

[[ "$(sudo -n docker image inspect postgres:17 --format '{{.Id}}')" == "$PG_IMAGE" ]] || stop POSTGRES_IMAGE_MISMATCH
[[ -z "$(sudo -n docker ps -a --format '{{.Names}}' | grep -E '^ssend-migration-accept-' || true)" ]] || stop OTHER_ACCEPTANCE_CONTAINER_PRESENT
BEFORE_VOLUMES="$(sudo -n docker volume ls -q | wc -l)"
[[ "$BEFORE_VOLUMES" -eq 6 ]] || stop EXISTING_VOLUME_INVENTORY_CHANGED

PG_NAME="ssend-migration-accept-$(date -u +%Y%m%d%H%M%S)-$RANDOM"
ATTEMPTED=0
cleanup() {
  rc=$?
  trap - EXIT
  set +e
  if [[ "$ATTEMPTED" == 1 ]] && sudo -n docker container inspect "$PG_NAME" >/dev/null 2>&1; then
    sudo -n docker stop --time 10 "$PG_NAME" >/dev/null || { echo "CLEANUP_FAILED=$PG_NAME" >&2; rc=1; }
  fi
  after="$(sudo -n docker volume ls -q | wc -l 2>/dev/null)"
  if [[ "$after" != "$BEFORE_VOLUMES" ]]; then
    echo "STOP: DOCKER_VOLUME_COUNT_CHANGED=$after; DO_NOT_PRUNE" >&2
    rc=1
  fi
  exit "$rc"
}
trap cleanup EXIT

ATTEMPTED=1
sudo -n docker run -d --rm --pull never \
  --name "$PG_NAME" --network none --read-only \
  --memory 1g --cpus 1 --pids-limit 128 \
  --tmpfs /var/lib/postgresql/data:rw,uid=999,gid=999,mode=0700,size=512m \
  --tmpfs /var/run/postgresql:rw,uid=999,gid=999,mode=0775,size=16m \
  --tmpfs /tmp:rw,nosuid,nodev,size=32m \
  --mount "type=bind,src=$BUNDLE,dst=/mnt,readonly" \
  --env POSTGRES_USER=send_bootstrap \
  --env POSTGRES_DB=postgres \
  --env POSTGRES_HOST_AUTH_METHOD=trust \
  "$PG_IMAGE" >/dev/null

READY=0
for i in $(seq 1 30); do
  if sudo -n docker exec "$PG_NAME" pg_isready -U send_bootstrap -d postgres >/dev/null 2>&1; then READY=1; break; fi
  sleep 1
done
[[ "$READY" == 1 ]] || stop ISOLATED_PG_NOT_READY
echo 'ISOLATED_PG17_READY=PASS'

# Docker cp cannot write into a container marked read-only even when /tmp is
# a writable tmpfs. Mount the existing private bundle read-only at /mnt,
# an existing Debian directory; no new rootfs mountpoints, volumes or ports.
# Confirm every mounted byte still matches the already-verified host bundle.
for file in 001_init.sql 002_transfer_groups.sql 003_sender_name.sql \
  004_group_download.sql 006_recipient_cc.sql 007_tenant_foundation.sql \
  008_commercial_transfer_connection.sql 009_commercial_usage.sql \
  010_validation_runtime_acl.sql apply-approved.sql manifest.json; do
  host_hash="$(sha256sum "$BUNDLE/$file" | awk '{print $1}')"
  mounted_hash="$(sudo -n docker exec "$PG_NAME" sha256sum "/mnt/$file" | awk '{print $1}')"
  [[ "$host_hash" == "$mounted_hash" ]] || stop "MOUNTED_FILE_HASH_MISMATCH:$file"
done
echo 'MOUNTED_APPROVED_FILES_HASH=PASS'

# Bootstrap is streamed directly to psql stdin (not copied onto rootfs).
# SQL is the unchanged PR #11 approved bootstrap file in the clean worktree.
# Approved role/DB bootstrap in the newly created disposable cluster only.
sudo -n docker exec -i "$PG_NAME" psql -X -q -v ON_ERROR_STOP=1 \
  -v send_db="$DB" -U send_bootstrap -d postgres \
  -f - < "$WORK/docs/secure-send-local-db-bootstrap.sql"

empty="$(sudo -n docker exec "$PG_NAME" psql -X -Atq -U send_migrator -d "$DB" -c \
  "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r'")"
[[ "$empty" == 0 ]] || stop TARGET_NOT_EMPTY
roles="$(sudo -n docker exec "$PG_NAME" psql -X -Atq -U send_bootstrap -d postgres -c \
  "SELECT count(*) FROM pg_roles WHERE rolname IN ('send_migrator','send_runtime','send_readonly') AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls")"
[[ "$roles" == 3 ]] || stop ROLE_ISOLATION_FAILED
echo 'BOOTSTRAP_IDENTITY_EMPTY_DB=PASS'

# A limited empty-DB dump/restore check into a separate DB of the same disposable cluster.
# This is NOT a separate-cluster disaster recovery test.
sudo -n docker exec "$PG_NAME" pg_dump -Fc -U send_bootstrap -d "$DB" -f /tmp/pre-migration.dump
sudo -n docker exec "$PG_NAME" pg_restore --list /tmp/pre-migration.dump >/dev/null
sudo -n docker exec "$PG_NAME" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d postgres \
  -c "CREATE DATABASE $RESTORE_DB OWNER send_migrator TEMPLATE template0 ENCODING 'UTF8'"
sudo -n docker exec "$PG_NAME" pg_restore --exit-on-error --single-transaction \
  -U send_bootstrap -d "$RESTORE_DB" /tmp/pre-migration.dump
restored="$(sudo -n docker exec "$PG_NAME" psql -X -Atq -U send_bootstrap -d "$RESTORE_DB" -c \
  "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r'")"
[[ "$restored" == 0 ]] || stop RESTORE_NOT_EMPTY
echo 'RESTORE_TO_SEPARATE_DB_SAME_CLUSTER=PASS'

sudo -n docker exec "$PG_NAME" psql -X -q -v ON_ERROR_STOP=1 \
  -U send_migrator -d "$DB" -f /mnt/apply-approved.sql
echo 'MIGRATION_WRAPPER_EXECUTION=PASS'

expected_ledger="$(printf '%s\n' 001_init.sql 002_transfer_groups.sql 003_sender_name.sql 004_group_download.sql 006_recipient_cc.sql 007_tenant_foundation.sql 008_commercial_transfer_connection.sql 009_commercial_usage.sql 010_validation_runtime_acl.sql)"
actual_ledger="$(sudo -n docker exec "$PG_NAME" psql -X -Atq -U send_migrator -d "$DB" \
  -c 'SELECT filename FROM public.schema_migrations ORDER BY filename')"
[[ "$actual_ledger" == "$expected_ledger" ]] || stop LEDGER_MISMATCH
tables="$(sudo -n docker exec "$PG_NAME" psql -X -Atq -U send_migrator -d "$DB" \
  -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r'")"
[[ "$tables" == 17 ]] || stop "UNEXPECTED_TABLE_COUNT=$tables"
echo 'MIGRATION_LEDGER_9_TABLES_17=PASS'

acl="$(sudo -n docker exec "$PG_NAME" psql -X -Atq -U send_bootstrap -d "$DB" -c "
SELECT CASE WHEN
  has_table_privilege('send_runtime','public.organizations','SELECT')
  AND NOT has_table_privilege('send_runtime','public.organizations','INSERT')
  AND has_column_privilege('send_runtime','public.organizations','status','UPDATE')
  AND NOT has_table_privilege('send_runtime','public.schema_migrations','SELECT')
  AND NOT has_table_privilege('send_runtime','public.audit_logs','DELETE')
  AND NOT has_table_privilege('send_runtime','public.send_usage_events','UPDATE')
  AND NOT has_table_privilege('send_runtime','public.send_usage_events','DELETE')
  AND NOT has_schema_privilege('send_runtime','public','CREATE')
  AND NOT has_database_privilege('send_runtime',current_database(),'CREATE')
  AND has_table_privilege('send_readonly','public.transfers','SELECT')
  AND NOT has_table_privilege('send_readonly','public.transfers','INSERT')
  AND NOT has_table_privilege('send_readonly','public.schema_migrations','INSERT')
  AND (SELECT count(*) FROM pg_trigger WHERE tgname IN ('send_usage_events_append_only','send_download_observations_append_only') AND NOT tgisinternal)=2
THEN 'PASS' ELSE 'FAIL' END;")"
[[ "$acl" == PASS ]] || stop ACL_CHECK_FAILED
echo 'RUNTIME_READONLY_ACL_AND_APPEND_ONLY=PASS'

# Phase-4: Connect as actual restricted DB roles over the isolated
# PostgreSQL local socket (tmpfs cluster, network none, no host ports).
# All denied probes target this newly created disposable database only.
role_query() {
  local role="$1" sql="$2"
  sudo -n docker exec "$PG_NAME" psql -X -A -t -q -v ON_ERROR_STOP=1 \
    -U "$role" -d "$DB" -c "$sql"
}
expect_denied() {
  local label="$1" role="$2" expected_codes="$3" sql="$4"
  local output code found=0
  if output="$(sudo -n docker exec "$PG_NAME" psql -X -A -t -q \
    -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
    -U "$role" -d "$DB" -c "$sql" 2>&1)"; then
    stop "UNAUTHORIZED_SQL_SUCCEEDED:$label"
  fi
  # A failed connection or malformed SQL is NOT proof of an ACL denial.
  for code in $expected_codes; do
    if printf '%s\n' "$output" | grep -Eq "(^|[^0-9])${code}([^0-9]|$)"; then
      found=1
      break
    fi
  done
  [[ "$found" == 1 ]] || stop "SQL_DENIED_FOR_WRONG_REASON:$label"
  echo "DENIED_EXPECTED=$label"
}
[[ "$(role_query send_runtime 'SELECT current_user')" == "send_runtime" ]] || stop RUNTIME_IDENTITY
[[ "$(role_query send_readonly 'SELECT current_user')" == "send_readonly" ]] || stop READONLY_IDENTITY
[[ "$(role_query send_runtime 'SELECT count(*) FROM public.organizations')" == 0 ]] || stop RUNTIME_READ
[[ "$(role_query send_readonly 'SELECT count(*) FROM public.transfers')" == 0 ]] || stop READONLY_READ
[[ "$(role_query send_readonly 'SELECT count(*) FROM public.schema_migrations')" == 9 ]] || stop READONLY_LEDGER_READ
[[ "$(role_query send_readonly 'SHOW default_transaction_read_only')" == on ]] || stop READONLY_SETTING
# Runtime may update only the approved status column; no rows modified.
role_query send_runtime 'BEGIN; UPDATE public.organizations SET status=status WHERE false; ROLLBACK;' >/dev/null || stop RUNTIME_APPROVED_STATUS_UPDATE
# Runtime may append audit rows; test transaction is rolled back.
role_query send_runtime "BEGIN; INSERT INTO public.audit_logs(event,actor) VALUES('acl_probe','synthetic'); ROLLBACK;" >/dev/null || stop RUNTIME_AUDIT_APPEND
echo 'REAL_DB_ROLE_ALLOWED_OPERATIONS=PASS'

expect_denied runtime_ledger_read send_runtime '42501' \
  'SELECT filename FROM public.schema_migrations'
expect_denied runtime_schema_create send_runtime '42501' \
  'BEGIN; CREATE TABLE public.ss_acl_forbidden(id integer); ROLLBACK;'
expect_denied runtime_audit_update send_runtime '42501' \
  'BEGIN; UPDATE public.audit_logs SET actor=actor WHERE false; ROLLBACK;'
expect_denied runtime_history_update send_runtime '42501' \
  'BEGIN; UPDATE public.send_usage_events SET payload=payload WHERE false; ROLLBACK;'
expect_denied runtime_history_delete send_runtime '42501' \
  'BEGIN; DELETE FROM public.send_download_observations WHERE false; ROLLBACK;'
expect_denied runtime_plan_insert send_runtime '42501' \
  "BEGIN; INSERT INTO public.plan_versions(plan_id,version,sender_limit) VALUES('forbidden','1',1); ROLLBACK;"
expect_denied runtime_membership_role_change send_runtime '42501' \
  "BEGIN; UPDATE public.memberships SET role='admin' WHERE false; ROLLBACK;"
expect_denied readonly_insert send_readonly '42501 25006' \
  "BEGIN; INSERT INTO public.organizations(name,status) VALUES('forbidden','active'); ROLLBACK;"
expect_denied readonly_schema_create send_readonly '42501 25006' \
  'BEGIN; CREATE TABLE public.ss_readonly_forbidden(id integer); ROLLBACK;'
echo 'REAL_DB_ROLE_DENIED_OPERATIONS=PASS'

[[ -z "$(git -C "$WORK" status --porcelain)" ]] || stop SOURCE_MODIFIED
echo 'SECURE_SEND_MIGRATION_ACCEPTANCE=PASS_DISPOSABLE_ONLY'
