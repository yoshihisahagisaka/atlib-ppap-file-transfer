# Secure Send 商用UI Phase 1｜Canonical Fit/Gap / 検証ゲート（2026-11-30）

## 正本・対象範囲

- Canonical: Issue #12「Secure Send商用UI/UX・文言整備」（2026-11-12のFit/Gap＋承認済み汎用メッセージ仕様）、Issue #14商用公開Go/No-Go、Issue #16 Staging・IAM・SSO構築証跡、Draft PR #6（商用SSO/tenant）、#8（履歴）、#20（ClamAV Stagingイメージ）。
- Base: PR #20 `fix/secure-send-clamav147-staging-20261129` @ `ad9711edd517637518f5e82697430e68c2416a3d`.
- 今回は**商用モード専用の送信UIの最小変更**。内部IAP版 `public/upload/index.html`, `public/upload/upload.js`, `public/upload/audit.html` と既存ダウンロード画面、送受信API本体/Google SSO protocol/DB/DNSを変更しない。
- 変更対象：`public/commercial-upload/index.html` と`commercial.js`、`src/upload-server.ts`（商用UI配信とlegacy UI遮断）、`src/commercialUpload.ts`（認証済セッションの利用者・企業別暗号化保存キー）、Staging専用DockerfileのCOPY、UI回帰テスト。
- **商用本番一般公開・社内版Production変更・Staging更新は未実施。** Draft PR / レビュー用候補として扱う。

## 合意仕様との照合

| 合意済み要求 | 現在の実装（Draft） | 残Gate |
| --- | --- | --- |
| Google SSO開始導線 | `/auth/google/login`へリンク。GET `/api/session`が401ならログイン画面、403なら未登録/所属不一致の案内。未認証時のフォーム・履歴は不可視 | 実IAP+Google OAuth callback+登録identity/membershipでブラウザE2E |
| 社内画面とは分離 | 商用 `/`は新規HTML、`/commercial-assets`配信。内部版は既存静的配信。`/index.html`, `/upload.js`, `/audit.html`, `/audit.js` は商用時404 | HTTP実結合・内部版の回帰 |
| 汎用の編集可能本文 | 社名固定、`{{送信者氏名}}`/ `{{ファイル名}}`置換廃止。本文を独立編集、最大1800字 | お客様確認・プレビュー |
| 送信時のファイル名 | Checkbox初期ON、送信直前に**末尾へ別ブロック**として添付ファイル名を生成。OFFでは挿入なし。本文のベース文字列は変更しない | 複数添付/ファイル差替え/特殊文字 |
| 本文とON/OFFの保持 | `/api/session`が認証済みorganization+userの署名秘密鍵から導出した32bytes HMACを返却。ブラウザ`crypto.subtle`のAES-GCMで**本文とON/OFFのみ**を暗号化し、accountごとに別localStorage鍵を使用。再ログイン時に同じaccountだけ復号。初期化ボタンあり | 実ブラウザで同一account復帰、別テナント・別userで復号不能、共有端末、Secretローテーション時の初期化動作 |
| 送信者・企業権限 | `/api/session` `canSend`がtrueのときだけフォーム表示。認可の正はサーバーの毎リクエストmembership照合 | 実DBの登録済みidentityのみで検証。勝手なtenant自動作成禁止 |
| 送信履歴のXSS回避 | 履歴のセルはすべて`textContent`。ユーザー文字列を`innerHTML`に渡さない。旧global audit HTMLは商用から提供しない | ユーザー制御文字・特殊文字の実ブラウザ負荷試験 |
| 送信期限/状態の意味 | 商用画面は7日固定、URL発行回数とダウンロード実完了を区別。送信完了後の通知を断定しない | 実バックエンド plan.snapshot/retention 7日、GCS lifecycleと同一時間の受入 |
| 企業admin監査/容量 | 対応APIは権限付きで存在。商用UIでは未承認・未完成の管理操作を表示しない | 将来の商用admin UI別Phase、受入前の承認が必要 |
| 受信者OTP/ダウンロード | 既存受信者UI/APIは今回変更しない | Issue #12 P0の受信者XSSとPC/mobile実機試験。残存HIGH/一般公開Gate継続 |

## 機密性・保存境界

- テナントやユーザーの平文ID、メールアドレス、宛先、選択ファイル名、OTP、送信済みメタデータはブラウザの永続保存へ含めない。
- 本文に利用者が自由入力した内容はAES-GCM暗号化状態で保存されるため、機微情報を入力しない注意表示を置く。ただしXSSでセッション中の本文が読まれるリスクは残るため、商用画面のXSS対策とCSPの実ブラウザ確認は公開前必須。
- 保存できない環境では平文へフォールバックしない。画面に保存不可を明示し、セッション中の送信を許容する。
- CookieとSSO/IDトークンをローカルストレージに保存しない。HMAC派生秘密は`/api/session`認証後のみ返す。HMAC鍵はセッションSigning Secret変更でローテーションされ、その際既存ブラウザ草稿は復元不能になる（原則fail-closed）。

## 受入の順序（未実行をPASSとしない）

1. Git diff/CVEsの修正済み正本と対象差分を確認。`node --test test/commercialUi.test.cjs`、`npm run build`、商用認可/HTTP/履歴テスト。
2. 新規Staging Uploadイメージをbuild、Artifact Registry digest固定、脆弱性scanを実施。現在稼働`secure-send-upload-stg-00001-htf`へのトラフィック変更は**独立Gate**。
3. Stagingの`SECURE_SEND_COMMERCIAL_MODE=enabled`のみで商用画面のIAP→Google login→新画面遷移/SSO-required処理、企業別権限・草稿暗号化・ファイル名ON/OFF・履歴XSSを確認する。登録済みテスト企業/identityは無断投入しない。
4. GCS bucketの正規Origin CORS、実署名付きPUT、認証済みScan serviceへOIDC呼出し、SMTP通知と受信者OTP/clean/infected、期限7日を実装済みコードでE2E検証。現在CORSは空、未検証。
5. 受信者画面/監査・管理画面のUIは別Phase。内製管理を一般向けに露出しない。一般公開はIssue #14独立Go判定。

## STOP条件

- エンドユーザーの同一テナント内認証、外部Google IdP、IAP以外のCookieの認可が確認できない。
- Secretが不足する、意図しない新規リソース、DB・既存本番・社内PPAPへの変更が必要となる。
- 商用画面と社内画面の分離・未認証時の拒否・ユーザーごとの草稿秘匿・XSS境界を証明できない。
