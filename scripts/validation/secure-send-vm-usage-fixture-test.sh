#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stop(){ echo "STOP:$1" >&2; exit 2; }
[[ "$(hostname -s)" == "atlib-test-runner" ]] || stop WRONG_HOST
sudo -n docker version >/dev/null || stop DOCKER_ACCESS_DENIED
[[ -f package-lock.json && -f test/commercialUsageFixtureProvision.postgres.test.cjs ]] || stop INCOMPLETE_TEST_WORKSPACE

CANONICAL="$HOME/atlib-tests/secure-send/source-phase0-20261128"
PRIVATE_ROOT="$HOME/atlib-tests/secure-send"
GIT_COMMON="$HOME/atlib-test/atlib-ppap-file-transfer"
PG_IMAGE="sha256:87c8b42f423b45d5247e6aa8fdb2e7762fec164c68a50fe3eb07e7bfcaf4dbcf"
NODE_IMAGE="node:24-bookworm"
git -C "$CANONICAL" rev-parse --git-dir >/dev/null 2>&1 || stop CANONICAL_SOURCE_NOT_GIT
[[ -z "$(git -C "$CANONICAL" status --porcelain)" ]] || stop CANONICAL_SOURCE_NOT_CLEAN
[[ "$(sudo -n docker image inspect postgres:17 --format '{{.Id}}')" == "$PG_IMAGE" ]] || stop POSTGRES_IMAGE_MISMATCH
sudo -n docker image inspect "$NODE_IMAGE" >/dev/null || stop NODE24_IMAGE_MISSING

suffix="$(date -u +%Y%m%d%H%M%S)-$RANDOM"
bundle="$PRIVATE_ROOT/approved-bundle-usage-$suffix"
network="ss-usage-fixture-$suffix"
postgres="ss-usage-pg-$suffix"
cleanup(){
  rc=$?; trap - EXIT INT TERM; set +e
  sudo -n docker rm -f "$postgres" >/dev/null 2>&1 || true
  sudo -n docker network rm "$network" >/dev/null 2>&1 || true
  [[ "$bundle" == "$PRIVATE_ROOT"/approved-bundle-usage-* ]] && rm -rf -- "$bundle"
  exit "$rc"
}
trap cleanup EXIT INT TERM

sudo -n docker run --rm --pull never --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PRIVATE_ROOT:$PRIVATE_ROOT" -v "$GIT_COMMON:$GIT_COMMON:ro" -w "$CANONICAL" "$NODE_IMAGE" \
  bash -euc "git config --global --add safe.directory $CANONICAL; node scripts/validation/verify-migration-manifest.cjs --prepare $bundle" >/dev/null
chmod 700 "$bundle"
sudo -n docker run --rm --pull never --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PRIVATE_ROOT:$PRIVATE_ROOT:ro" -v "$GIT_COMMON:$GIT_COMMON:ro" -w "$CANONICAL" "$NODE_IMAGE" \
  bash -euc "git config --global --add safe.directory $CANONICAL; node scripts/validation/verify-migration-manifest.cjs" >/dev/null
sudo -n docker network create "$network" >/dev/null
sudo -n docker run -d --rm --pull never --name "$postgres" --network "$network" --read-only \
  --memory 1g --cpus 1 --pids-limit 128 \
  --tmpfs /var/lib/postgresql/data:rw,uid=999,gid=999,mode=0700,size=512m \
  --tmpfs /var/run/postgresql:rw,uid=999,gid=999,mode=0775,size=16m \
  --tmpfs /tmp:rw,nosuid,nodev,size=32m \
  --mount "type=bind,src=$bundle,dst=/mnt,readonly" \
  --env POSTGRES_USER=send_bootstrap --env POSTGRES_DB=postgres --env POSTGRES_HOST_AUTH_METHOD=trust \
  "$PG_IMAGE" >/dev/null
for _ in $(seq 1 30); do sudo -n docker exec "$postgres" pg_isready -U send_bootstrap -d postgres >/dev/null 2>&1 && break; sleep 1; done
sudo -n docker exec "$postgres" pg_isready -U send_bootstrap -d postgres >/dev/null || stop POSTGRES_NOT_READY

sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -v send_db=send_commercial_usage_test \
  -U send_bootstrap -d postgres -f - < "$CANONICAL/docs/secure-send-local-db-bootstrap.sql"
sudo -n docker exec "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator \
  -d send_commercial_usage_test -f /mnt/apply-approved.sql
meta="$(sudo -n docker exec "$postgres" psql -X -Atq -U send_migrator -d send_commercial_usage_test -c \
  "SELECT (SELECT count(*) FROM schema_migrations)||':'||(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r')||':'||(SELECT count(*) FROM pg_trigger WHERE tgname IN ('send_usage_events_append_only','send_download_observations_append_only') AND NOT tgisinternal)")"
[[ "$meta" == "9:17:2" ]] || stop FORMAL_SCHEMA_OR_TRIGGER_MISMATCH

sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace" -w /workspace \
  -e SECURE_SEND_USAGE_PROVISION_PG_URL="postgres://send_migrator@${postgres}:5432/send_commercial_usage_test" \
  "$NODE_IMAGE" bash -euc 'npm ci --ignore-scripts >/dev/null; npm run build >/dev/null; node --test test/commercialUsageFixtureProvision.test.cjs test/commercialUsageFixtureProvision.postgres.test.cjs'
