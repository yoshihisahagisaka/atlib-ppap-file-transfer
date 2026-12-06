# Secure Send commercial transfer E2E readiness (2026-12-06)

## Scope and inherited evidence

This gate prepares the already registered Staging-only Identity fixture for a real send/receive test. It does not write Cloud SQL, send mail/files, change GCS CORS, deploy Cloud Run, change traffic/IAM/IAP/OAuth/Secrets, or merge PR #21. The following evidence is inherited without repetition: Issue #16 comments `7457048396`, `7457918400`, `7458023640`, `7458335997`; PR #21 comments `7458335102`, `7458379517`.

The authorization model remains verified Google `issuer + subject`, one active organization/user/membership, and per-request membership revalidation. Contract preparation does not alter authentication.

## Approved snapshot and protected files

Use a fixed Git SHA, Node.js 24, `npm ci`, and `npm run build` in the already approved Cloud Shell/Auth Proxy path. Never pass the Identity subject, email, DB password, signed URL, or SMTP secret in arguments, environment output, logs, GitHub, or screenshots.

The existing Identity fixture manifest remains the tenant provenance. Create a separate mode `0600` contract snapshot and a separate, non-existing mode `0600` result manifest path. The snapshot must contain:

- exact operation UUID, approval reference, fixture organization/user UUIDs;
- exact Staging project/database/role (`atlib-secure-send-stg`, `secure_send_staging`, `send_migrator`);
- period/order/revision and plan ID/version;
- contracted senders 1, sender limit 1, base quota `5,000,000,000` bytes (decimal 5 GB), warning 80%, retention 7 days, `can_send` activation requested only after allowance confirmation;
- explicitly approved period boundaries/effective time, maximum file bytes, reservation TTL, download window, and download-alert bytes.

The last four policy values are deliberately not defaulted. They remain an approval input; unit-test fixture values are not commercial decisions.

Required environment (values are examples/placeholders, not shell history):

```text
SECURE_SEND_FIXTURE_ENVIRONMENT=staging
GCP_PROJECT_ID=atlib-secure-send-stg
DB_NAME=secure_send_staging
SECURE_SEND_FIXTURE_DB_ROLE=send_migrator
SECURE_SEND_FIXTURE_OPERATION_ID=<approved UUID>
SECURE_SEND_FIXTURE_APPROVAL_REFERENCE=<approved reference>
SECURE_SEND_FIXTURE_MANIFEST_PATH=<private committed identity manifest>
SECURE_SEND_FIXTURE_DB_URL=<existing Auth Proxy loopback URL>
SECURE_SEND_USAGE_SNAPSHOT_PATH=<private approved snapshot>
SECURE_SEND_USAGE_MANIFEST_PATH=<new private result manifest>
```

Run only one explicit action at a time:

```powershell
$env:SECURE_SEND_USAGE_ACTION = 'prepare'
node scripts/validation/commercial-usage-fixture-provision.cjs

$env:SECURE_SEND_USAGE_ACTION = 'reconcile'
node scripts/validation/commercial-usage-fixture-provision.cjs

$env:SECURE_SEND_USAGE_ACTION = 'activate'
node scripts/validation/commercial-usage-fixture-provision.cjs

$env:SECURE_SEND_USAGE_ACTION = 'stop'
node scripts/validation/commercial-usage-fixture-provision.cjs
```

Judge the JSON `status`, not only exit code. `prepare` calls the existing `CommercialUsageService.applyAllowance()`; it never builds allowance JSON with SQL. `activate` is permitted only from `ALLOWANCE_COMMITTED`, under the existing organization advisory lock and organization/membership row locks. It verifies the exact append-only allowance event, sender limit, fixture scope, plan assignment and then sets only that membership to `can_send=true`. The two transactions are not globally atomic.

`*_COMMIT_OUTCOME_UNKNOWN` prohibits retry, activation, stop, rollback, or fixture deletion until action `reconcile` returns an exact state. A partial period/event/assignment/membership/audit state is `RECONCILIATION_STOP`. Preserve both manifests and escalate. Never force the existing Identity rollback once plan, allowance, transfer, or usage dependencies exist.

## Stop and recovery

Normal stop changes only the proven fixture membership back to `can_send=false` under the same locks and appends `commercial_fixture_sender_state` audit evidence. Plan assignment, allowance, usage events and transfer audit history remain. A lost COMMIT response becomes `STOP_COMMIT_OUTCOME_UNKNOWN`; read-only reconciliation must prove either the complete active state or complete stopped state.

Before declaring stopped, verify: no active reservation, pending/sending quota notice, in-flight scan/notification, or unexpected usage; the exact object generation for every test transfer; and `can_send=false`. Delete only the test object and only with its recorded generation through the existing generation-conditional deletion path. A 412 is STOP, not permission to delete another generation. Retention expiry alone is not deletion evidence.

## Read-only environment difference (2026-12-06)

- Bucket `atlib-secure-send-stg-747923289662`: no CORS configuration; uniform bucket-level access enabled; public access prevention enforced; no anonymous IAM binding observed. Lifecycle deletes at age 7 days and Soft Delete retention is 0 seconds, so a generation-conditional application delete is not recoverable through Soft Delete. Browser signed PUT is therefore **NO-GO** until a separate approved CORS change. The minimal candidate is only the normal Upload origin, method `PUT`, and response/request headers required by the existing grant: `Content-Type`, `x-goog-content-length-range`, `x-goog-if-generation-match`. Confirm preflight and actual PUT before accepting it. Google documents that browser preflight headers must match bucket CORS and provides signed/direct PUT examples: https://cloud.google.com/storage/docs/cross-origin and https://cloud.google.com/storage/docs/cors-configurations.
- Upload, Download, Scan services: Ready; no `allUsers`/`allAuthenticatedUsers`; existing service accounts and immutable images retained. Upload references `DOWNLOAD_BASE_URL` and `SCAN_SERVICE_URL`.
- SMTP: existing `smtp.gmail.com:587`; `SMTP_USER`, `SMTP_FROM`, `SMTP_PASSWORD` are Secret references. Secret values were not read.
- Download remains IAM-private at `https://secure-send-download-stg-747923289662.asia-northeast1.run.app`. The notification URL points there. The recipient browser path is therefore **UNKNOWN/NO-GO** until it can be exercised without anonymous IAM and without bypassing its intended access model. Do not add `allUsers` merely for E2E.
- Scan retains the existing deployed ClamAV service and prior clean/EICAR component evidence. E2E must prove the same recorded GCS generation is scanned; component evidence is not an end-to-end PASS.
- Upload SA has bucket `roles/storage.objectCreator` and `roles/storage.objectViewer`, self-policy `roles/iam.serviceAccountTokenCreator`, and project `roles/cloudsql.client`; these are sufficient candidates for the existing create/read/sign flow and must remain unchanged. Real signed PUT remains the acceptance proof.

## Real E2E execution gate

### Preconditions

1. Separate approval for the exact protected policy snapshot, real DB allowance/sender operations, one normal benign file, one recipient mailbox/phone, and the bounded test window.
2. Separate approval and verified minimal bucket CORS. No wildcard origin/header.
3. A documented recipient access route compatible with the IAM-private Download service.
4. Read-only confirmation of bucket PAP/Soft Delete/Lifecycle, Upload SA signing permissions, normal/phase1 revisions and traffic, all referenced Secrets (existence only), and no conflicting reservation/outbox work.
5. PowerShell `try/finally` must always run `stop`, read-only reconciliation, traffic rollback, and non-secret evidence collection. Mixed 1% traffic is forbidden.

### Normal path

1. `prepare`, reconcile if required, then `activate`; require `ACTIVE` and `/api/session` with `canSend=true` only for the fixture.
2. Route the already approved commercial UI revision to the normal Origin for the bounded window; preserve a tested rollback command.
3. Verify encrypted message-template persistence and filename insertion OFF, then ON, without exposing content in evidence.
4. Create one normal transfer; verify the returned signed PUT binds exact bytes, `Content-Type`, `x-goog-content-length-range`, and create-only `x-goog-if-generation-match: 0`.
5. PUT the synthesized non-sensitive file; complete usage; record only IDs/status/counts and SHA-256 (not signed URL).
6. Require scan of the same generation and clean state before notification. Verify To/CC boundaries independently.
7. Receive the existing notification, complete recipient OTP through the approved route, download the pinned generation, and compare SHA-256 exactly.
8. Verify history, quota consumed/reserved, append-only allowance/usage events, and audit events agree.
9. Logout, run `stop`, confirm send API denial, reconcile outstanding reservations/notices/generation, remove only approved test data using existing lifecycle paths, and always return traffic to the prior revision.

### Negative paths (separate from normal acceptance)

- quota absent/exhausted and sender stopped: new-send denial;
- wrong organization, To/CC boundary, expired OTP, wrong OTP: authorization denial without disclosure;
- size mismatch, overwrite (generation-match 0), changed generation deletion: reject/412 and preserve evidence;
- EICAR: only after the benign path and explicit separate approval, prove infected state, notification suppression and exact-generation cleanup. Do not upload real malware.

Any COMMIT ambiguity, partial DB state, scan-generation mismatch, unexpected recipient exposure, new anonymous access, inability to stop sender, or traffic rollback failure is STOP. General publication remains NO-GO.
