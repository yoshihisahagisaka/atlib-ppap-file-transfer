# Secure Send 外部公開｜検証VM Phase-0 実行手順（2026-11-28）

## 目的と判断

商用公開先は `https://send.atlib.jp/`、サービスLP・一般価格・申込みは `https://service.atlib.jp/secure-send/`。このRunbookは **検証VMの状態調査だけ**を対象とする。DNS、Cloud Run、Cloud SQL、GCS、SMTP、既存社内Secure Send、Git mainの変更を含まない。

正本：Send Issue #14（外部公開Gate）、Issue #13（価格）、Issue #12（商用UI）、Draft PR #5/#6/#8（テナント・送信・容量・管理）、Draft PR #11（DB検証manifest・復元）。PR #11の専用WindowsローカルPostgreSQL検証と、Linux検証VMのPostgreSQL実体を同一とみなさない。VMの環境はこれから読み取りで確認する。

## 対象環境

- 検証VM：`atlib-test-runner`、GCP project `msp-zabbix`、zone `asia-northeast1-a`。この情報は過去の運用コンテキストによるもので、今回実際のVM上での確認は未実施。
- 既存Git working copy候補：`$HOME/atlib-test/atlib-ppap-file-transfer`。存在・HEAD・変更状態の現物確認が必要。
- 新規成果物（証跡のみ）：`$HOME/atlib-tests/secure-send/inventory-<UTC時刻>-<固有名>/`。秘密情報・顧客情報・実認証値を格納しない。
- 実行スクリプト：`scripts/validation/secure-send-vm-phase0-readonly.sh`。
- 作業branchはPR #11の HEAD `420fb3dab063ae6f777299e3f0686914dce026c8`を祖先とする必要がある。Git fetch・worktree操作は **Phase-0スクリプトの機能ではない**。

## 初回のVM実行手順

Cloud Shellから、ユーザーの認可されたGCPアカウントで対象VMへ入る：

```bash
gcloud compute ssh atlib-test-runner \
  --project=msp-zabbix \
  --zone=asia-northeast1-a \
  --tunnel-through-iap
```

VM内で既存Gitディレクトリの実在と変更状態を**読み取りのみ**で確認：

```bash
set -Eeuo pipefail
REPO="$HOME/atlib-test/atlib-ppap-file-transfer"
test -d "$REPO/.git" || git -C "$REPO" rev-parse --show-toplevel
git -C "$REPO" status --short
git -C "$REPO" rev-parse HEAD
git -C "$REPO" remote
```

**表示されたremote URLに認証用トークン等が含まれる可能性がある場合、remoteの生出力は共有しない。** この実行手順はVMへのリモート接続権限を持つ利用者が実施する。

専用のclean worktreeを必要な場合だけ追加し、既存branchやworktreeには一切変更を加えない：

```bash
set -Eeuo pipefail
REPO="$HOME/atlib-test/atlib-ppap-file-transfer"
BASE="$HOME/atlib-tests/secure-send"
WORKTREE="$BASE/source-phase0-20261128"
mkdir -p "$BASE"
test ! -e "$WORKTREE" || { echo "STOP: worktree already exists"; exit 2; }

git -C "$REPO" fetch --no-tags origin \
  refs/heads/test/secure-send-commercial-vm-readonly-20261128
git -C "$REPO" worktree add --detach "$WORKTREE" FETCH_HEAD

SECURE_SEND_CHECKOUT="$WORKTREE" \
  bash "$WORKTREE/scripts/validation/secure-send-vm-phase0-readonly.sh"
```

**注意**：Git fetch・worktree addは既存Gitのメタデータと新規専用ディレクトリを変更するため、事前に現在の既存Git作業状態を確認する。originのverifyはスクリプト内にあり、誤ったrepoやPR #11の祖先ではSTOP。ファイルを移動・削除・reset・cleanしない。

既にこのbranchが安全な専用worktreeにある場合、再fetchせず `SECURE_SEND_CHECKOUT=<その絶対パス> bash ...` のみでもよい。

純粋なローカルテストを実行する場合だけ `SECURE_SEND_RUN_PURE_TESTS=1` を設定。あらかじめインストール済みの `node_modules` を使い、npm install/ciやDB/GCS/SMTPへは接続しない。依存が無い場合はSKIPであり、勝手にインストールしない。

## 検証VM 2026-11-28 初回実測・Node不在からの再開

ユーザー実測:
- Worktree: `$HOME/atlib-tests/secure-send/source-phase0-20261128`
- HEAD `7b8b703fd208bb69c9a0b9e97c4ef4ef77874636`、CLEAN
- `CANONICAL_BASE=PASS`、`SOURCE_FILES=PASS`
- `OFFLINE_MIGRATION_MANIFEST=STOP_NODE_UNAVAILABLE`。DB接続、manifest検証、Docker検証は未実行。
- ログ: `$HOME/atlib-tests/secure-send/inventory-20261128T044932Z-LO7lZf/summary.txt`
- Node.js不在は純粋なNode tests／商用API結合試験の今後の阻害要因だが、オフラインmanifest検証は Python 3標準ライブラリで代替できる。

この結果はソース・manifestの破損やDB不具合を意味しない。復旧のために既存VMを初期化せず、OS package installやDocker image pullを自動実行しない。スクリプトにはPython標準ライブラリの代替 verifier を加えた。

既存worktreeを再利用する場合、**専用worktreeが最初のclean SHAである場合に限って**以下を実行。既存repoや他レーンにtouchしない。

```bash
set -Eeuo pipefail
WORK="$HOME/atlib-tests/secure-send/source-phase0-20261128"
EXPECTED_OLD="7b8b703fd208bb69c9a0b9e97c4ef4ef77874636"
BRANCH="test/secure-send-commercial-vm-readonly-20261128"

test "$(git -C "$WORK" rev-parse HEAD)" = "$EXPECTED_OLD" || {
  echo "STOP: unexpected old worktree HEAD"; exit 2;
}
test -z "$(git -C "$WORK" status --porcelain)" || {
  echo "STOP: worktree is dirty"; exit 2;
}
git -C "$WORK" fetch --no-tags origin "refs/heads/$BRANCH"
NEW_HEAD="$(git -C "$WORK" rev-parse FETCH_HEAD)"
git -C "$WORK" merge-base --is-ancestor "$EXPECTED_OLD" "$NEW_HEAD" || {
  echo "STOP: not a fast-forward of reviewed Phase-0"; exit 2;
}
git -C "$WORK" switch --detach "$NEW_HEAD"
SECURE_SEND_CHECKOUT="$WORK" \
  bash "$WORK/scripts/validation/secure-send-vm-phase0-readonly.sh"
```

Python 3が無ければ `OFFLINE_MIGRATION_MANIFEST=STOP_NO_NODE_OR_PYTHON` で停止する。Pythonが利用可能なら `OFFLINE_MIGRATION_MANIFEST=PASS_PYTHON` になる。Nodeの再インストールはPhase-0対象外。GitHub上のRunbook更新だけではVM実測PASSを主張しない。

## 検証VM Shallow Clone不足によるGit原本未取得（2026-11-28 追加）

ユーザー実測：`git rev-parse --is-shallow-repository` = `true`。承認済 `sourceCommit` `67262a28ff7c446237bd16babd2012f43b32750a` のSQL原本8件がすべて `cat-file -e` でMISSING、通常環境と `env -i` の両方で参照FAIL。原因は**Git commit/tree/blob がVMのshallow checkoutに未収録**であり、SQLのhash不一致ではない。

GitHubで既存PR #10のhead branch `docs/secure-send-local-db-setup-20261018` がちょうど上記 SHA を指すと再確認。承認済SQL/manifestは書き換えない。

### 最小の復旧操作

**VMの既存専用worktreeで実行する**。最初にリモートの指定branchが承認コミットを指すことを `ls-remote` で照合し、違えばSTOP。必要コミット1本のshallow objectを追加取得する。リポジトリ全体のunshallow/merge/pull/reset/cleanを行わない。

```bash
set -Eeuo pipefail
WORK="$HOME/atlib-tests/secure-send/source-phase0-20261128"
EXPECTED_WORKTREE="e4fc5cc3b66d79e9a692b5ac350951e7348ee3d4"
SOURCE="67262a28ff7c446237bd16babd2012f43b32750a"
SOURCE_REF="refs/heads/docs/secure-send-local-db-setup-20261018"

[[ "$(git -C "$WORK" rev-parse HEAD)" == "$EXPECTED_WORKTREE" ]] || {
  echo "STOP: unexpected verification worktree HEAD"; exit 2;
}
[[ -z "$(git -C "$WORK" status --porcelain)" ]] || {
  echo "STOP: worktree dirty"; exit 2;
}

REMOTE_SHA="$(git -C "$WORK" ls-remote origin "$SOURCE_REF" | awk '{print $1}')"
[[ "$REMOTE_SHA" == "$SOURCE" ]] || {
  echo "STOP: source branch ref moved or missing"; exit 2;
}

git -C "$WORK" fetch --no-tags --depth=1 origin "$SOURCE_REF"
git -C "$WORK" cat-file -e "$SOURCE^{commit}"

# SQL原本が過去commitに収録されたことを確認。stdoutにSQLを出さない。
for file in   migrations/001_init.sql   migrations/002_transfer_groups.sql   migrations/003_sender_name.sql   migrations/004_group_download.sql   migrations/006_recipient_cc.sql   docs/tenant-foundation-schema.draft.sql   docs/commercial-transfer-connection-schema.draft.sql   docs/commercial-usage-schema.draft.sql; do
  git -C "$WORK" cat-file -e "$SOURCE:$file" || exit 2
done

SECURE_SEND_CHECKOUT="$WORK"   bash "$WORK/scripts/validation/secure-send-vm-phase0-readonly.sh"
```

`fetch` は**Git内部オブジェクトとFETCH_HEAD/shallow管理**に限定して変更する操作であり、アプリのファイル・HEAD・ブランチ・DBは変更しない。phase0自体はNodeが無い場合Python3標準ライブラリのoffline verifierを使用する。上記実行結果が得られるまでは `OFFLINE_MIGRATION_MANIFEST=PASS_PYTHON` を主張しない。

## Phase-2: 実PostgreSQL fixture PASS → Manifest bundle作成（2026-11-28）

ユーザーが実測した `atlib-test-runner` の受入進捗：
- 認可単体 5/5 PASS、容量管理 18/18 PASS、使い捨てPostgreSQL 17結合 1/1 PASS（合計24/24）。
- PostgreSQL 17 image `sha256:87c8b42f423b45d5247e6aa8fdb2e7762fec164c68a50fe3eb07e7bfcaf4dbcf`、Node24 image `sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4`。
- 確認済み：fixture DBは一時コンテナ、network none、port公開なし、tmpfsのみ。事後確認で当該コンテナ残存なし、Docker Volume数6個で維持、Git CLEAN。
- 未実施：PR #11の承認済みwrapper 001/002/003/004/006/007/008/009/010 と runtime/read-only ACL の実DB受入。既存実DB・商用Cloud SQL・社内ProductionのMigration適用ではない。

検証VMにホストNode.jsが無いため、`secure-send-vm-manifest-readonly.py --prepare` を追加。既存の `verify-migration-manifest.cjs --prepare` と同じ原本検証・SQL/ledger適用順・1 file単位transaction・5s/60s timeout・対象空DB/role gateを使用し、**DBへ接続せず**新規Bundleディレクトリへ保存する。SQLのGit raw byteを変更しない。既存JS verifier/manifest/SQL原本/Windows検証DBには変更を加えない。

実行の前提：専用worktreeは clean `e4fc5cc3b66d79e9a692b5ac350951e7348ee3d4`、リモートのPR #15 branchがreviewed SHAからfast-forward、ソース8件のGit object取得済。Bundle保存先は `~/atlib-tests/secure-send/approved-bundle-*` の**新規ディレクトリのみ**。

```bash
set -Eeuo pipefail
umask 077
WORK="$HOME/atlib-tests/secure-send/source-phase0-20261128"
OLD="e4fc5cc3b66d79e9a692b5ac350951e7348ee3d4"
APPROVED_MIN="8b022d47b1380f188c659297f6da7e894acb0189"
BRANCH="test/secure-send-commercial-vm-readonly-20261128"
[[ "$(git -C "$WORK" rev-parse HEAD)" == "$OLD" ]] || { echo "STOP: worktree head"; exit 2; }
[[ -z "$(git -C "$WORK" status --porcelain)" ]] || { echo "STOP: dirty"; exit 2; }

git -C "$WORK" fetch --no-tags origin "refs/heads/$BRANCH"
NEW="$(git -C "$WORK" rev-parse FETCH_HEAD)"
git -C "$WORK" merge-base --is-ancestor "$APPROVED_MIN" "$NEW" || { echo "STOP: missing reviewed generator"; exit 2; }
git -C "$WORK" merge-base --is-ancestor "$OLD" "$NEW" || { echo "STOP: non-fast-forward"; exit 2; }
git -C "$WORK" switch --detach "$NEW"

BUNDLE="$HOME/atlib-tests/secure-send/approved-bundle-$(date -u +%Y%m%dT%H%M%SZ)-$RANDOM"
python3 -B "$WORK/scripts/validation/secure-send-vm-manifest-readonly.py" --prepare "$BUNDLE"
[[ -f "$BUNDLE/apply-approved.sql" ]] || { echo "STOP: bundle missing"; exit 2; }
[[ "$(find "$BUNDLE" -maxdepth 1 -type f | wc -l)" == 11 ]] || { echo "STOP: file count"; exit 2; }
python3 -B - "$BUNDLE" <<'PY'
import json, pathlib, sys, hashlib
folder=pathlib.Path(sys.argv[1])
manifest=json.loads((folder/"manifest.json").read_text(encoding="utf-8"))
for item in manifest["entries"]+[manifest["acl"]]:
    raw=(folder/item["ledgerName"]).read_bytes()
    assert len(raw)==item["bytes"] and hashlib.sha256(raw).hexdigest()==item["sha256"]
text=(folder/"apply-approved.sql").read_text(encoding="utf-8")
dollar=chr(36)*2
assert "DO "+dollar+" BEGIN" in text and "END "+dollar+";" in text
assert text.count("\\ir ")==9
assert "EMPTY_DATABASE_REQUIRED" in text and "WRONG_TARGET" in text
print("SECURE_SEND_APPROVED_BUNDLE=PASS_OFFLINE")
PY
```

この工程で `BUNDLE_PREPARED_OFFLINE`、`SECURE_SEND_APPROVED_BUNDLE=PASS_OFFLINE` が得られても、**DB接続・migration/ACL適用・復旧実証・公開Goを意味しない**。次に完全隔離の新規tmpfs PostgreSQLで対象DB・3ロールbootstrap→空状態照合→復旧方針確認→bundle適用→ledger9/ACL/制約受入を別Gateで行う。Windowsで保全済みの旧検証DBを転用しない。

## Phase-3｜使い捨てPostgreSQL 17でMigration・ACL受入

- **入力**: Phase-2で実測PASSしたBundle `$HOME/atlib-tests/secure-send/approved-bundle-20261128T105750Z-20540`。
- **実行**: `scripts/validation/secure-send-vm-migration-acceptance.sh <上記Bundle絶対パス>`。
- **対象**: 現在のLinux検証VMだけに新規作成する`ssend-migration-accept-*`コンテナ。PostgreSQL 17イメージ固定、tmpfsデータ領域、コンテナ外へのport公開なし・network none・永続Docker volume未使用、`--rm`で後片付け。常設DB・WindowsのPR #11検証DB・Cloud SQL・Productionは一切対象にしない。
- **Gate**: Git HEADが承認済みb80d6eaの子孫・clean、専用Bundleの原本9ファイル hash/bytes、wrapper構造、既存Docker Volume6件、他の同名試験コンテナなし。
- **確認順序**: 公式bootstrap（send_migrator/runtime/readonlyおよび専用空DB）→非管理ロールの制限照合→空DB dump/list → 同一使い捨てcluster内の**別DB**への復元確認 → `apply-approved.sql` の対象DB/role/empty gateとfile別SQLを順次実行 → ledger 9件、public table 17件、runtime/readonly ACL、append-only trigger2件を照合。
- **復旧範囲**: 同じ使い捨てclusterの別DBへの空DB復元は、**別clusterへの災害復旧実証ではない**。Windows PR #11の別cluster A案PASSとは区別する。
- **自動cleanup**: 成否にかかわらず当該新規一時コンテナのみstop、他案件のコンテナ・Docker volumeをprune/削除しない。失敗時はSQLSTATE/失敗fileを確認してSTOPし、勝手に元SQLやACLを直さない。
- **証跡**: `APPROVED_BUNDLE_RECHECK=PASS`、`ISOLATED_PG17_READY=PASS`、`BOOTSTRAP_IDENTITY_EMPTY_DB=PASS`、`RESTORE_TO_SEPARATE_DB_SAME_CLUSTER=PASS`、`MIGRATION_WRAPPER_EXECUTION=PASS`、`MIGRATION_LEDGER_9_TABLES_17=PASS`、`RUNTIME_READONLY_ACL_AND_APPEND_ONLY=PASS`、`SECURE_SEND_MIGRATION_ACCEPTANCE=PASS_DISPOSABLE_ONLY`。
- **不変条件**: `migrations/runner.ts`実行、商用DBへ適用、コンテナ・永続Volume保全対象への操作、外部接続、本番公開は許可しない。実際のread-only/runtimeロールでの否定SQL、SMTP/SSO/GCS/受信E2Eは後続Gate。

## Phase-3 初回STOPと再開（2026-11-28）

ユーザーVM実測：`07adbd7071a9e2573ecea952b9e7df90abcadeca` のスクリプトで `SCRIPT_SYNTAX=PASS` の後、受入スクリプト内のPython `AssertionError` が発生。失敗は**最初のBundle構造assertの14行目**、実PG起動前。承認済みwrapperは `SET LOCAL lock_timeout='5s'` が**ledger初期作成時1回＋SQL8本とACL1本で9回＝10回**であるのに、スクリプトが9回と誤カウントした。Bundle原本/hash/SQLには変更不要。

修正内容（Draft PR #15）：
- 受入preflightのtimeout件数を正しい**10**へ修正。 `\\ir` は承認どおり9本。
- PGコンテナはread-only rootfsなので、存在しない `/source`・`/verified-bundle` mount先へのbind mountを廃止。
- 新しいPG専用コンテナの`/tmp` tmpfsへ `docker cp` で承認済みBundleと既存bootstrap SQLを転送し、転送後の11 Bundleファイル＋bootstrapのSHA256をホスト側と照合してからSQL実行する。ホスト既存ファイル・Volumeは不変。
- 初回STOPではDB起動・DDL実行・コンテナ/Volume作成は行われていない。
- **再実行後のPG17 Migration/ACL受入結果はまだ未取得**。以前の24/24 PASSは独立のunit/fixture E2Eであり、そのまま維持。

再開は既存VMのclean Worktree `07adbd7071a9e2573ecea952b9e7df90abcadeca` を、固定した新しいPR HEADへfast-forwardさせる（別承認なしに元SQL/hashを書き換えない）。同じオフライン検証済みBundleを使用する。実行前に既存Volume6件・残存コンテナ不在・固定イメージを再確認する。

## Phase-3 2回目STOPとread-only mount修正（2026-11-28）

ユーザー実測: `fa302934296d12337ac52fddc34a46ff86f28fd1` をVMで実行。`APPROVED_BUNDLE_RECHECK=PASS`、`ISOLATED_PG17_READY=PASS` の後で `docker cp` により `container rootfs is marked read-only`。これは**Docker cpがread-only rootfsへのファイル書込みを拒否したもの**であり、bootstrap/migration/ACLのSQL実行に到達していない。

対処：`scripts/validation/secure-send-vm-migration-acceptance.sh` のみ次の最小差分。
- `docker cp` を撤廃。
- Git・manifestで検証済みの既存Bundleを、公式PGイメージ内の既存ディレクトリ `/mnt` へread-only bind-mount。新規Docker Volumeは作らない。
- DB初期化SQL原本は `docker exec -i ... psql -f - < .../secure-send-local-db-bootstrap.sql` で標準入力から実行する（ファイルコピー不要）。
- Bundle11ファイルをコンテナからsha256sumで読み、ホスト側と全件一致後に `psql -f /mnt/apply-approved.sql` を実行。wrapperの `\\ir` 相対参照は `/mnt` の9本のSQLを対象とする。
- 既存 `--network none --read-only`、PGDATA tmpfs、固定image digest、独立使い捨てDB/3Role/ACL/ledger、cleanup/Volume6件保持のGateは変更しない。
- 旧Phase-3試行はDB初期化／Migration／ACL適用前で停止。修正版のVM結果は**未取得**。

## Phase-3実測PASS・Phase-4 実DBロール権限試験（2026-11-28）

**Phase-3 VM実測PASS**（Git HEAD `cd00194f9e4779ce32edff6b9043d7baf0cb9b4d`）：
- `APPROVED_BUNDLE_RECHECK=PASS`
- `ISOLATED_PG17_READY=PASS`
- `MOUNTED_APPROVED_FILES_HASH=PASS`
- `BOOTSTRAP_IDENTITY_EMPTY_DB=PASS`
- `RESTORE_TO_SEPARATE_DB_SAME_CLUSTER=PASS`
- `MIGRATION_WRAPPER_EXECUTION=PASS`
- `MIGRATION_LEDGER_9_TABLES_17=PASS`
- `RUNTIME_READONLY_ACL_AND_APPEND_ONLY=PASS`
- `SECURE_SEND_MIGRATION_ACCEPTANCE=PASS_DISPOSABLE_ONLY`
- `SECURE_SEND_PHASE3=PASS`
- コンテナ残存なし・Docker既存Volume6件維持・Git CLEAN。

この成功は**ローカル隔離・使い捨てPostgreSQLだけ**を対象とする。実商用DB/本番migrationではない。同一クラスタ内の別DBへの復元確認をWindows別クラスタ復旧試験と混同しない。

**Phase-4**：新しい一時PostgreSQLを作り直して同じ承認Bundleを適用した直後、**実際のsend_runtime/send_readonlyロールで接続**し、下記を試験する。SQL原本や正式ACLを修正する工程ではない。
- 許可：両ロールの自分自身のDB identity確認、read-only SELECT、runtimeの許可列 status UPDATE（0行）、監査INSERT（ROLLBACK）、read-onlyのledger SELECT、default_transaction_read_only=on。
- 禁止：runtimeのledger SELECT・schema CREATE・audit UPDATE・usage history UPDATE/DELETE・プランINSERT・membershipロール変更、readonlyのINSERT・CREATE。失敗だけでPASSにせず `VERBOSITY=verbose` のSQLSTATE `42501`（readonlyは `25006` も許容）を照合する。
- 既存テストBundle `~/atlib-tests/secure-send/approved-bundle-20261128T105750Z-20540` のみ使用。公式PG17 image固定、`--network none`、tmpfs、`--rm`、ホストポートなし、既存Volume不使用、Git clean Gateを維持する。
- 新コードはDraft PR #15内の `scripts/validation/secure-send-vm-migration-acceptance.sh` に限る。正常なら従来のPhase-3 PASSと追加の `REAL_DB_ROLE_ALLOWED_OPERATIONS=PASS`、`REAL_DB_ROLE_DENIED_OPERATIONS=PASS` を得る。
- **本項記録時点ではPhase-4のVM実測は未取得。** 拒否試験が未期待理由で失敗した場合も即STOP、元SQLやACLを理由なく書き換えない。

## Phase-5｜商用HTTP・SSO・OTP・監査CSVのローカル契約試験（2026-11-28）

**前提実測**：Phase-4 `eb52d8a1b9074563176763c7dbf43a0acef75211` は実DBロールの許可操作PASS、禁止操作9/9 SQLSTATE拒否PASS、認可/容量/PG fixture24/24 PASS、Migration9件/ACL/cleanup PASS。ただし商用Cloud SQL/本番/実外部連携の受入ではない。

新スクリプト：`scripts/validation/secure-send-vm-http-contract-test.sh`。
- `atlib-test-runner`の検証専用clean worktreeをベースに、`git archive`でGit追跡ファイルの`src/test/scripts/package*.json/tsconfig`だけを`~/atlib-tests/secure-send/http-contract-*/workspace`へコピーする。元worktreeは不変。
- 新scratchはプライベート。前段で実測した既存`~/atlib-test/atlib-ppap-file-transfer/node_modules`を**読み取り専用**、lockfile一致のときだけ利用する。npm install、ネットワーク経由package取得なし。
- 既存Node24 image `sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4` にpinし、`--network none --read-only --cap-drop ALL --security-opt no-new-privileges --user uid:gid`で一時コンテナ起動。
- ビルド出力は一時scratchに限る。対象：`node ./node_modules/typescript/bin/tsc -p tsconfig.json`、`node --test test/commercialConnection.test.cjs test/historyExport.test.cjs`。ローカルloopback HTTPと模擬OIDC/JWT/容量/OTP/GCS/監査CSVを検証する。
- 実サービスには接続しない（本物のGoogle/Microsoft、Cloud SQL、GCS、SMTP、ClamAV、DNS、ブラウザは未実施）。テスト内のSKIPを成功数に含めない。
- 出力：`http-test-output.txt`と`COMMERCIAL_HTTP_CONTRACT_LOCAL=PASS`。失敗時のscratchを勝手に削除しない。Dockerコンテナは`--rm`、既存Volume6件保持を検証。
- **2026-11-28時点でVM実測未取得**。外部公開No-Goのまま。

## Phase-5実測PASS → Phase-6実DB商用API/監査CSV（2026-11-28）

**Phase-5 VM実測**：コミット`96083f34bc44441113b2e00388105473f1d2a9e8`にて `COMMERCIAL_TYPESCRIPT_BUILD=PASS`、33件中 **26 PASS / 0 FAIL / 7 SKIP**。 `COMMERCIAL_HTTP_CONTRACT_LOCAL=PASS`、`SECURE_SEND_PHASE5=PASS`。証跡 `~/atlib-tests/secure-send/http-contract-20261128T114109Z-gjmJXX/http-test-output.txt`。累計50件PASS。7 SKIPの実外部連携は引き続き未検証。

**Phase-6目的**：既存`test/commercialUsage.postgres.test.cjs`の実DB fixture、Phase-3/4のDDL・ACL試験を繰り返しても、**正式Migration上の制限付きruntimeロールを通るアプリSQL＋権限競合**が直接証明されていないため、独立の小さい受入試験を追加する。既存テストファイルをSKIPからPASSへ無理に変更しない。

追加コード：
- `test/commercialRealDbValidation.test.cjs`：正式public schemaと3ロール、合成した2社・同一メール利用者・To/CC/transferを用い、複合tenant FK、実runtime所属解決、監査履歴CSV越境除外、PostgreSQL実行計画、管理者権限降格の同時実行を4項目で検査。
- `scripts/validation/secure-send-vm-real-pg-api-test.sh`：ユーザーVM専用、承認Bundle `~/atlib-tests/secure-send/approved-bundle-20261128T105750Z-20540` と固定imageを検証。未使用の一時PG17（tmpfs・network none・host portなし、既存Volume不使用）へPR #11初期化／Migration適用。そのPG namespaceだけを共有するNode24コンテナ内で、Git archive新規scratch＋既存readonly依存でTypeScript buildと4試験を実施。DBを使うNodeへの接続URIは**127.0.0.1:5432 + 固定使い捨てDB名**、本番URLを受け付けない。
- 完了時は `REAL_PG_TENANT_CSV_QUERY_PLAN=PASS`、`REAL_PG_ROLE_DEMOTION_RECHECK=PASS`、`SECURE_SEND_REAL_PG_APP_RUNTIME=PASS` およびNode testの実PASS件数を確認。失敗時は新規PGコンテナだけをstopし、プライベートscratchログを維持。既存Worktree、Docker Volume6件、商用Cloud SQL、社内Send、DNS、Productionには触れない。
- **現段階はGitHubコード準備のみ。Phase-6実VM結果は未取得**。実クラウドGCS/SMTP/Google/Microsoft/ClamAV/公開E2Eについては追加試験が必要。

## Phase-0判定

| 確認 | 合格条件 |
|---|---|
| Git | 期待repo origin＋PR #11 SHAを祖先に持つHEAD。既存dirty working treeを書換えない |
| Manifest | 指定Git blob／bytes／SHA256のoffline検証がPASS。原本SQLの生成・適用なし |
| Local test | 選択時だけpure in-memory tenant/usage unit testを実行 |
| Docker | `docker ps -a`のみ。検証用コンテナ候補の存在はidentity未確認 |
| DB | 接続・DDL・fixture・migrationすべて**SKIP** |
| GCP | DNS／VM設定／Cloud Run／Cloud SQL／Secret／IAP／LBの変更なし |
| Secrets | `.env`、資格情報、個人情報、実転送データを読まない |
| 証跡 | 実行ログは新規のプライベート専用ディレクトリのみ |

`SECURE_SEND_VM_PHASE0=PASS_READONLY` は **VM read-only GateだけのPASS**。商用送受信E2E／非SSO送信者認証／実DB migration／商用Staging／社外公開のPASSではない。

## 次工程の入力

Phase-0の `summary.txt` の**非秘密項目のみ**Issue #14へ記録し、実際のGit／Docker／PostgreSQL検証対象を特定する。対象を同定した後に限り、PR #11のACL・復元・ManifestとのFit/Gapと、PR #6/#8の実DB API E2Eの対象を決める。

**本手順は検証DB migration実適用、外部向けHTTP公開、顧客データ投入、本番DNS切替を許可しない。**
