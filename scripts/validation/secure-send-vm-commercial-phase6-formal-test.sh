#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stop(){ echo "STOP:$1" >&2; exit 2; }
[[ "$(hostname -s)" == atlib-test-runner ]] || stop WRONG_HOST
[[ "$(git hash-object --no-filters scripts/validation/secure-send-vm-commercial-receipt-phase5f-test.sh)" == f6b08149846c7c78e8fa23c78facd8034f525baa ]] || stop BASE_5F_RUNNER_CHANGED
sha256sum -c docs/commercial-phase6-formal.sha256 || stop FORWARD_SOURCE_SHA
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
apply_candidate 015_commercial_prepaid_payment.sql docs/commercial-phase6-forward/015_commercial_prepaid_payment.sql
boot -c 'CREATE ROLE commercial_payment_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;'
apply_candidate 016_commercial_subscpay_attempt.sql docs/commercial-phase6-forward/016_commercial_subscpay_attempt.sql
apply_candidate 017_commercial_signup.sql docs/commercial-phase6-forward/017_commercial_signup.sql
apply_candidate 018_commercial_customer_management.sql docs/commercial-phase6-forward/018_commercial_customer_management.sql
apply_candidate 019_commercial_customer_invitation.sql docs/commercial-phase6-forward/019_commercial_customer_invitation.sql
boot -f - < docs/commercial-receipt-role.phase5f.draft.sql
apply_candidate 020_commercial_receipt.sql docs/commercial-phase6-forward/020_commercial_receipt.sql
apply_candidate 021_commercial_operations.sql docs/commercial-phase6-forward/021_commercial_operations.sql
[[ "$(db -c 'SELECT filename FROM schema_migrations ORDER BY filename')" == "$(cat "$ledger")" ]] || stop POST_LEDGER_EXACT
# Candidate roles must have no login/privilege escalation or memberships.
role_count="$(sudo -n docker exec "$postgres" psql -X -Atq -v ON_ERROR_STOP=1 -U send_bootstrap -d secure_send_staging -c "SELECT count(*) FROM pg_roles r WHERE rolname IN('commercial_payment_writer','commercial_payment_connector','commercial_receipt_writer') AND NOT(rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit) AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid)")"
[[ "$role_count" == 3 ]] || stop ROLE_GATE
[[ "$(protected_counts)" == "$protected_before" ]] || stop PROTECTED_COUNTS_CHANGED
sudo -n docker exec -i "$postgres" psql -X -q -v ON_ERROR_STOP=1 -U send_migrator -d secure_send_staging -f - < docs/commercial-phase6-formal-postflight.sql
# Preserve the original 015–021 ledger and catalog gate. Extend only this
# disposable fixture with the forward read-only contract quote candidate.
quote_sql=docs/commercial-phase6-forward/022_commercial_contract_change_quote.sql
echo '04e767e102eca4e1a8e4da0a451f4e8b04f0bb86b9b9e7030279dcc0b6d94b54  docs/commercial-phase6-forward/022_commercial_contract_change_quote.sql' | sha256sum -c - || stop QUOTE_SOURCE_SHA
quote_ledger="$bundle/quote-ledger.txt"
{ cat "$ledger"; printf '%s\n' 022_commercial_contract_change_quote.sql; } > "$quote_ledger"
ledger="$quote_ledger"
apply_candidate 022_commercial_contract_change_quote.sql "$quote_sql"
[[ "$(db -c 'SELECT filename FROM schema_migrations ORDER BY filename')" == "$(cat "$ledger")" ]] || stop QUOTE_LEDGER_EXACT
[[ "$(protected_counts)" == "$protected_before" ]] || stop QUOTE_PROTECTED_COUNTS_CHANGED
catalog_sql=docs/commercial-phase6-forward/023_commercial_sales_catalog.sql
echo "102b395b7086bfd5751128b1e11d5f27210e362cb9f19e02c6c27804aa992c1e  $catalog_sql" | sha256sum -c - || stop CATALOG_SOURCE_SHA
catalog_ledger="$bundle/catalog-ledger.txt"
{ cat "$ledger"; printf '%s\n' 023_commercial_sales_catalog.sql; } > "$catalog_ledger"
ledger="$catalog_ledger"
apply_candidate 023_commercial_sales_catalog.sql "$catalog_sql"
[[ "$(db -c 'SELECT filename FROM schema_migrations ORDER BY filename')" == "$(cat "$ledger")" ]] || stop CATALOG_LEDGER_EXACT
[[ "$(protected_counts)" == "$protected_before" ]] || stop CATALOG_PROTECTED_COUNTS_CHANGED
echo PHASE6_PRIVATE_SCHEMA_ACL=PASS
# Passwordless LOGIN is restricted to the existing disposable PG17 network.
# No cloud DB role, Secret, IAM or real provider access.
boot -c 'GRANT CONNECT ON DATABASE secure_send_staging TO commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer; ALTER ROLE commercial_payment_writer LOGIN; ALTER ROLE commercial_payment_connector LOGIN; ALTER ROLE commercial_receipt_writer LOGIN;'
sudo -n docker run --rm --pull never --network "$network" --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$PWD:/workspace:ro" -w /tmp \
  -e SECURE_SEND_ADMIN_PG_URL="postgres://send_migrator@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_RUNTIME_PG_URL="postgres://send_runtime@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_STAFF_WRITE_PG_URL="postgres://commercial_staff_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_CUSTOMER_WRITE_PG_URL="postgres://commercial_customer_admin_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_PAYMENT_PG_URL="postgres://commercial_payment_writer@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_CONNECTOR_PG_URL="postgres://commercial_payment_connector@${postgres}:5432/secure_send_staging" \
  -e SECURE_SEND_RECEIPT_PG_URL="postgres://commercial_receipt_writer@${postgres}:5432/secure_send_staging" \
  "$NODE_IMAGE" bash -euc 'mkdir /tmp/work;cp -a /workspace/. /tmp/work/;cd /tmp/work;[[ "$(node -p "process.versions.node.split(\".\")[0]")" == 24 ]];npm ci --ignore-scripts >/dev/null;npm run typecheck:commercial;npm run build;NODE_ENV=test node --test test/commercialPhase6Formal.test.cjs test/commercialPhase6Formal.postgres.test.cjs test/commercialReceiptCandidate.test.cjs test/commercialPricing.test.cjs test/commercialPayment.test.cjs test/commercialPhase4c.test.cjs'
boot -c 'ALTER ROLE commercial_payment_writer NOLOGIN; ALTER ROLE commercial_payment_connector NOLOGIN; ALTER ROLE commercial_receipt_writer NOLOGIN; REVOKE CONNECT ON DATABASE secure_send_staging FROM commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer;'
[[ "$(db -c "SELECT count(*) FROM pg_roles WHERE rolname IN('commercial_payment_writer','commercial_payment_connector','commercial_receipt_writer') AND NOT rolcanlogin")" == 3 ]] || stop ROLE_LOGIN_REMAINS
[[ "$(db -c 'SELECT filename FROM schema_migrations ORDER BY filename')" == "$(cat "$ledger")" ]] || stop FINAL_LEDGER
echo PHASE6_FORMAL_PG17=PASS
