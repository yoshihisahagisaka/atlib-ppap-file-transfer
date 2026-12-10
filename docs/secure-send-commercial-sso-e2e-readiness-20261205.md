# Secure Send commercial Google SSO E2E readiness (2026-12-05)

This runbook prepares, but does not authorize, Cloud SQL writes, OAuth changes, or Cloud Run traffic changes. General public release remains NO-GO.

## Code fit and remaining boundary

- FIT: Authorization Code + PKCE, signed state cookie, state/nonce/issuer/audience verification, host-only cookies, and `issuer + subject` identity lookup are already implemented.
- FIT: an active organization, user, and membership must resolve to exactly one row. The selector is only a filter and cannot grant membership. Every API request re-resolves the membership.
- FIT: non-safe HTTP methods require the configured normal origin. The commercial UI separates 401, 403, and `canSend=false`, clears in-memory form/history state on logout or principal change, and renders history with `textContent`.
- EXPECTED REJECTION: a state cookie created on the `phase1---...a.run.app` host is not sent to the normal `...run.app` callback host. The callback must return 400 without issuing `secure_send_session`. Do not relax the cookie domain or add a tag-host redirect URI.
- CONFLICT / separate design gate: logout clears the browser cookie, but the HMAC session is stateless. A copied cookie remains cryptographically valid until its one-hour expiry unless membership is suspended. Server-side replay revocation would change the approved authentication/session design and is not part of this change.
- UNKNOWN until the gated E2E: actual Google identity, Staging DB fixture, IAP test-user access, and the normal-origin browser callback.

## Google identity acquisition decision

- The repository and the related local atLIB worktrees contain no approved Admin SDK Directory API client, GAM/GAMADV-XTD3 workflow, domain-wide-delegation configuration, or protected handoff command for Directory `User.id`.
- Neither GAM variant is installed in the checked workstation environment. A read-only query of enabled APIs could not complete because the existing gcloud credential requires interactive reauthentication; this is not authorization to log in, change account, enable an API, or add a scope.
- The intended test account was not supplied, so managed-account status cannot be established. **Directory API acquisition is therefore UNKNOWN and STOP for the registration gate.**
- Google documents that Directory `users.get` can return the unique `User.id`, but requires an already-approved Directory scope such as `admin.directory.user.readonly`: https://developers.google.com/workspace/admin/directory/reference/rest/v1/users/get
- Google OIDC documents `sub` as the stable Google Account identifier, and the Discovery issuer is `https://accounts.google.com`: https://developers.google.com/identity/openid-connect/openid-connect and https://developers.google.com/identity/openid-connect/reference

Allowed future paths, in priority order:

1. Reuse an existing Workspace-admin read-only Directory workflow only after its owner, delegated administrator, client, scope, audit destination, and protected output channel are identified and approved. Retrieve only the intended managed user and hand the returned `User.id` directly to the DB registration operator through that protected channel.
2. If no approved Directory workflow exists, use the existing Secure Send OAuth client and normal callback only in a separately approved bootstrap observation flow that validates the ID token with the existing OIDC verifier and returns no session for the still-unregistered identity. The application currently discards the verified claims on membership denial and has no secret-safe capture path, so this alternative requires a separate design/review; do not add logging or expose claims in an error response.

Do not add Directory scopes to the Secure Send OAuth client, create a service account, grant domain-wide delegation, use tokeninfo as a production registration path, or copy an ID token into a shell/GitHub log.

### Existing IAP assertion option

Google documents that a signed IAP assertion uses ES256, the IAP JWKS, issuer `https://cloud.google.com/iap`, a Cloud Run service audience, and a maximum lifetime of about ten minutes. For `identity_source=GOOGLE`, an IAP `sub` such as `accounts.google.com:<id>` contains an ID equivalent to the Google OIDC/Directory user ID. Workforce identities use a different source and subject namespace and must not be normalized: https://cloud.google.com/iap/docs/signed-headers-howto and https://cloud.google.com/docs/authentication/token-types#iap-assertions

`src/lib/iapGoogleIdentity.ts` implements this option without changing a product route. It verifies the signed assertion from `x-goog-iap-jwt-assertion`, exact Staging service audience, issuer, ES256 key, `iat`/`exp` and lifetime, `identity_source=GOOGLE`, `accounts.google.com:<digits>`, and the signed email/optional hosted-domain of the approved operator. It never trusts `X-Goog-Authenticated-User-Id` alone and returns only `{issuer:'https://accounts.google.com', subject}`.

Directory API is unnecessary for a particular registration only when all of the following are true:

1. The request reached a separately approved Staging-only observation route through existing IAP.
2. The IAP assertion passes the verifier for the exact Cloud Run audience.
3. `identity_source=GOOGLE`; Workforce/external/service identities are rejected.
4. The signed operator identity matches the pre-approved tester.
5. The subsequently selected Google OAuth account produces a verified OIDC `sub` exactly equal to the normalized IAP subject. An email match is insufficient.

The code now contains `POST /__staging/identity-observe`, but it is not mounted unless every startup gate below passes. With the flag absent/disabled the path is an ordinary 404. A bad Project, service, mode, window, or operator configuration fails startup; an expired mounted window returns a generic 403. No DB dependency is injected into the route.

Required settings for a separately approved observation Revision:

```text
SECURE_SEND_COMMERCIAL_MODE=enabled
GCP_PROJECT_ID=atlib-secure-send-stg
K_SERVICE=secure-send-upload-stg                 # Cloud Run supplied; must match
SECURE_SEND_STAGING_IDENTITY_OBSERVATION=enabled
SECURE_SEND_STAGING_IDENTITY_OBSERVATION_EXPIRES_AT=<RFC3339, now < value <= now+30m>
SECURE_SEND_STAGING_IDENTITY_OBSERVATION_OPERATOR_EMAIL=<approved operator; never GitHub/log>
SECURE_SEND_STAGING_IDENTITY_OBSERVATION_OPERATOR_HD=<optional exact hosted domain>
SECURE_SEND_STAGING_IDENTITY_OBSERVATION_ORIGIN=https://<exact identity-observe tag host>
```

The audience is compiled as the approved service value `/projects/747923289662/locations/asia-northeast1/services/secure-send-upload-stg`; it is never derived from Host. POST additionally requires the exact configured HTTPS tag Origin. A missing or mismatched Origin is denied, and Fetch Metadata is denied when present and not `same-origin`; Host is not an authentication input. The response sets `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, a no-content CSP, and `nosniff`; no CORS permission is added. Existing commercial HTTP serialization records only the non-sensitive route and status, never headers or response bodies.

HTTP 200 does not make the observation one-time. The implementation deliberately provides no new state store. Operational single-use is enforced by a maximum 30-minute window, one named operator, one scheduled observation, and immediate disable/removal in a separately approved deployment Gate. Repeating the request inside that window remains technically possible and must not be described as one-time cryptographic use.

For protected handoff, the approved operator opens the route through IAP during the acceptance window and transfers the one-time successful response directly into the separately approved registration tool's masked interactive stdin. The response must contain the candidate subject only on HTTP 200, never in a URL, redirect, error, telemetry, screenshot, shell argument, clipboard-sync service, or GitHub record. Registration does not prove OAuth identity equality. Per PR #21 decision comment 7433930752, the approved sequence is: signed-IAP candidate Subject acquisition; Staging-only `can_send=false` fixture registration; existing normal-origin Google OAuth; then application authorization by exact verified `issuer + subject`. Only that final OAuth/application result proves the match. No second OAuth Subject observation endpoint, Directory API, GAM, or new OAuth client is introduced.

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

Stage-specific expected results:

- Before a new registration: `identity_matches=0`; the generated fixture organization/user IDs must also be absent. A result of 1 means reuse/reconciliation review, not another INSERT. More than 1 is impossible under the intended key and is STOP/schema-drift evidence.
- After the separately approved registration: `identity_matches=1`, `active_identity_memberships=1`, the intended organization/user are active, and `can_send` equals the approved fixture setting.
- Before sending is exercised: exactly one current allowance must exist. Identity-only SSO observation may proceed with `can_send=false`; absence of an allowance must not be silently treated as unlimited.

The preflight must also confirm database `secure_send_staging`, PostgreSQL 17, the reviewed migration ledger/hash set, role ACL including column privileges, and a restorable Staging backup. Any mismatch is STOP.

## Identity acquisition and registration gate

1. Obtain the candidate Google Subject only from the separately approved signed-IAP observation and protected handoff. Do not infer Subject from email and do not call the candidate an OAuth match.
2. Register only the dedicated Staging fixture with one active Membership and `can_send=false`; registration is not an OAuth E2E PASS.
3. Use `scripts/validation/commercial-identity-fixture-register.cjs` only in the separately approved DB-write Gate. It accepts Subject and identity email exclusively through a masked interactive TTY; neither value is accepted through arguments or environment variables. The operator must manually transcribe the browser-observed Subject without screenshots, GitHub, shell history, or synchronized clipboard.
4. Re-run the read-only preflight. Reject an existing identity bound to another user, multiple active memberships, inactive rows, or an absent/overlapping allowance.
5. In a separately approved DB-write window, use one transaction, explicit random UUIDs generated for this fixture, and `INSERT` without upsert. Create only missing fixture rows; do not reactivate or overwrite existing customer rows. The reviewed transaction must lock the selected organization before membership/sender-count checks.
6. Verify using count/status-only queries, then record only generated fixture UUIDs in the restricted operational record. Never record issuer, subject, email, tokens, or Secret values in GitHub. In the next Gate, use the existing normal-origin Google login; exact verified `issuer + subject` resolution and application authorization prove equality, while a different account must fail closed.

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
VALUES ($1,$3,'member','active',false);
-- Apply an allowance only through the already approved allowance workflow;
-- do not hand-craft send_usage_periods JSON in this identity transaction.
COMMIT;
```

If an approved existing test organization is reused, omit its `INSERT`, lock it by UUID, and prove it is the intended active fixture before creating the user-side rows. Never use `ON CONFLICT DO UPDATE`.

At registration, store a restricted fixture manifest outside GitHub containing the operation ID, generated organization/user UUIDs, their exact returned `created_at` values, approved operator, environment/database, and approval reference. Do not include email, subject, token, or Secret. Pre-registration read-only checks must prove both UUIDs absent; post-registration checks must prove those exact UUIDs and timestamps were created by this operation.

The registration command requires explicit `staging`, project, database, expected database role, approved operation UUID, approval reference, protected manifest path, and the existing approved PostgreSQL connection. It checks PostgreSQL 17, `current_database()`, and `current_user` in a read-only preflight and again inside a `SERIALIZABLE` transaction. It generates new organization/user UUIDs, takes the canonical organization advisory lock, rechecks UUID/identity/membership absence, creates exactly one active member membership with `can_send=false`, and does not create a Plan or Allowance. Standard output contains only status, counts, and `canSend`.

Before connecting, the command creates an exclusive mode-0600 `PREPARED` manifest in a private directory. The manifest fixes the operation ID, generated UUIDs, exact inserted timestamps, target and approval reference, but contains no Subject or email. After COMMIT it is atomically changed to `COMMITTED`. If that final write fails, the command returns `COMMITTED_MANIFEST_RECOVERY_REQUIRED`; do not retry registration. Reconcile the PREPARED UUID/timestamps against the DB using count/status-only queries, then atomically mark the protected manifest `COMMITTED` or invoke the fail-closed rollback with the Subject re-entered through the protected channel. If the DB transaction fails, zero matching rows plus the `ROLLED_BACK`/PREPARED record is the recovery condition.

COMMIT has a separate uncertainty boundary. Before sending COMMIT, a confirmed transaction error is rolled back and may transition PREPARED to `ROLLED_BACK`. After COMMIT has been sent, only a received success response permits `COMMITTED`. If the response is lost or COMMIT throws, the command does not issue a follow-up rollback, does not retry registration or DELETE, returns `COMMIT_OUTCOME_UNKNOWN`, and preserves/transitions the manifest to that non-terminal state. Treat a remaining PREPARED manifest after an attempted COMMIT identically conservatively if the UNKNOWN manifest update itself failed.

Recovery uses `SECURE_SEND_FIXTURE_ACTION=reconcile`, the same approved connection/operation/approval settings, the protected manifest, and masked re-entry of Subject and email. It opens a new `SERIALIZABLE READ ONLY` transaction and verifies the operation UUID, both fixture UUIDs and exact timestamps, exact Identity ownership and values, the single active member Membership with `can_send=false`, and all four row counts. Four exact rows permit an atomic manifest transition to `COMMITTED`; four absent rows permit `ROLLED_BACK`. Any partial presence, ownership/value mismatch, database/role mismatch, connection failure, or manifest write failure is STOP/recovery-required. A terminal COMMITTED or ROLLED_BACK manifest cannot be reconciled again. While UNKNOWN/PREPARED is unresolved, registration and rollback are prohibited.

Rollback must be pre-written before registration and limited to that manifest. Use `scripts/validation/commercial-identity-fixture-rollback.cjs` through the existing approved `pg` connection. It begins `SERIALIZABLE`, takes the canonical organization advisory lock, locks organization/user/membership/identity rows in order, validates exact ownership and the manifest `created_at` provenance, checks every known tenant dependency twice, and throws before DELETE on any mismatch. Its catch path explicitly issues `ROLLBACK`; its return value contains counts only. Zero dependencies alone never proves that an organization or user is disposable.

The supported rollback CLI is the same `commercial-identity-fixture-register.cjs` entry point with `SECURE_SEND_FIXTURE_ACTION=rollback`. It reuses the Staging/project/database/role/operation/approval validation, protected manifest reader, masked TTY Subject input, and PostgreSQL target preflight. Rollback is allowed only from a valid `COMMITTED` manifest. Before DB work the manifest becomes `ROLLBACK_PREPARED`; a confirmed pre-COMMIT failure restores `COMMITTED`. Success records only count/status and transitions to `ROLLED_BACK`. Existing UUID/timestamp locks, dependency SQL, lock ordering, and DELETE ordering remain unchanged.

Rollback has its own uncertainty states and never reuses registration UNKNOWN as a success signal. If the DELETE transaction sends COMMIT but its response is lost, the CLI returns and records `ROLLBACK_COMMIT_OUTCOME_UNKNOWN`, issues no follow-up ROLLBACK/DELETE/registration, and rejects rollback re-execution. Use `SECURE_SEND_FIXTURE_ACTION=rollback-reconcile` with the same manifest and masked Subject. A new `SERIALIZABLE READ ONLY` transaction classifies exactly four absent rows as `ROLLED_BACK`, or four exact rows with the original UUIDs/timestamps/Identity/single active non-sender Membership as `COMMITTED` (rollback did not take effect). Partial data, mismatch, connection/target failure, or manifest finalization failure is STOP/recovery-required. Do not run registration or rollback while `ROLLBACK_PREPARED` or `ROLLBACK_COMMIT_OUTCOME_UNKNOWN` remains unresolved.

Dependencies include transfer groups/transfers, plan assignment, usage periods/reservations/events/outbox, and download observations. Plan or allowance rows are not silently deleted; their presence rejects identity rollback and must be removed by their owning approved workflow first. A concurrent cooperating writer uses the same advisory lock; SERIALIZABLE/FK errors also fail the transaction. The local mock fixture proves query ordering and fail-closed control flow, but it does not replace the separately approved disposable-PostgreSQL lock/serialization test.

On 2026-12-05 the existing `atlib-test-runner` VM was used with dedicated temporary Docker network, PostgreSQL 17 tmpfs data, and Node.js 24 container. Six real-PostgreSQL tests passed: normal rollback, manifest mismatch/full rollback, canonical advisory-lock writer serialization, organization/user row-lock fencing of a non-cooperating writer, database `40001` rollback, and unlisted FK `23503` rollback. The containers/network were removed by trap and the exact temporary directory was removed after verification. No Cloud SQL or existing container was used.

On 2026-12-05 the same VM pattern was used for the registration tool with another dedicated network, PostgreSQL 17 tmpfs database, and temporary directory. Seven tests passed: normal non-sender registration, duplicate rejection, existing Identity rejection, other-organization membership rejection, wrong database/role rejection, transaction-failure full rollback, and post-COMMIT manifest failure recovery followed by the existing fail-closed rollback. All temporary resources were removed. No Cloud SQL or customer/test Identity was accessed.

On 2026-12-06 four new rollback-CLI tests were run in an isolated PostgreSQL 17 tmpfs database without repeating the prior ten registration tests: normal rollback, dependency/wrong-role rejection, database COMMIT followed by lost client response plus read-only deletion reconciliation and retry refusal, and partial-row STOP. All four passed and all dedicated containers, network, and temporary files were removed.

## Normal-origin Staging E2E gates

### Gate 1: existing revision SSO proof — no traffic change

The existing 100% revision `secure-send-upload-stg-00001-htf` already contains the Google SSO backend. After the identity registration gate, first use the normal origin `https://secure-send-upload-stg-747923289662.asia-northeast1.run.app` without changing traffic:

1. Confirm the old concrete revision remains Ready and 100%, IAP remains enabled, and anonymous IAM is absent.
2. Pass IAP as the named tester and start `/auth/google/login` on the normal origin.
3. Complete Google authorization and callback to the same normal origin.
4. Confirm registered issuer/subject, one active membership, session Cookie issuance, and successful `/api/session`.
5. Log out, confirm browser Cookie removal, and confirm a new browser request without that Cookie receives 401.

This proves the existing backend SSO path only. It does not prove the new commercial UI. A copied stateless Cookie may remain usable until its one-hour expiry while membership remains active; immediate replay revocation remains a separate pre-public-release design gate.

### Gate 2: new commercial UI — separately approved traffic window

Prerequisites:

1. Gate 1 SSO proof passed on the existing revision.
2. IAP tester and private access confirmed; approved identity fixture and active single membership confirmed without exposing identity values.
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

### Observation image and 0% Revision plan (not executed)

1. Build only the Staging Upload image from the existing `Dockerfile.staging.upload` through `cloudbuild.staging.upload.yaml`. This upload-only projection of the existing Staging Cloud Build configuration avoids rebuilding Download or Scan. The Dockerfile already copies compiled `dist`, so no new image layout is required.
2. Run the existing image vulnerability scan; STOP on CRITICAL or any newly introduced HIGH.
3. Deploy the immutable digest with `--no-traffic` and a separate tag. Read-only service inspection on 2026-12-05 showed only `phase1` in use; candidate `identity-observe` was unused. Recheck immediately before deployment.
4. Preserve `phase1`, old Revision 100%, IAP/IAM, OAuth, Secrets, DB, service account, Cloud SQL, resources, and scaling. Add only the approved short-window observation environment values to the new 0% Revision.
5. Through the tag URL and existing IAP, confirm 404 while disabled, then the signed-JWT success/rejection matrix during the approved window. Never collect a real value into test logs.
6. Immediately after the single scheduled observation, create a 0%-traffic cleanup Revision with the observation flag, expiry, operator email/domain, and observation Origin all absent. Preserve normal traffic at 100% on the old Revision and preserve the existing `phase1` tag. Remove only the `identity-observe` tag, verify the route is 404, then delete the observation Revision only under a separate cleanup approval. Expiry or tag removal alone is not claimed to remove the feature from an already running Revision.
