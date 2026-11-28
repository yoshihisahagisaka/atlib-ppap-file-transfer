#!/usr/bin/env bash
# Phase-0 inventory only. No remote fetch, SQL, cloud or Docker mutations.
set -Eeuo pipefail
umask 077
REPO="${SECURE_SEND_CHECKOUT:-$HOME/atlib-test/atlib-ppap-file-transfer}"
EVIDENCE_ROOT="${SECURE_SEND_EVIDENCE_ROOT:-$HOME/atlib-tests/secure-send}"
stop() { printf '[STOP] %s\n' "$1" >&2; exit 2; }
command -v git >/dev/null 2>&1 || stop 'GIT_UNAVAILABLE'
command -v readlink >/dev/null 2>&1 || stop 'READLINK_UNAVAILABLE'
[[ -d "$REPO" ]] || stop 'CHECKOUT_NOT_FOUND'
REPO="$(cd "$REPO" && pwd -P)"
[[ "$(git -C "$REPO" rev-parse --show-toplevel 2>/dev/null)" == "$REPO" ]] || stop 'NOT_GIT_ROOT'
origin="$(git -C "$REPO" remote get-url origin 2>/dev/null || true)"
case "$origin" in
  https://github.com/yoshihisahagisaka/atlib-ppap-file-transfer|https://github.com/yoshihisahagisaka/atlib-ppap-file-transfer.git|git@github.com:yoshihisahagisaka/atlib-ppap-file-transfer|git@github.com:yoshihisahagisaka/atlib-ppap-file-transfer.git) ;;
  *) stop 'WRONG_OR_UNVERIFIED_REPOSITORY_ORIGIN' ;;
esac

home_real="$(cd "$HOME" && pwd -P)"
evidence_real="$(readlink -m -- "$EVIDENCE_ROOT")"
[[ "$evidence_real" == "$home_real/atlib-tests/secure-send" ]] || stop 'EVIDENCE_ROOT_OUTSIDE_ALLOWED_DIRECTORY'
[[ ! -L "$EVIDENCE_ROOT" ]] || stop 'SYMLINK_EVIDENCE_ROOT'
mkdir -p -- "$EVIDENCE_ROOT"
OUT="$(mktemp -d "$EVIDENCE_ROOT/inventory-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
REPORT="$OUT/summary.txt"
report() { printf '%s\n' "$*" | tee -a "$REPORT"; }
report "SECURE_SEND_VM_PHASE0=STARTED"
report "EVIDENCE_DIR=$OUT"
report "GIT_HEAD=$(git -C "$REPO" rev-parse HEAD)"
if [[ -n "$(git -C "$REPO" status --porcelain 2>/dev/null)" ]]; then
  report "GIT_WORKTREE=DIRTY_UNMODIFIED"
else
  report "GIT_WORKTREE=CLEAN"
fi

# Require known validated stacked baseline; never reset a checkout to make it match.
if git -C "$REPO" merge-base --is-ancestor 420fb3dab063ae6f777299e3f0686914dce026c8 HEAD 2>/dev/null; then
  report "CANONICAL_BASE=PASS"
else
  report "CANONICAL_BASE=STOP_EXPECTED_PR11_ANCESTRY"
  exit 2
fi
for path in docs/secure-send-validation-migration-manifest-20261018.json \
  scripts/validation/verify-migration-manifest.cjs src/middleware/commercialSession.ts \
  src/services/pgCommercialUsageStore.ts test/tenantAuthorization.test.cjs \
  test/commercialUsage.test.cjs; do
  [[ -f "$REPO/$path" ]] || stop "REQUIRED_FILE_MISSING:$path"
done
report "SOURCE_FILES=PASS"

if command -v node >/dev/null 2>&1; then
  report "NODE_VERSION=$(node --version)"
  if (cd "$REPO" && env -i PATH="$PATH" HOME="$HOME" \
    node scripts/validation/verify-migration-manifest.cjs > "$OUT/manifest.txt" 2>&1); then
    report "OFFLINE_MIGRATION_MANIFEST=PASS_NODE"
  else
    report "OFFLINE_MIGRATION_MANIFEST=STOP"
    exit 2
  fi
elif command -v python3 >/dev/null 2>&1; then
  report "NODE=UNAVAILABLE_PYTHON_FALLBACK"
  report "PYTHON_VERSION=$(python3 --version)"
  if (cd "$REPO" && env -i PATH="$PATH" HOME="$HOME" \
    python3 scripts/validation/secure-send-vm-manifest-readonly.py > "$OUT/manifest.txt" 2>&1); then
    report "OFFLINE_MIGRATION_MANIFEST=PASS_PYTHON"
  else
    report "OFFLINE_MIGRATION_MANIFEST=STOP_PYTHON"
    exit 2
  fi
else
  report "OFFLINE_MIGRATION_MANIFEST=STOP_NO_NODE_OR_PYTHON"
  exit 2
fi

# Opt-in only: pure in-memory tests, with cloud and DB credentials stripped.
if [[ "${SECURE_SEND_RUN_PURE_TESTS:-0}" == "1" ]]; then
  if command -v node >/dev/null 2>&1 && node --help 2>/dev/null | grep -q -- '--experimental-transform-types' && [[ -d "$REPO/node_modules" ]]; then
    if (cd "$REPO" && env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test \
      node --experimental-transform-types --test \
      test/tenantAuthorization.test.cjs test/commercialUsage.test.cjs > "$OUT/pure-tests.txt" 2>&1); then
      report "PURE_UNIT_TESTS=PASS"
    else
      report "PURE_UNIT_TESTS=STOP"
      exit 2
    fi
  else
    report "PURE_UNIT_TESTS=SKIP_NODE_OR_LOCAL_DEPENDENCIES_MISSING"
  fi
else
  report "PURE_UNIT_TESTS=SKIP_NOT_REQUESTED"
fi

# Read-only Docker container name inventory. Never print or inspect Env/mounts.
if command -v docker >/dev/null 2>&1 && docker ps -a --format '{{.Names}}' > "$OUT/docker-names.txt" 2>/dev/null; then
  if grep -Eq '^(secure-send|ssend)[_-]' "$OUT/docker-names.txt"; then
    report "DEDICATED_DOCKER_CANDIDATE=EXISTS_IDENTITY_UNVERIFIED"
  else
    report "DEDICATED_DOCKER_CANDIDATE=NONE"
  fi
  rm -f -- "$OUT/docker-names.txt"
else
  report "DOCKER_INVENTORY=SKIP_UNAVAILABLE_OR_PERMISSION_DENIED"
fi
report "DB_MIGRATION=NOT_EXECUTED"
report "GCP_DNS_PRODUCTION=NOT_MODIFIED"
report "SMTP_GCS_CUSTOMER_DATA=NOT_ACCESSED"
report "SECURE_SEND_VM_PHASE0=PASS_READONLY"
