#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stop(){ echo "STOP:$1" >&2; exit 2; }
[[ "$(hostname -s)" == "atlib-test-runner" ]] || stop WRONG_HOST
sudo -n docker version >/dev/null || stop DOCKER_ACCESS_DENIED
[[ -f package-lock.json && -f test/commercialAdministration.postgres.test.cjs ]] || stop INCOMPLETE_WORKSPACE

PRIVATE_ROOT="$HOME/atlib-tests/secure-send"
GIT_COMMON="$HOME/atlib-test/atlib-ppap-file-transfer"
CANONICAL="$HOME/atlib-tests/secure-send/source-phase0-20261128"
PG_IMAGE="sha256:87c8b42f423b45d5247e6aa8fdb2e7762fec164c68a50fe3eb07e7bfcaf4dbcf"
NODE_IMAGE="node:24-bookworm"
suffix="$(date -u +%Y%m%d%H%M%S)-$RANDOM"
bundle="$PRIVATE_ROOT/phase3c-ledger-$suffix"
network="ss-phase3c-$suffix"
postgres="ss-phase3c-pg-$suffix"
cleanup(){
  rc=$?; trap - EXIT INT TERM; set +e
  sudo -n docker rm -f "$postgres" >/dev/null 2>&1 || true
  sudo -n docker network rm "$network" >/dev/null 2>&1 || true
  [[ "$bundle" == "$PRIVATE_ROOT"/phase3c-ledger-* ]] && rm -rf -- "$bundle"
  exit "$rc"
}
trap cleanup EXIT INT TERM

[[ "$(sudo -n docker image inspect postgres:17 --format '{{.Id}}')" == "$PG_IMAGE" ]] || stop POSTGRES_IMAGE_MISMATCH
sudo -n docker image inspect "$NODE_IMAGE" >/dev/null || stop NODE24_IMAGE_MISSING
git -C "$CANONICAL" rev-parse --verify HEAD >/dev/null || stop CANONICAL_SOURCE_NOT_GIT
[[ -z "$(git -C "$CANONICAL" status --porcelain)" ]] || stop CANONICAL_SOURCE_NOT_CLEAN

sudo -n docker run --rm --pull never --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PRIVATE_ROOT:$PRIVATE_ROOT" -v "$GIT_COMMON:$GIT_COMMON:ro" -w "$CANONICAL" "$NODE_IMAGE" \
  bash -euc "git config --global --add safe.directory $CANONICAL; node scripts/validation/verify-migration-manifest.cjs --prepare $bundle" >/dev/null
chmod 700 "$bundle"
sudo -n docker network create "$network" >/dev/null
sudo -n docker run -d --rm --pull never --name "$postgres" --network "$network" --read-only \
  --memory 1g --cpus 1 --pids-limit 128 \
  --tmpfs /var/lib/postgresql/data:rw,uid=999,gid=999,mode=0700,size=512m \
  --tmpfs /var/run/postgresql:rw,uid=999,gid=999,mode=0775,size=16m \
  --tmpfs /tmp:rw,nosuid,nodev,size=32m \
  --mount "type=bind,src=$bundle,dst=/mnt,readonly" \
  --env POSTGRES_USER=send_bootstrap --env POSTGRES_DB=postgres --env POSTGRES_HOST_AUTH_METHOD=trust "$PG_IMAGE" >/dev/null
for _ in $(seq 1 30); do sudo -n docker exec "$postgres" pg_isready -U send_bootstrap -d postgres >/dev/null 2>&1 && break; sleep 1; done
sudo -n docker exec "$postgres" pg_isready -U send_bootstrap -d postgres >/dev/null || stop POSTGRES_NOT_READY
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -v send_db=send_commercial_usage_test -U send_bootstrap -d postgres -f - < docs/secure-send-local-db-bootstrap.sql
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d send_commercial_usage_test -f /mnt/apply-approved.sql
meta="$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d send_commercial_usage_test -c "SELECT (SELECT count(*) FROM schema_migrations)||':'||(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r')")"
[[ "$meta" == "9:17" ]] || stop FORMAL_LEDGER_MISMATCH
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d send_commercial_usage_test -c "CREATE ROLE commercial_staff_readonly LOGIN;CREATE ROLE commercial_staff_writer LOGIN;CREATE ROLE commercial_customer_admin_writer LOGIN;GRANT CONNECT ON DATABASE send_commercial_usage_test TO commercial_staff_readonly,commercial_staff_writer,commercial_customer_admin_writer;"
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d send_commercial_usage_test -f - < docs/commercial-admin-billing-schema.phase3a.draft.sql
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d send_commercial_usage_test -f - < docs/commercial-admin-staff-readonly-acl.phase3b.draft.sql
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d send_commercial_usage_test -f - < docs/commercial-admin-write-acl.phase3c.draft.sql

sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace:ro" -w /tmp \
  -e SECURE_SEND_ADMIN_PG_URL="postgres://send_migrator@${postgres}:5432/send_commercial_usage_test" \
  -e SECURE_SEND_STAFF_READ_PG_URL="postgres://commercial_staff_readonly@${postgres}:5432/send_commercial_usage_test" \
  -e SECURE_SEND_STAFF_WRITE_PG_URL="postgres://commercial_staff_writer@${postgres}:5432/send_commercial_usage_test" \
  -e SECURE_SEND_CUSTOMER_WRITE_PG_URL="postgres://commercial_customer_admin_writer@${postgres}:5432/send_commercial_usage_test" \
  "$NODE_IMAGE" bash -euc 'mkdir /tmp/work; cp -a /workspace/. /tmp/work/; cd /tmp/work; npm ci --ignore-scripts >/dev/null; npm run build >/dev/null; node --test test/commercialAdministration.postgres.test.cjs'
echo '{"status":"PASS","postgres":17,"ledger":9,"tables":17,"httpServiceDb":true,"roles":3,"cleanup":"trap"}'
