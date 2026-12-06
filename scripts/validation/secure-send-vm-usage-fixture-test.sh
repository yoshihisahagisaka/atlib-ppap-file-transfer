#!/usr/bin/env bash
set -euo pipefail
stop(){ echo "STOP:$1" >&2; exit 1; }
[[ "$(hostname -s)" == "atlib-test-runner" ]] || stop WRONG_HOST
command -v docker >/dev/null || stop DOCKER_MISSING
sudo -n docker version >/dev/null || stop DOCKER_ACCESS_DENIED
[[ -f package-lock.json && -f test/commercialUsageFixtureProvision.postgres.test.cjs ]] || stop INCOMPLETE_WORKSPACE

suffix="${RANDOM}-$$"
network="ss-usage-fixture-${suffix}"
postgres="ss-usage-pg-${suffix}"
cleanup(){ sudo -n docker rm -f "$postgres" >/dev/null 2>&1 || true; sudo -n docker network rm "$network" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM
sudo -n docker network create "$network" >/dev/null
sudo -n docker run -d --name "$postgres" --network "$network" --tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=512m \
  -e POSTGRES_PASSWORD=test-only -e POSTGRES_DB=secure_send_staging postgres:17-bookworm >/dev/null
for _ in $(seq 1 60); do sudo -n docker exec "$postgres" pg_isready -U postgres -d secure_send_staging >/dev/null 2>&1 && break; sleep 1; done
sudo -n docker exec "$postgres" pg_isready -U postgres -d secure_send_staging >/dev/null || stop POSTGRES_NOT_READY
sudo -n docker run --rm --network "$network" --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace" -w /workspace \
  -e SECURE_SEND_USAGE_PROVISION_PG_URL="postgres://postgres:test-only@${postgres}:5432/secure_send_staging" \
  node:24-bookworm bash -euc 'npm ci --ignore-scripts >/dev/null; npm run build >/dev/null; node --test test/commercialUsageFixtureProvision.test.cjs test/commercialUsageFixtureProvision.postgres.test.cjs'
