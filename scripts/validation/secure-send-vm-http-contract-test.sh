#!/usr/bin/env bash
# Secure Send commercial HTTP contracts, local-only synthetic fixtures.
# No GCP/SMTP/GCS/real SSO/DB, no npm install, no production mutation.
set -Eeuo pipefail
umask 077
stop() { printf '[STOP] %s\n' "$*" >&2; exit 2; }

[[ "$(hostname -s)" == "atlib-test-runner" ]] || stop "WRONG_VM"
[[ $# -eq 0 ]] || stop "NO_ARGS_ALLOWED"

WORK="$HOME/atlib-tests/secure-send/source-phase0-20261128"
MAIN="$HOME/atlib-test/atlib-ppap-file-transfer"
BASE="$HOME/atlib-tests/secure-send"
IMAGE="sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4"

[[ -d "$WORK" && -d "$MAIN/node_modules" ]] || stop "SOURCE_OR_DEPENDENCIES_MISSING"
git -C "$WORK" merge-base --is-ancestor eb52d8a1b9074563176763c7dbf43a0acef75211 HEAD || stop "UNVERIFIED_BASE"
[[ -z "$(git -C "$WORK" status --porcelain)" ]] || stop "DIRTY_WORKTREE"
[[ -f "$MAIN/node_modules/pg/package.json" && -f "$MAIN/node_modules/typescript/package.json" ]] || stop "REQUIRED_DEPENDENCIES_MISSING"
[[ -f "$MAIN/node_modules/express/package.json" && -f "$MAIN/node_modules/jose/package.json" ]] || stop "HTTP_DEPENDENCIES_MISSING"
cmp -s "$WORK/package-lock.json" "$MAIN/package-lock.json" || stop "LOCKFILE_MISMATCH"

[[ "$(sudo -n docker image inspect node:24-trixie-slim --format '{{.Id}}')" == "$IMAGE" ]] || stop "NODE_IMAGE_MISMATCH"
[[ -d "$BASE" && ! -L "$BASE" && "$(readlink -f "$BASE")" == "$BASE" ]] || stop "UNSAFE_TEST_BASE"
[[ -z "$(sudo -n docker ps -a --format '{{.Names}}' | grep '^ssend-http-contract-' || true)" ]] || stop "PRIOR_CONTAINER_EXISTS"
BEFORE_VOLUMES="$(sudo -n docker volume ls -q | wc -l)"
[[ "$BEFORE_VOLUMES" == 6 ]] || stop "DOCKER_VOLUME_INVENTORY_CHANGED"

RUN="$(mktemp -d "$BASE/http-contract-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
WS="$RUN/workspace"
mkdir -m 700 "$WS"
echo "EVIDENCE_DIR=$RUN"
echo "SOURCE_HEAD=$(git -C "$WORK" rev-parse HEAD)"

# Git archive copies only tracked source/test/build metadata. No .env, credentials,
# host npm config, or prior user's modified/untracked files are included.
git -C "$WORK" archive --format=tar HEAD \
  src test scripts package.json package-lock.json tsconfig.json \
  | tar -x -f - -C "$WS"
mkdir -m 700 "$WS/node_modules"

# The source checkout is never mounted writable. The new private copy is the
# only writable host bind; dependencies are a separate readonly nested mount.
CONTAINER="ssend-http-contract-$(date -u +%Y%m%d%H%M%S)-$RANDOM"
sudo -n docker run --rm --pull never \
  --name "$CONTAINER" \
  --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges \
  --pids-limit 128 --memory 1024m --cpus 2 \
  --user "$(id -u):$(id -g)" \
  --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --mount "type=bind,src=$WS,dst=/workspace" \
  --mount "type=bind,src=$MAIN/node_modules,dst=/workspace/node_modules,readonly" \
  --workdir /workspace \
  --env HOME=/tmp --env NODE_ENV=test \
  --entrypoint /bin/sh \
  "$IMAGE" -ec '
    set -eu
    node ./node_modules/typescript/bin/tsc -p tsconfig.json
    echo "COMMERCIAL_TYPESCRIPT_BUILD=PASS"
    node --test test/commercialConnection.test.cjs test/historyExport.test.cjs
  ' 2>&1 | tee "$RUN/http-test-output.txt"

[[ -z "$(git -C "$WORK" status --porcelain)" ]] || stop "ORIGINAL_WORKTREE_CHANGED"
[[ -z "$(sudo -n docker ps -a --format '{{.Names}}' | grep '^ssend-http-contract-' || true)" ]] || stop "TEMP_CONTAINER_REMAINS"
[[ "$(sudo -n docker volume ls -q | wc -l)" == "$BEFORE_VOLUMES" ]] || stop "VOLUME_INVENTORY_CHANGED"

echo "COMMERCIAL_HTTP_CONTRACT_LOCAL=PASS"
echo "NOTE=Real_Google_Microsoft_SSO_SMTP_GCS_CloudSQL_ClamAV_browser_E2E_NOT_TESTED"
