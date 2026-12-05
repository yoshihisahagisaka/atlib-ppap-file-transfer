# Secure Send commercial Google SSO E2E readiness (2026-12-05)

This runbook prepares, but does not authorize, Cloud SQL writes, OAuth changes, or Cloud Run traffic changes. General public release remains NO-GO.

## Code fit and remaining boundary

- FIT: Authorization Code + PKCE, signed state cookie, state/nonce/issuer/audience verification, host-only cookies, and `issuer + subject` identity lookup are already implemented.
- FIT: an active organization, user, and membership must resolve to exactly one row. The selector is only a filter and cannot grant membership. Every API request re-resolves the membership.
- FIT: non-safe HTTP methods require the configured normal origin. The commercial UI separates 401, 403, and `canSend=false`, clears in-memory form/history state on logout or principal change, and renders history with `textContent`.
- EXPECTED REJECTION: a state cookie created on the `phase1---...a.run.app` host is not sent to the normal `...run.app` callback host. The callback must return 400 without issuing `secure_send_session`. Do not relax the cookie domain or add a tag-host redirect URI.
- CONFLICT / separate design gate: logout clears the browser cookie, but the HMAC session is stateless. A copied cookie remains cryptographically valid until its one-hour expiry unless membership is suspended. Server-side replay revocation would change the approved authentication/session design and is not part of this change.
- UNKNOWN until the gated E2E: actual Google identity, Staging DB fixture, IAP test-user access, and the normal-origin browser callback.

## Read-only Cloud SQL preflight

Run through the existing approved Cloud SQL connection path and role. Do not print identity values or Secret contents. Bind the intended organization ID, user ID, issuer, and subject using protected local parameters; never put them in shell history, logs, GitHub, or this repository.

```sql
BEGIN READ ONLY;
SELECT current_database(), current_user, current_setting('server_version');

SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('organizations','users','user_identities','memberships',
                     'plan_versions','organization_plan_assignments','send_usage_periods')
ORDER BY table_name, ordinal_position;

SELECT has_table_privilege(current_user, table_name, 'SELECT') AS can_select,
       has_table_privilege(current_user, table_name, 'INSERT') AS can_insert,
       has_table_privilege(current_user, table_name, 'UPDATE') AS can_update,
       has_table_privilege(current_user, table_name, 'DELETE') AS can_delete,
       table_name
FROM (VALUES ('organizations'),('users'),('user_identities'),('memberships'),
             ('organization_plan_assignments'),('send_usage_periods')) AS t(table_name);

-- Bind parameters; report counts/status only, not issuer, subject, or email.
SELECT count(*) AS identity_matches
FROM user_identities WHERE issuer = $1 AND subject = $2;
SELECT o.status AS organization_status, u.status AS user_status,
       m.status AS membership_status, m.role, m.can_send
FROM organizations o
JOIN memberships m ON m.organization_id = o.id
JOIN users u ON u.id = m.user_id
WHERE o.id = $3 AND u.id = $4;
SELECT count(*) AS active_identity_memberships
FROM user_identities i
JOIN users u ON u.id = i.user_id
JOIN memberships m ON m.user_id = u.id
JOIN organizations o ON o.id = m.organization_id
WHERE i.issuer = $1 AND i.subject = $2
  AND o.status = 'active' AND u.status = 'active' AND m.status = 'active';
SELECT count(*) AS current_allowances
FROM send_usage_periods
WHERE organization_id = $3
  AND (allowance->>'startsAt')::bigint <= $5
  AND (allowance->>'endsAt')::bigint > $5;
ROLLBACK;
```

Required result: one intended identity, exactly one active membership, a reviewed `can_send` value, and exactly one current allowance if sending is in scope. Any different result is STOP.

## Identity acquisition and registration gate

1. Confirm the named IAP test user can reach the private normal service origin.
2. Obtain `issuer` and immutable `subject` only from an ID token that the existing application has successfully verified for signature, issuer, audience, nonce, and expiry. Do not infer subject from email.
3. Use an approved operator-only path that does not log token contents or identity values. No such dedicated registration command exists in this repository; selecting the operator, protected input channel, and audit destination is an unresolved approval item.
4. Re-run the read-only preflight. Reject an existing identity bound to another user, multiple active memberships, inactive rows, or an absent/overlapping allowance.
5. In a separately approved DB-write window, use one transaction, explicit UUIDs, and `INSERT` without upsert. Create only missing fixture rows; do not reactivate or overwrite existing customer rows. The reviewed transaction must lock the selected organization before membership/sender-count checks.
6. Verify using count/status-only queries, then record only generated fixture UUIDs in the restricted operational record. Never record issuer, subject, email, tokens, or Secret values in GitHub.

Registration transaction template for that later approved gate (protected bound parameters only):

```sql
BEGIN;
-- $1 organization UUID, $2 organization display name, $3 user UUID,
-- $4 verified issuer, $5 verified subject, $6 verified email.
INSERT INTO organizations(id,name,status) VALUES ($1,$2,'active');
SELECT id FROM organizations WHERE id=$1 FOR UPDATE;
INSERT INTO users(id,status) VALUES ($3,'active');
INSERT INTO user_identities(issuer,subject,user_id,email) VALUES ($4,$5,$3,$6);
INSERT INTO memberships(organization_id,user_id,role,status,can_send)
VALUES ($1,$3,'member','active',true);
-- Apply an allowance only through the already approved allowance workflow;
-- do not hand-craft send_usage_periods JSON in this identity transaction.
COMMIT;
```

If an approved existing test organization is reused, omit its `INSERT`, lock it by UUID, and prove it is the intended active fixture before creating the user-side rows. Never use `ON CONFLICT DO UPDATE`.

Rollback must be pre-written before registration and limited to the generated fixture IDs. In one transaction, first prove there are no transfers, usage reservations/events, or other dependent business rows; then delete the fixture membership and identity, followed by the fixture-only user and organization. If any dependent row exists, STOP and retain the fixture for a separately approved retention/removal decision. Never use email/domain predicates for rollback.

```sql
BEGIN;
-- Abort unless all dependency counts for fixture organization $1 / user $3 are zero.
SELECT count(*) FROM transfer_groups WHERE organization_id=$1 OR sender_user_id=$3;
SELECT count(*) FROM transfers WHERE organization_id=$1 OR sender_user_id=$3;
SELECT count(*) FROM send_usage_reservations WHERE organization_id=$1;
SELECT count(*) FROM send_usage_events WHERE organization_id=$1;
SELECT count(*) FROM send_usage_outbox WHERE organization_id=$1;
SELECT count(*) FROM send_download_observations WHERE organization_id=$1;
DELETE FROM memberships WHERE organization_id=$1 AND user_id=$3;
DELETE FROM user_identities WHERE issuer=$4 AND subject=$5 AND user_id=$3;
DELETE FROM users WHERE id=$3;
-- Delete only an organization created solely for this fixture and only after
-- its approved allowance/plan rows have been removed by their owning workflow.
DELETE FROM organizations WHERE id=$1;
COMMIT;
```

## Normal-origin Staging E2E traffic gate

Prerequisites:

1. IAP tester and private access confirmed.
2. Approved identity fixture and active single membership confirmed without exposing identity values.
3. Old `secure-send-upload-stg-00001-htf` is Ready at 100%; new `secure-send-upload-stg-00004-gul` is Ready at 0% and uses digest `sha256:23bd50e3632cdd60c2b854a0f4275a76eca60ea33681d1503284c8eb651bf1ce`.
4. IAP, IAM, service account, Cloud SQL attachment, environment-variable names, Secret references, CPU/memory/scaling, and normal origin match the approved snapshot.
5. A short acceptance window, operator, observer, and rollback owner are named.

Do not use a 1% mixed rollout. OAuth login and callback are separate requests; mixed revisions can cross between old and new code and make the result nondeterministic. For the approved window, route the normal origin 100% to the new concrete revision, without changing IAP/IAM/OAuth/Secrets/DNS:

```text
gcloud run services update-traffic secure-send-upload-stg \
  --project=atlib-secure-send-stg --region=asia-northeast1 \
  --to-revisions=secure-send-upload-stg-00004-gul=100 --quiet
```

Immediately verify the concrete revision mapping, then test IAP, Google login/callback, single registered membership, `/api/session`, `canSend`, history isolation, logout/browser-cookie removal, and post-logout 401. Do not treat a mock, tag-host callback, or manual cookie transfer as browser E2E.

Rollback on any failure or at the end of the approved window:

```text
gcloud run services update-traffic secure-send-upload-stg \
  --project=atlib-secure-send-stg --region=asia-northeast1 \
  --to-revisions=secure-send-upload-stg-00001-htf=100 --quiet
```

Verify the old concrete revision is Ready and 100%, the new revision is 0%, normal health is restored, and IAP/IAM/runtime settings are unchanged. Do not delete either revision during the acceptance window.
