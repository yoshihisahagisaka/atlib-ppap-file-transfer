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
