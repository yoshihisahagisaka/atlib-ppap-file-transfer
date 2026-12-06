# Secure Send Staging Identity registration execution readiness (2026-12-06)

This runbook prepares a later, explicitly approved Staging-only execution. It does not authorize Identity observation, Cloud SQL writes, Google login, Cloud Run changes, or public release.

## Reused evidence and remaining difference

Do not repeat the completed database read-only preflight, effective `send_migrator` ACL measurement, independent restore rehearsal, isolated PostgreSQL registration/rollback tests, or the 2026-12-05 IAP observation.

- The signed-IAP observation already returned HTTP 200 on a temporary 0% `identity-observe` Revision, after which the observation environment and tag were removed while `secure-send-upload-stg-00001-htf` remained at 100% and the `phase1` tag remained attached to `secure-send-upload-stg-00004-gul` at 0%.
- Reuse immutable Upload image `sha256:f51f9b55bca1678a25c4849842331be107b1977e2fedf9a941c8e981e9ef828a`; no image build is needed.
- The only new observation data in the later Gate is the candidate Subject handed directly from the approved operator's browser to masked terminal input. The Subject, email, JWT, and Secret must not enter shell history, arguments, environment variables, screenshots, synchronized clipboard, logs, GitHub, or this repository.
- The ACL SQL now expresses each positive privilege as an AND, proves no role membership, rejects runtime table/column INSERT, DELETE and TRUNCATE, and permits UPDATE only on `organizations.status`, `users.status`, and `memberships.status`. The already completed Cloud Shell measurement is authoritative; do not reconnect merely to repeat it.

## Gate 1: read-only Cloud Run preflight

Run immediately before the separately approved observation. Stop if the active project/region/service, immutable image, old Revision 100%, `phase1` 0%, Ready conditions, or tag availability differ. These commands are read-only.

Read-only inspection on 2026-12-06 found service Ready with latest created/Ready cleanup Revision `secure-send-upload-stg-00009-paj`, normal Revision `secure-send-upload-stg-00001-htf` at 100%, `phase1` on `secure-send-upload-stg-00004-gul` at 0%, no `identity-observe` tag, IAP enabled, and the fixed image digest on the latest template. This is evidence for preparation only; repeat the compact preflight immediately before the later mutation Gate because Revision/tag state can change.

```sh
gcloud config get-value project
gcloud run services describe secure-send-upload-stg \
  --project=atlib-secure-send-stg --region=asia-northeast1 --format=export
gcloud run revisions describe secure-send-upload-stg-00001-htf \
  --project=atlib-secure-send-stg --region=asia-northeast1 --format=export
gcloud run revisions describe secure-send-upload-stg-00004-gul \
  --project=atlib-secure-send-stg --region=asia-northeast1 --format=export
gcloud artifacts docker images describe \
  asia-northeast1-docker.pkg.dev/atlib-secure-send-stg/secure-send-stg/secure-send-upload@sha256:f51f9b55bca1678a25c4849842331be107b1977e2fedf9a941c8e981e9ef828a \
  --project=atlib-secure-send-stg --format='value(image_summary.digest)'
```

The service export must show no `identity-observe` tag. Do not print Secret values. Do not infer tag availability from a remembered Revision name.

## Gate 2: reuse the short observation procedure

Use the already accepted ENABLE/DISABLE procedure in a separately approved Cloud Shell session. It may create only a 0%-traffic Revision using the fixed image and `identity-observe` tag. It must preserve normal traffic and `phase1`; it must not change IAP, IAM, OAuth, Secrets, database attachment, service account, resources, or scaling.

The approval reference, approved operator email, exact tag Origin, and expiry are operator inputs. When a script is supplied through a heredoc, read every interactive value from `/dev/tty`, for example:

```sh
read -r APPROVAL_REFERENCE </dev/tty
read -r OPERATOR_EMAIL </dev/tty
read -r OBSERVATION_ORIGIN </dev/tty
read -r OBSERVATION_EXPIRES_AT </dev/tty
```

The expiry must be RFC3339, in the future, and no more than 30 minutes from enablement. `K_SERVICE` remains the Cloud Run-provided `secure-send-upload-stg`; never override it. The feature settings are limited to:

```text
SECURE_SEND_STAGING_IDENTITY_OBSERVATION=enabled
SECURE_SEND_STAGING_IDENTITY_OBSERVATION_EXPIRES_AT=<approved <=30 minute expiry>
SECURE_SEND_STAGING_IDENTITY_OBSERVATION_OPERATOR_EMAIL=<protected operator input>
SECURE_SEND_STAGING_IDENTITY_OBSERVATION_OPERATOR_HD=<optional approved hosted domain>
SECURE_SEND_STAGING_IDENTITY_OBSERVATION_ORIGIN=<exact HTTPS identity-observe tag origin>
```

After the single scheduled same-origin POST, immediately reuse DISABLE_IDENTITY_OBSERVATION: create the 0%-traffic cleanup Revision with all temporary observation settings absent and remove only `identity-observe`. Verify route 404, old Revision 100%, `phase1` 0%, and no service/IAP/IAM/runtime difference. Expiry alone is not cleanup. A failure still requires cleanup; do not route normal traffic to an observation Revision.

## Gate 3: prepare the existing registration CLI

Use Cloud Shell, the successful existing Cloud SQL Auth Proxy loopback path, and the existing Secret for `send_migrator`. Do not retry authentication from `atlib-test-runner`, create a role/Secret, or display the Secret. Before observation, prepare an exact clean checkout and dependencies:

```sh
git clone https://github.com/yoshihisahagisaka/atlib-ppap-file-transfer.git secure-send-identity-gate
cd secure-send-identity-gate
git fetch origin feat/secure-send-commercial-ui-phase1-20261130
git checkout --detach c064a183491a6a8935c6cae7fb680f3ecb1cdd18
test "$(git rev-parse HEAD)" = c064a183491a6a8935c6cae7fb680f3ecb1cdd18
test "$(node --version | cut -d. -f1)" = v24
npm ci --ignore-scripts --no-audit --no-fund
test -f scripts/validation/commercial-identity-fixture-register.cjs
```

Use the same approved Proxy command and Secret version that passed the Cloud Shell ACL Gate. Bind it only to loopback and confirm readiness without query DML. Set a private manifest directory before Identity observation:

```sh
umask 077
mkdir -p "$HOME/.secure-send-fixtures"
chmod 700 "$HOME/.secure-send-fixtures"
OPERATION_ID="$(node -e "process.stdout.write(require('node:crypto').randomUUID())")"
MANIFEST_PATH="$HOME/.secure-send-fixtures/${OPERATION_ID}.json"
```

The later approved operator sets the fixed target and non-secret control values. `DB_URL` uses the existing loopback Proxy and protected Secret; never echo it. Subject and email are deliberately absent here because the CLI reads both from an interactive masked TTY:

```sh
export SECURE_SEND_FIXTURE_ENVIRONMENT=staging
export GCP_PROJECT_ID=atlib-secure-send-stg
export DB_NAME=secure_send_staging
export SECURE_SEND_FIXTURE_DB_ROLE=send_migrator
export SECURE_SEND_FIXTURE_OPERATION_ID="$OPERATION_ID"
export SECURE_SEND_FIXTURE_APPROVAL_REFERENCE='<approved-reference>'
export SECURE_SEND_FIXTURE_MANIFEST_PATH="$MANIFEST_PATH"
export SECURE_SEND_FIXTURE_DB_URL='<existing protected loopback Proxy URL>'
unset SECURE_SEND_FIXTURE_ACTION
node scripts/validation/commercial-identity-fixture-register.cjs </dev/tty
```

Registration is allowed only after the CLI's read-only absence checks succeed. It creates new organization/user UUIDs and exactly four rows (`organizations`, `users`, `user_identities`, `memberships`) in one SERIALIZABLE transaction. The one Membership is active with `can_send=false`; no Plan or Allowance is created and no existing row is reused or updated.

Treat the JSON `status`, protected manifest state, and row counts as authoritative—not process exit code alone:

- `COMMITTED`: registration completed; retain the protected manifest for acceptance and rollback.
- `COMMITTED_MANIFEST_RECOVERY_REQUIRED`: DB commit succeeded but manifest finalization needs the existing protected recovery procedure; do not register again.
- `COMMIT_OUTCOME_UNKNOWN` or remaining `PREPARED`: stop. Do not register, DELETE, or infer the outcome. Set `SECURE_SEND_FIXTURE_ACTION=reconcile` and rerun with the same operation, approval, manifest, connection, and masked Subject/email. Only four exact rows recover to `COMMITTED`; four absent rows recover to `ROLLED_BACK`; partial/mismatch/connection failure is STOP.
- `ERROR`, `STOP`, or any unexpected output: stop without retry or DML.

Rollback is also a separate approval. It uses the same inputs and manifest with `SECURE_SEND_FIXTURE_ACTION=rollback`; only `COMMITTED` is eligible. `ROLLBACK_COMMIT_OUTCOME_UNKNOWN` prohibits repeat DELETE and registration. Use `rollback-reconcile`: four absent rows recover to `ROLLED_BACK`, four exact rows restore `COMMITTED`, and any partial/mismatch is STOP.

## Gate 4: existing normal-Origin Google SSO acceptance

Registration alone does not prove that the OAuth account has the same Subject. Keep the existing normal Revision and normal Origin; do not complete Google OAuth on a tag URL and do not change commercial-UI traffic in this Gate.

1. Pass existing IAP on the normal Origin.
2. Start the existing `/auth/google/login` flow and select the intended account.
3. Confirm callback completion on the normal Origin; do not manually transfer OAuth cookies.
4. Confirm application authorization resolved the registered exact `issuer + subject`, one active organization/user/Membership, and no alternative membership.
5. Confirm `/api/session` returns the intended tenant and `canSend=false` without exposing Subject.
6. Confirm the send form/action remains unavailable and a direct send attempt is rejected.
7. Logout through the existing endpoint and confirm the browser removes the session cookie.
8. Confirm a new browser request to `/api/session` returns 401. This does not prove immediate server-side revocation of a copied stateless cookie; that remains a separate design Gate.

On any identity mismatch, multiple/invalid membership, unexpected send permission, callback error, or tenant-boundary failure, stop. Do not change OAuth, add an Identity endpoint, use Directory API/GAM, modify the fixture, or switch traffic to make the test pass. Use the separately approved rollback procedure only after resolving any registration/rollback UNKNOWN state.

## GO / NO-GO

Preparation is GO only when the read-only Cloud Run preflight matches, the approved observation window/operator are named, the existing Proxy/Secret path and exact checkout are ready, the operation UUID/approval/private manifest are fixed, and rollback ownership is assigned. Actual observation, Cloud SQL registration, Google login, rollback, Cloud Run changes, and public release remain NO-GO until their respective explicit approvals.
