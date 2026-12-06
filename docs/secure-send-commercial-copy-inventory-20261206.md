# Secure Send commercial UI and email copy inventory (2026-12-06)

This is an inventory for user review. It does not approve wording, change the
internal Secure Send surface, or remediate the listed security gaps.

## Screens and browser messages

| Surface / condition | Source | Current wording or behavior | Review point |
| --- | --- | --- | --- |
| Commercial login | `public/commercial-upload/index.html`, `commercial.js` | “Secure Sendにログイン”, Google login button, login/status guidance. 401 prompts Google login; 403 explains that company/membership cannot be confirmed. | Confirm product name, support/contact wording, privacy/terms links, and distinction among unauthenticated, unregistered, suspended, and forbidden. |
| Commercial send workspace | same | “ファイル送信”; sender name, To, CC, editable message, filename insertion, reset, preview, files up to “200MB”, retention “7日”, send button. No-send users receive a permission notice and the form is hidden. | “200MB” currently differs from the global HTTP calculation of 200 MiB. Approve terminology, recipient limits, retention explanation, and legal warning. |
| Commercial history | same | “自分の送信履歴”; filename/status, URL issue count, revoke. The UI notes that issued URLs are not completed-download counts. | Approve status labels, time zone, revoke consequences, accessibility, empty/error states, and CSV terminology. |
| Commercial errors | `commercial.js`, commercial API routes/services | Some conditions are mapped to Japanese guidance; others can surface generic text/API error codes. | Define an approved non-disclosing error catalogue and support correlation ID. Do not expose tenant or identity detail. |
| Recipient download | `public/download/download.html`, `download.js` | “atLIB SecureSend”, “ファイルダウンロード”; masked recipient, expiry, remaining downloads, email entry, code request, “10分以内”, authenticate, download all; scanning/infected/expired/revoked/pending states. | Product naming, privacy/support, OTP expiration wording, download-count semantics, and accessible error states need approval. |
| OTP flow | same plus download routes | Email entry, request code, OTP verification, then download controls. | Clearly separate outer Staging access control from recipient OTP. Ordinary recipients must not be told that a Google account is a product requirement. |
| Internal upload/audit | `public/upload/index.html`, `upload.js`, `public/audit.html`, `audit.js` | Fixed atLIB sender template, 3/7/14-day choices, audit link and “全ユーザー分” views. Commercial routes return 404 for legacy pages. | Internal-only canonical asset; do not copy or edit it as part of commercial wording work. |
| History CSV | `src/services/historyExport.ts` and history routes | Tenant-scoped export headings and status fields. | Confirm customer/admin audiences, Japanese labels, time zone, retention, and whether identifiers are appropriate for download. |
| Usage notices | `src/services/commercialUsageNotifications.ts` | Service-name-prefixed warning/full/anomaly subjects; period and byte values for administrators. | Approve recipients, GB/byte display, warning/stop recovery wording, anomaly escalation, and Reply-To. |

### Browser security finding

`public/download/download.js` builds several filename/info fragments with
`innerHTML` (including the file list and download-all list). Those values are derived
from API data and therefore constitute an unresolved DOM-XSS risk until proven safely
escaped or replaced with `textContent`/node construction. This is a code/security
Gate, not a wording choice. By contrast, the commercial Upload UI builds user data
with `textContent`/created nodes. Formal remediation requires a separate approved
minimal change and XSS regression tests; the present inventory does not alter code.

## Mail inventory

| Mail | Source | Current subject/body characteristics | Review point |
| --- | --- | --- | --- |
| File-arrival notice | `src/services/mailer.ts` | Subject contains fixed “atLIB株式会社 … より ファイルが届いています”. Body repeats fixed company text, sender name/email, expiry, note/file list, download URL, To-recipient OTP guidance, discard guidance, and a no-reply statement. | Remove/replace fixed company wording only after approval; define commercial product/operator identity, safe sender representation, CC behavior, phishing guidance, support and legal footer. |
| Recipient OTP | same | `【atLIB】ダウンロード確認コード: ...`; filename, code, “10分”. | Approve brand, avoid sensitive filename where not required, expiration/accessibility/security guidance, and localization. |
| Virus detection | same | `【atLIB】ウイルススキャンでファイルが検出されました(...)`; deleted/blocked/retry/contact-IT guidance. | Approve recipient/audience, filename disclosure, incident wording, support route, and whether retry is safe. |
| Staff scan alert | same and scan runner | Prefix `【PPAP回避システム】`; sender/To/file/transfer details may be included. | Legacy PPAP name and fixed audience are not suitable commercial copy. Define minimum necessary personal data and incident routing before reuse. |
| Capacity warning/full/anomaly | `commercialUsageNotifications.ts` through `Mailer` | Service-name subject with state, period and byte values; intended administrator notification. | Approve brand, recipient role, decimal/binary units, remediation, billing distinction, and escalation timing. |
| Generic sender identity | `mailer.ts` / runtime SMTP config | SMTP From is configured, but display text is fixed to “atLIB株式会社”. No explicit `replyTo` is set in the current `sendMail` calls. | Reply-To is a GAP/UNKNOWN: decide whether replies go to the authenticated sender, support, or nowhere, including spoofing/DMARC/privacy consequences. Do not infer it from SMTP From. |

## Cross-cutting review checklist

- One approved commercial product/brand name; remove old “PPAP回避システム” only
  from commercial messages, not the internal version by accident.
- Separate user-correctable, authorization, security, quota, scan, and system errors
  without revealing organization, identity, object, or email existence.
- Define support contact, Reply-To, privacy/terms, retention/deletion, time zone, byte
  units, localization, and accessibility consistently.
- Test all approved strings with filenames, sender names, notes, and addresses that
  contain HTML metacharacters, bidi/control characters, and long Unicode text.
- No wording is final until the product review following Issue #12. The recipient
  DOM-XSS finding and public Download access remain NO-GO items independent of copy.
