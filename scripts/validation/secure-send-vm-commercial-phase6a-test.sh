#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stop(){ echo "STOP:$1" >&2; exit 2; }
[[ "$(hostname -s)" == atlib-test-runner ]] || stop WRONG_HOST
[[ "$(git hash-object --no-filters scripts/validation/secure-send-vm-commercial-receipt-phase5f-test.sh)" == f6b08149846c7c78e8fa23c78facd8034f525baa ]] || stop BASE_5F_RUNNER_CHANGED
sha256sum -c docs/commercial-phase6a-forward-candidate.sha256 || stop FORWARD_SOURCE_SHA
# Reuse successful 5F R3 bootstrap exactly, through 014 (not any previous tests).
source <(sed -n '1,29p' scripts/validation/secure-send-vm-commercial-receipt-phase5f-test.sh)
[[ "$postgres" == ss-phase4a-pg-* && "$bundle" == "$PRIVATE_ROOT"/phase4a-* ]] || stop BAD_FIXTURE_TARGET
db(){ sudo -n docker exec "$postgres" psql -X -Atq -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging "$@"; }
boot(){ sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging "$@"; }
ledger=docs/commercial-phase6a-forward-ledger.candidate.txt
[[ "$(db -c 'SELECT filename FROM schema_migrations ORDER BY filename')" == "$(head -n 13 "$ledger")" ]] || stop PRE_LEDGER_EXACT
protected_counts(){ db -c 'SELECT (SELECT count(*) FROM organizations),(SELECT count(*) FROM memberships),(SELECT count(*) FROM transfer_groups)'; }
protected_before="$(protected_counts)"
apply_candidate(){
  local name="$1";shift
  local wrapper="$bundle/$name" prefix
  prefix="$(awk -v name="$name" '$0==name{found=1;exit} {if(NR>1)printf ",";printf "\047%s\047",$0} END{if(!found)exit 2}' "$ledger")"
  [[ "$name" =~ ^0[12][0-9]_[a-z_]+[.]sql$ && ! -e "$wrapper" ]] || stop WRAPPER_GATE
  { echo 'BEGIN;'; echo "SET LOCAL lock_timeout='5s';SET LOCAL statement_timeout='60s';SET LOCAL search_path=public,pg_catalog;"
    echo "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('secure-send-commercial-migration',0));"
    printf '%s\n' 'DO $phase6$ BEGIN'
    printf "IF current_database() <> 'secure_send_staging' OR current_user <> 'send_migrator' OR current_setting('server_version_num')::integer / 10000 <> 17 OR (SELECT array_agg(filename::text ORDER BY filename) FROM public.schema_migrations) IS DISTINCT FROM ARRAY[%s]::text[] THEN RAISE EXCEPTION 'PHASE6_MIGRATION_PRECONDITION'; END IF;\n" "$prefix"
    printf '%s\n' 'END $phase6$;' 
    for f in "$@";do cat "$f";printf '\n';done
    printf "INSERT INTO schema_migrations(filename) VALUES('%s');\n" "$name"
    echo 'COMMIT;'
  } > "$wrapper"
  db -f "/mnt/$name"
}
# Only disposable cluster, no credential, connect grant, login conversion, shared runner or real Migration.
boot -f - < docs/commercial-payment-role.phase5b.draft.sql
apply_candidate 015_commercial_prepaid_payment.sql docs/commercial-prepaid-payment.phase5b.draft.sql docs/commercial-payment-acl.phase5b.draft.sql
boot -c 'CREATE ROLE commercial_payment_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;'
apply_candidate 016_commercial_subscpay_attempt.sql docs/commercial-subscpay-attempt.phase5c.draft.sql
apply_candidate 017_commercial_signup.sql docs/commercial-signup.phase5d.draft.sql
apply_candidate 018_commercial_customer_management.sql docs/commercial-customer-management.phase5e.draft.sql
apply_candidate 019_commercial_customer_invitation.sql docs/commercial-customer-invite.phase5e.draft.sql
boot -f - < docs/commercial-receipt-role.phase5f.draft.sql
apply_candidate 020_commercial_receipt.sql docs/commercial-receipt.phase5f.draft.sql
apply_candidate 021_commercial_operations.sql docs/commercial-operations.phase5gh.draft.sql
[[ "$(db -c 'SELECT filename FROM schema_migrations ORDER BY filename')" == "$(cat "$ledger")" ]] || stop POST_LEDGER_EXACT
# Candidate roles must have no login/privilege escalation or memberships.
role_count="$(sudo -n docker exec "$postgres" psql -X -Atq -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c "SELECT count(*) FROM pg_roles r WHERE rolname IN('commercial_payment_writer','commercial_payment_connector','commercial_receipt_writer') AND NOT(rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit) AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid)")"
[[ "$role_count" == 3 ]] || stop ROLE_GATE
[[ "$(protected_counts)" == "$protected_before" ]] || stop PROTECTED_COUNTS_CHANGED
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f - < docs/commercial-phase6-forward-postflight.sql
echo PHASE6_PRIVATE_SCHEMA_ACL=PASS
# The new test checks real Express compositions with synthetic pools and identity;
# never sends SMTP/merchant traffic. Prior suites are not rerun.
sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace:ro" -w /tmp \
  "$NODE_IMAGE" bash -euc 'mkdir /tmp/work;cp -a /workspace/. /tmp/work/;cd /tmp/work;[[ "$(node -p "process.versions.node.split(\".\")[0]")" == 24 ]];npm ci --ignore-scripts >/dev/null;npm run typecheck:commercial;npm run build;NODE_ENV=test node --test test/commercialPhase6Integration.test.cjs test/subscPayCommercialRenewalNotice.test.cjs && NODE_ENV=test node --test --test-name-pattern="actual candidate router" test/commercialOperationsCandidate.test.cjs'
echo '{"status":"PASS","postgres":17,"node":24,"ledger":20,"paymentReceiptRolesNoLogin":true,"scope":"isolated Phase6 private integration and mock runtime composition","cleanup":"inherited trap"}'
