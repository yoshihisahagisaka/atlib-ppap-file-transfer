#!/usr/bin/env bash
# Phase-6: approved SQL + real runtime tenant/admin history E2E on disposable PG only.
set -Eeuo pipefail
umask 077
stop() { echo "STOP: $*" >&2; exit 2; }
[[ "$(hostname -s)" == atlib-test-runner ]] || stop WRONG_HOST
[[ $# -eq 1 ]] || stop BUNDLE_ABSOLUTE_PATH_REQUIRED

WORK="$HOME/atlib-tests/secure-send/source-phase0-20261128"
MAIN="$HOME/atlib-test/atlib-ppap-file-transfer"
ROOT="$HOME/atlib-tests/secure-send"
BUNDLE="$1"
PG_IMAGE="sha256:87c8b42f423b45d5247e6aa8fdb2e7762fec164c68a50fe3eb07e7bfcaf4dbcf"
NODE_IMAGE="sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4"
DB="send_commercial_usage_test"

git -C "$WORK" merge-base --is-ancestor 96083f34bc44441113b2e00388105473f1d2a9e8 HEAD || stop UNEXPECTED_GIT_ANCESTRY
[[ -z "$(git -C "$WORK" status --porcelain)" ]] || stop DIRTY_WORKTREE
[[ -f "$WORK/test/commercialRealDbValidation.test.cjs" ]] || stop TEST_SOURCE_MISSING
[[ -d "$ROOT" && ! -L "$ROOT" && "$(readlink -f "$ROOT")" == "$ROOT" ]] || stop UNSAFE_ROOT
[[ "$(readlink -f "$BUNDLE")" == "$BUNDLE" && "$(dirname "$BUNDLE")" == "$ROOT" && "$(basename "$BUNDLE")" == approved-bundle-* ]] || stop WRONG_BUNDLE_PATH
[[ -f "$BUNDLE/apply-approved.sql" && ! -L "$BUNDLE" ]] || stop BUNDLE_MISSING
[[ -f "$MAIN/node_modules/pg/package.json" && -f "$MAIN/node_modules/typescript/package.json" ]] || stop MISSING_DEPENDENCIES
cmp -s "$WORK/package-lock.json" "$MAIN/package-lock.json" || stop DEPENDENCIES_LOCK_MISMATCH
[[ "$(sudo -n docker image inspect postgres:17 --format '{{.Id}}')" == "$PG_IMAGE" ]] || stop PG_IMAGE_MISMATCH
[[ "$(sudo -n docker image inspect node:24-trixie-slim --format '{{.Id}}')" == "$NODE_IMAGE" ]] || stop NODE_IMAGE_MISMATCH
[[ -z "$(sudo -n docker ps -a --format '{{.Names}}' | grep -E '^ssend-pg6-' || true)" ]] || stop TEST_CONTAINER_ALREADY_EXISTS
BEFORE="$(sudo -n docker volume ls -q | wc -l)"
[[ "$BEFORE" == 6 ]] || stop EXISTING_VOLUMES_CHANGED

python3 -B - "$BUNDLE" <<'PY'
import hashlib,json,pathlib,sys
b=pathlib.Path(sys.argv[1]);m=json.loads((b/'manifest.json').read_text())
names=['001_init.sql','002_transfer_groups.sql','003_sender_name.sql','004_group_download.sql','006_recipient_cc.sql','007_tenant_foundation.sql','008_commercial_transfer_connection.sql','009_commercial_usage.sql','010_validation_runtime_acl.sql']
assert m['sourceCommit']=='67262a28ff7c446237bd16babd2012f43b32750a'
assert [x['ledgerName'] for x in m['entries']+[m['acl']]]==names
assert sorted(p.name for p in b.iterdir())==sorted(names+['apply-approved.sql','manifest.json'])
for e in m['entries']+[m['acl']]:
 raw=(b/e['ledgerName']).read_bytes()
 assert len(raw)==e['bytes'] and hashlib.sha256(raw).hexdigest()==e['sha256']
w=(b/'apply-approved.sql').read_text()
assert 'WRONG_TARGET' in w and 'EMPTY_DATABASE_REQUIRED' in w
assert w.count('\\ir ')==9 and w.count("SET LOCAL lock_timeout='5s'")==10
print('APPROVED_BUNDLE_RECHECK=PASS')
PY

RUN="$(mktemp -d "$ROOT/real-pg-api-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")"
WS="$RUN/workspace";mkdir -m 700 "$WS"
echo "EVIDENCE_DIR=$RUN"
git -C "$WORK" archive --format=tar HEAD src test package.json package-lock.json tsconfig.json |
  tar -x -f - -C "$WS"
mkdir -m 700 "$WS/node_modules"

PG_NAME="ssend-pg6-$(date -u +%Y%m%d%H%M%S)-$RANDOM"
STARTED=0
cleanup() {
 rc=$?
 trap - EXIT
 set +e
 if [[ "$STARTED" == 1 ]] && sudo -n docker container inspect "$PG_NAME" >/dev/null 2>&1; then
  sudo -n docker stop --time 10 "$PG_NAME" >/dev/null || { echo "CLEANUP_FAILED=$PG_NAME" >&2;rc=1; }
 fi
 after="$(sudo -n docker volume ls -q | wc -l)"
 if [[ "$after" != "$BEFORE" ]]; then echo "STOP: VOLUME_COUNT_CHANGED:$after" >&2;rc=1;fi
 exit "$rc"
}
trap cleanup EXIT
STARTED=1

sudo -n docker run --detach --rm --pull never \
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
 if sudo -n docker exec "$PG_NAME" pg_isready -U send_bootstrap -d postgres >/dev/null 2>&1; then READY=1;break;fi
 sleep 1
done
[[ "$READY" == 1 ]] || stop PG_NOT_READY
echo 'ISOLATED_PG17_READY=PASS'

for file in 001_init.sql 002_transfer_groups.sql 003_sender_name.sql 004_group_download.sql 006_recipient_cc.sql 007_tenant_foundation.sql 008_commercial_transfer_connection.sql 009_commercial_usage.sql 010_validation_runtime_acl.sql apply-approved.sql manifest.json; do
 host_hash="$(sha256sum "$BUNDLE/$file" | awk '{print $1}')"
 mounted_hash="$(sudo -n docker exec "$PG_NAME" sha256sum "/mnt/$file" | awk '{print $1}')"
 [[ "$host_hash" == "$mounted_hash" ]] || stop MOUNT_HASH_MISMATCH
done
echo 'MOUNTED_APPROVED_FILES_HASH=PASS'

sudo -n docker exec -i "$PG_NAME" psql -X -q -v ON_ERROR_STOP=1 \
 -v send_db="$DB" -U send_bootstrap -d postgres \
 -f - < "$WORK/docs/secure-send-local-db-bootstrap.sql"
sudo -n docker exec "$PG_NAME" psql -X -q -v ON_ERROR_STOP=1 \
 -U send_migrator -d "$DB" -f /mnt/apply-approved.sql
[[ "$(sudo -n docker exec "$PG_NAME" psql -X -A -t -q -U send_migrator -d "$DB" -c 'SELECT count(*) FROM public.schema_migrations')" == 9 ]] || stop MIGRATION_LEDGER_MISMATCH
echo 'FORMAL_MIGRATIONS_AND_ACL=PASS'

sudo -n docker run --rm --pull never \
 --name "ssend-pg6-node-$(date -u +%Y%m%d%H%M%S)-$RANDOM" \
 --network "container:$PG_NAME" --read-only \
 --cap-drop ALL --security-opt no-new-privileges \
 --memory 1024m --cpus 2 --pids-limit 128 \
 --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,nosuid,nodev,size=64m \
 --mount "type=bind,src=$WS,dst=/workspace" \
 --mount "type=bind,src=$MAIN/node_modules,dst=/workspace/node_modules,readonly" \
 --workdir /workspace \
 --env HOME=/tmp \
 --env NODE_ENV=test \
 --env SECURE_SEND_PHASE6_DISPOSABLE_ONLY=yes \
 --env SECURE_SEND_PHASE6_MIGRATOR_URL="postgresql://send_migrator@127.0.0.1:5432/$DB" \
 --env SECURE_SEND_PHASE6_RUNTIME_URL="postgresql://send_runtime@127.0.0.1:5432/$DB" \
 --entrypoint /bin/sh "$NODE_IMAGE" -ec '
  set -eu
  node ./node_modules/typescript/bin/tsc -p tsconfig.json
  echo "COMMERCIAL_TYPESCRIPT_BUILD=PASS"
  node --test test/commercialRealDbValidation.test.cjs
 ' 2>&1 | tee "$RUN/real-pg-api-test-output.txt"

[[ -z "$(git -C "$WORK" status --porcelain)" ]] || stop ORIGINAL_SOURCE_CHANGED
echo 'SECURE_SEND_REAL_PG_APP_RUNTIME=PASS'
echo 'NOTE=This_was_a_disposable_PG17_cluster_only_no_real_GCP_SSO_GCS_SMTP'
