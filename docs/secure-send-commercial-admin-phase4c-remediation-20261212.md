# Secure Send Phase 4-C 残差是正（2026-12-12）

## 境界

- 起点: `42f56d950c4fbb181b09ea39d767b1d892354935`
- 統括レビュー: PR #22 comment 7641135234
- 014は正式候補であり、`migrations/` には追加しない。実DB適用、Cloud Build、Deploy、Merge、一般公開は未実施。
- Issue #13の現行価格ロジックを維持し、収益還元条件は `not_implemented` のままとする。

## 是正差分

- 014候補: 正しい `staff_principal_permissions` を拡張し、署名済みIAP actorを再認可する限定dashboard集計関数と原価snapshot登録関数を追加。
- 原価: 9分類、source、状態、coverage、符号付きJPY、canonical hash、version、operation replay、advisory lock、追記専用制約をDBでも検証。
- dashboard: `actual / estimate / partial / unknown / not_applicable` とcoverageを分離し、不正値を0に変換しない。集計はPIIを返さないSECURITY DEFINER関数へ限定。
- 運営UI: 厳格CSV、preview/確認後登録、dashboard、企業・契約月次・請求操作を既存APIへ統合。静的資産にもIAPと有効staff権限を必須化。
- 顧客UI: adminだけに企業内履歴・CSV・送信者権限操作を表示。write poolは明示opt-in、固定DB/role照合時だけ起動。
- 起動構成: read/write poolのDB/roleを`/readyz`で確認。Node 24 bookworm-slimを既存digestへ固定し、Artifact Registry名を既存`secure-send-stg`へ整合。

## 差分検証

- TypeScript build: PASS
- 商用型チェック: PASS
- 単体差分: 3 PASS / 0 FAIL / 0 SKIP
- 隔離PostgreSQL 17: 4 PASS / 0 FAIL / 0 SKIP
  - 既存12 ledger・3 roleを再利用し014候補をtransaction適用
  - ledger 13、snapshot 1件、合計36円、監査1件
  - HTTP → route → service → PostgreSQL、replay/reconciliation、UPDATE/DELETE/TRUNCATE拒否、read role DML拒否を実測
  - disposable container/networkはtrapで撤去
- Docker: 固定digestからlocal build PASS、`USER node`、`node dist/commercial-admin-server.js`、linux/amd64を確認。pushなし。
- Container vulnerability scan: SKIP。既存VMにTrivy/Grype/Docker Scoutがなく、新規scanner導入は承認範囲外。Cloud Build/Artifact Analysisは別Gate。

## 未適用・STOP条件

- 014の正式Migration適用、role/DB作成、Cloud Build、Deploy、IAM/IAP変更、公開は別承認までNO-GO。
- Billing Export等の実クラウド原価source連携は未構築。原価は承認済みsource referenceを持つ手動snapshotのみ。
- 正式候補は `docs/secure-send-commercial-admin-migration-manifest.phase4c.json` のbytes/SHA-256/Git blob一致を必須とする。
