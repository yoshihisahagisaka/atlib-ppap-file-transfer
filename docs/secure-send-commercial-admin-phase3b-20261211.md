# Secure Send 商用管理 Phase 3-B 隔離候補

正本はPR #22 comment 7607906840とユーザー承認comment 7607935409。Phase 3-A固定HEADからの差分であり、Migration、実DB、Cloud Run、IAM、IAP、契約、請求、一般公開には適用しない。

## 認証・認可境界

- 顧客管理は既存commercial sessionを使い、middleware判定に加えて一覧SQL内でactorのactive organization/user/admin membershipを毎要求再確認する。organization query selectorは受け取らない。
- 利用者識別は自社管理者へ登録済みemailだけを返す。複数identityはemail配列で明示し、issuer、subject、token、他社属性は返さない。
- staff候補はUploadと独立したcomposition。固定IAP audienceでES256署名、issuer、audience、iat/exp、Google identity sourceを検証後、登録issuer+subject、active、`organizations:read` / `billing:preview`を毎要求DB照合する。
- 顧客cookie、顧客admin、email domain、未署名互換headerはstaff grantにならない。試算POSTは固定HTTPS Originとsame-origin Fetch Metadataを要求する。
- staff UI/APIは候補のみで、`upload-server.ts`へmountせず、実staff principal/permissionも登録しない。

## 契約・価格・snapshot

- 価格と契約は期間rangeの上書きではなく、系列lock下の単調な`effective_from`イベントとしてappend-onlyにする。対象日の最新イベントを選択し、`ended`なら契約なし。遡及挿入と過去月再計算を禁止する。
- 月途中開始は開始日から利用可能、初月満額・日割なし。人数変更は原則翌月1日、解約は月末終了。緊急停止は課金イベントと分離する。
- 国連協は承認済みeligibility eventを契約revisionとsnapshotへ固定する。request booleanを承認根拠にしない。51名以上は見積承認なしに適用しない。
- snapshotは元契約、価格、technical plan、source order+revision、seat、金額、容量を列とcanonical JSONの双方で保持し、JSONB canonical textのSHA-256をDBで再計算する。
- 正式価格発効日、個別契約approval reference、eligibility根拠はseedしない。

## 請求候補

- statementは必ずpreviewで作成し、明細追加は親rowをlockしてpreview中だけ許可する。
- 確定時に同じ親lock下で空明細、明細合計不一致、approval reference欠落を拒否する。確定後の明細INSERT/UPDATE/DELETEとstatement再更新を拒否する。
- 訂正は旧versionを参照する新version。差額自動請求、税、端数、請求書発行は初期自動化しない。
- 正式な確定write pathは次の書込みレーンであり、Phase 3-BではDDL不変性だけを検証する。

## 将来の書込みレーン（未実装）

契約登録、招待、送信権限変更は、organization advisory lock→organization row lock、actor/target再認可、sender上限、最後のadmin保護、append-only監査、同一transaction、COMMIT不明時read-only reconciliationを必須とする。fixture CLIは転用しない。

## STOP / 残Gate

- staffサービスの正式audience/origin、staff登録、DB role作成、Migration番号・ledgerは別承認。
- 税率、端数、請求書、追加容量、初期費用、セット割、Guard割、正式価格発効日は既存経理・統括決定待ち。
- 実契約・実請求・正式Migration・Deploy・Merge・一般公開はNO-GO。
