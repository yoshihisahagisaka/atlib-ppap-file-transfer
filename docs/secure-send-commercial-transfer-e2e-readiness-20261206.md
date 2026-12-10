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
SECURE_SEND_USAGE_OPERATION_ID=<new usage operation UUID>
SECURE_SEND_USAGE_APPROVAL_REFERENCE=<separate usage approval reference>
SECURE_SEND_USAGE_SNAPSHOT_PATH=<private approved snapshot>
SECURE_SEND_USAGE_SNAPSHOT_SHA256=<canonical JSON SHA-256>
SECURE_SEND_USAGE_MANIFEST_PATH=<new private result manifest>
```

The Identity operation/approval and usage operation/approval must be different. The
Identity manifest, policy snapshot, and usage manifest must be different files and
must not alias the same filesystem object. Start with the explicit `initialize`
action; it records the approved intent and fixed audit identifiers before any DB
write. Each later action records its own durable intent state before its write.

Run only one explicit action at a time:

```powershell
$env:SECURE_SEND_USAGE_ACTION = 'initialize'
node scripts/validation/commercial-usage-fixture-provision.cjs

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

## Pre-send bounded candidate (2026-12-07 review)

The exact Staging-only snapshot proposed for the next approval is:

- period: `2026-12-01 00:00:00 JST` through, but not including,
  `2027-01-01 00:00:00 JST` (`1796050800000` to `1798729200000`);
- candidate execution window: `2026-12-08 10:00–10:30 JST`. This is a proposal,
  not a scheduled or authorized operation; a later approval must confirm it is still
  future and record the actual start/end;
- one contracted and active sender, 5,000,000,000 bytes, retention 7 days,
  warning 80%, maximum file 200,000,000 bytes, reservation TTL 900,000 ms,
  download window 3,600,000 ms, download alert 5,000,000,000 bytes, no billing;
- `effectiveAt` is the separately recorded actual approval/application timestamp
  inside that period. Never backdate it merely to match the period start;
- policy JSON, SHA-256, usage operation UUID, approval reference, Identity manifest,
  and result manifest are private protected files. The usage and Identity approvals
  remain distinct;
- recipient address is one pre-approved Staging mailbox and the authenticated sender
  address is the notification Reply-To. Record only an approval alias/count in public
  evidence; never the real address;
- the bounded recipient route is the previously designed IAM-private Staging path.
  Its IAP access must be read-only confirmed before the window; IAP is an outer test
  gate and does not replace recipient OTP.

After a real reserve/complete, the allowance event is still verified by exact ID,
actor, payload, time and uniqueness. Normal usage events no longer prevent `stop` or
read-only reconciliation. Activation remains stricter: unused counters and no event
other than the allowance event are required. Stop preserves the period, reservation,
usage events, assignment and audit evidence.

### Candidate images after this code change

Only services whose runtime files changed are candidates:

1. **Download**: shared `public/download/download.js` DOM-XSS remediation and
   commercial mail-brand selection used by OTP.
2. **Scan**: commercial notification branding and authenticated-sender Reply-To for
   the group download notice.
3. **Upload**: the operational usage CLI/store hook is source/build output used for
   the approved Cloud Shell operation, but the running Upload service path is not
   changed by the hook. Do not rebuild/deploy Upload unless the fixed Docker build
   input analysis proves that this source change is included and needed at runtime.

For each actually affected service, reuse its existing Staging Dockerfile and fixed
Cloud Build process, record the immutable digest, wait for Artifact Analysis, require
CRITICAL 0 and no new HIGH by CVE comparison, and deploy only under a later approval.
Do not rebuild unaffected services. No image build or deployment is authorized by
this document.

## Approval proposal and execution controls (review correction 7458895621)

The following is a **Staging E2E proposal**, not a commercial product decision:

| Item | Proposed E2E value | Existing evidence / difference requiring approval |
| --- | ---: | --- |
| Contracted/active senders | 1 / 1 | Matches the registered fixture and sender-limit implementation. |
| Shared quota | 5,000,000,000 bytes | Issue #13 direction is 5 GB per contracted sender; decimal bytes are explicit. |
| Retention | 7 days | Matches Issue #12 and the deployed bucket lifecycle. |
| Warning/stop | 80% / 100% | Existing usage domain supports warning and hard reservation refusal. |
| Maximum file | 200,000,000 bytes | Test proposal only. The HTTP upload ceiling is independently configured as 200 MiB (`200 * 1024 * 1024`), so both limits must be tested and the lower one wins. |
| Reservation TTL | 900,000 ms | Test proposal only. Existing tests also use 60,000 ms; no commercial decision exists. |
| Download aggregation window | 3,600,000 ms | Existing PostgreSQL tests use one hour; approval remains required. |
| Download alert | 5,000,000,000 bytes | Test proposal only; not a formal anomaly threshold. |
| Period boundary | Exact approved timestamps | No default. Calendar basis/time zone and partial-month treatment remain undecided. |
| Billing | none | The fixture must never create a real invoice or charge. |

The complete canonical policy JSON is the approval object. Its SHA-256 must match
`SECURE_SEND_USAGE_SNAPSHOT_SHA256`; approving only selected fields is insufficient.

### GCS CORS change and recovery proposal

Before change, save the bucket metageneration and complete CORS value to a protected
local evidence file. The candidate must contain exactly the normal Upload origin,
`PUT`, and the three request headers already bound by the signed upload contract:
`Content-Type`, `x-goog-content-length-range`, and
`x-goog-if-generation-match`. No wildcard is permitted. Apply only after a separate
approval, then re-read the configuration and exercise both preflight and an actual
create-only signed PUT. PAP, UBLA, IAM, Lifecycle, and Soft Delete must be identical.

Rollback restores the exact saved CORS value (or clears CORS only when the saved
value was empty), with a metageneration precondition where supported. Re-read the
bucket and verify the normal Upload origin no longer receives the temporary CORS
grant. Failure to prove the prior value is a STOP; do not reconstruct it from memory.

### Private Download browser path

The Cloud Run service remains IAM-private. For the bounded Staging test, reusing the
existing IAP pattern is a candidate outer environment gate only if the selected test
recipient already has approved IAP access. IAP identity and recipient OTP are two
different controls: passing IAP must not satisfy, replace, or weaken the recipient
email/OTP checks. This candidate is not the public product design because ordinary
recipients must not be required to have a Google account. A production edge/service
invocation design therefore remains a separate architecture gate. Anonymous Cloud
Run IAM is not an E2E workaround.

### Bounded execution order

Use the previously successful PowerShell `try/finally` pattern. The `try` section:

1. Reconfirms the approved snapshot hash, fixture, allow-listed sender/recipient
   mailbox, bucket CORS, private Download route, SMTP reference existence, immutable
   images, and traffic rollback command.
2. Runs `initialize`, `prepare`, and read-only reconciliation; only the exact
   `ALLOWANCE_COMMITTED` result may proceed to `activate`.
3. Requires `ACTIVE` and `canSend=true`, then moves 100% (never a mixed percentage)
   to the already accepted commercial UI revision for the bounded window.
4. Sends one generated non-sensitive file, verifies message persistence and filename
   insertion, signed PUT constraints, usage finalization, exact-generation scan,
   allow-listed SMTP delivery, OTP, download, and SHA-256 equality.
5. Verifies tenant/To/CC boundaries, history, quota, audit, and notification records.

The `finally` section always attempts `stop`, read-only reconciliation, exact-object
cleanup by recorded generation, traffic rollback, CORS restoration, and non-secret
evidence capture. Any unknown COMMIT state is reconciled before another mutation;
neither registration nor deletion is retried. The sender must finish at
`can_send=false`, prior traffic at 100%, and all temporary access removed. This plan
does not authorize any of those operations.

## Notification recovery gate after the 2026-12-08 E2E STOP

The first real transfer proved signed PUT, exact generation, 178-byte usage
commitment, zero reserved bytes and ClamAV clean. Recipient mail was not attempted:
both the old and candidate Scan revisions lacked `DOWNLOAD_BASE_URL`. The former
implementation also set `notified_at` before checking that setting. That row is not
mail-acceptance evidence and must never be reset or resent.

For commercial Scan, startup now requires `DOWNLOAD_BASE_URL` to be one exact HTTPS
origin. Credentials, paths, query strings, fragments and Cloud Run tag hosts are
rejected before the HTTP listener starts. The next Staging Scan revision must set:

`https://secure-send-download-stg-747923289662.asia-northeast1.run.app`

The deployment preflight must compare that value with the existing Download normal
service URL and Upload configuration. Environment mutation, image build and deploy
remain separate approvals.

Commercial notification uses existing `transfer_groups` and `audit_logs` only:

1. Lock the group row in a short transaction and verify the token hash, unrevoked and
   unexpired group, no pending/scanning transfer, at least one clean transfer, and at
   least one To recipient.
2. Refuse automatic retry if `notified_at` or any notification intent/terminal audit
   already exists. Otherwise persist one UUID `notification_started` intent and
   commit before SMTP.
3. Require SMTP acceptance of every planned To and CC address. Rejection/partial
   acceptance records `notification_failed`; an ambiguous response records
   `notification_outcome_unknown`. Neither state is retried automatically.
4. Only after full SMTP acceptance, lock the group again and atomically set
   `notified_at` with `notification_accepted`. A lost COMMIT response requires
   read-only reconciliation of both fields. SMTP acceptance is not inbox delivery,
   and SMTP plus PostgreSQL is not claimed to be exactly-once.

Commercial `/complete` retry returns `409 notification_not_confirmed` when clean
files exist but acceptance is not confirmed. The all-infected and legacy internal
flows retain their prior behavior.

### Reusing the stopped E2E fixture

Do not apply the allowance again or edit the prior STOPPED manifest. A separately
approved retry operation uses the existing allowance, assignment, 178-byte usage and
audits. Under the existing organization advisory lock and organization/user/
membership row locks it verifies the old activation and stop audits, current period,
sender limit and `can_send=false`, then records separate reactivation/restop audit
IDs. COMMIT response loss is reconciled read-only; usage and prior evidence remain
unchanged.

Use the existing provisioning CLI with a separate, protected retry manifest. The
old STOPPED usage manifest is input-only and must remain byte-for-byte unchanged:

```powershell
$env:SECURE_SEND_REACTIVATION_OPERATION_ID = '<new retry operation UUID>'
$env:SECURE_SEND_REACTIVATION_APPROVAL_REFERENCE = '<separate retry approval>'
$env:SECURE_SEND_REACTIVATION_MANIFEST_PATH = '<new private retry manifest>'
$env:SECURE_SEND_REACTIVATION_EXPIRES_AT = '<bounded ISO-8601 deadline>'

$env:SECURE_SEND_USAGE_ACTION = 'initialize-after-stop'
node scripts/validation/commercial-usage-fixture-provision.cjs
$env:SECURE_SEND_USAGE_ACTION = 'reconcile-after-stop'
node scripts/validation/commercial-usage-fixture-provision.cjs
$env:SECURE_SEND_USAGE_ACTION = 'reactivate-after-stop'
node scripts/validation/commercial-usage-fixture-provision.cjs

# Always restore the stopped sender state inside the bounded window.
$env:SECURE_SEND_USAGE_ACTION = 'restop-after-stop'
node scripts/validation/commercial-usage-fixture-provision.cjs
$env:SECURE_SEND_USAGE_ACTION = 'reconcile-after-stop'
node scripts/validation/commercial-usage-fixture-provision.cjs
```

Judge the JSON `status`, not only the process exit code. A COMMIT outcome-unknown
status permits only `reconcile-after-stop`; it never permits repeating the write.
Reconciliation distinguishes no write, reactivated, and restopped evidence and
fails closed on partial or foreign audit evidence.

Read-only Staging inspection found one prior E2E group, with `revoked=0` and
`expired=0`. Before a retry, revoke that group through the existing authorized
product path while the bounded sender window is active. If that cannot be completed,
STOP; do not update `revoked_at` or `notified_at` directly. The GCS object remains
subject to the existing seven-day lifecycle.

### Next build and bounded deployment

- Build and scan **Scan** because startup validation and notification processing
  changed.
- Build and scan **Upload** because commercial `/complete` retry semantics changed.
- Reuse the existing Download candidate; do not rebuild it.
- Require immutable digests, Artifact Analysis success, CRITICAL 0 and no new HIGH.
- Deploy new Scan/Upload candidates at 0%, adding only the approved Scan
  `DOWNLOAD_BASE_URL=https://secure-send-download-stg-747923289662.asia-northeast1.run.app`
  after confirming it equals the live Download service URL and the existing Upload
  setting; then repeat the prior bounded traffic/IAP/CORS procedure under
  a separate E2E approval.

No real mail, Cloud SQL mutation, build, deployment or traffic change is authorized
by this recovery section.
