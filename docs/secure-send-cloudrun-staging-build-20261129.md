# Secure Send｜商用Staging 3サービスイメージのビルド手順

## 現行ソースとのFit/Gap

- 正本：Draft PR #15 (`443a929ca6d52b68b6a5506581de79042fac56dc`)を含む既存商用stack。PR #17はCloud SQL Stagingの適用手順だけを追加。main／社内Productionには変更しない。
- 既存`Dockerfile`,`Dockerfile.download`,`Dockerfile.scan`は社内版向けNode20系。現行商用Stackのアプリ本体は既存`src/upload-server.ts`,`src/download-server.ts`,`src/scan-server.ts`を再利用する。
- Staging用DockerfileはNode24 Debian Bookworm-slimを使用して別名で追加し、既存Dockerfileを改変しない。ScanはClamAV/定義更新をDocker buildで実施し、更新失敗を成功にしない。runtimeでも既存`scan-entrypoint.sh`を使用するため、エラー時の署名鮮度とfail-closedは実スキャン試験で判定する。
- Staging GCP project: `atlib-secure-send-stg`、project number `747923289662`、region `asia-northeast1`、Artifact Registry `secure-send-stg`。
- `gcloud builds submit`は**ビルド/イメージpushのみ**。Cloud Runのservice公開・DNS・Secret設定・Cloud SQL DB変更は含まない。

## Deploy前の未解消Gate

- 現行`src/config.ts`のDB/SMTP default Secretは社内版`ppap-db-password`/`ppap-smtp-password`。Stagingでは`--set-secrets DB_PASSWORD=secure-send-stg-runtime-password:latest,SMTP_PASSWORD=<staging専用Secret>`を明示しないと起動失敗や社内Secretへの誤参照リスク。管理用postgres/migratorをアプリへ渡さない。
- 送信商用modeは `SECURE_SEND_COMMERCIAL_MODE=enabled` とHTTPS `SECURE_SEND_PUBLIC_ORIGIN`、有効なSSO client configとsession secret(32文字以上)、`DOWNLOAD_BASE_URL`、`SCAN_SERVICE_URL`が起動に必要。IdPの実callback登録は未確認。
- スキャナの`roles/run.invoker`はupload SAのみにgrant（scan service作成後）。受信/送信は`--no-allow-unauthenticated`でStaging非公開から始める。公開DNS`send.atlib.jp`は変えない。
- GCS browser PUT用CORSは商用Originが決まってからStagingバケットに設定し、GCS実署名PUT/CORSとgeneration保護を確認。
- Artifact Registry脆弱性スキャン、実ClamAV clean/infected + signature更新、リアルSMTPとSSO、UI XSS／ログ、Cloud Run readiness/DB接続が未実施。**イメージビルドPASSは商用公開Goではない**。

## 初回ビルド前の条件
Cloud ShellにGitHub認証付き読み取り権限があり、`atlib-ppap-file-transfer`正しいbranchをcloneできること。既存`msp-zabbix`内PPAPのsourceやコンテナをビルド参照しない。Staging Artifact RegistryへCloud BuildのサービスアカウントがpushできるIAMが必要。403の場合には広いEditorを付与せず、実行されたBuild IDとservice accountを確認して最小ロールだけ追加する。

## 証跡・停止
Cloud Buildで3 imageがpushされる。BuildID/SHAタグ/Artifact RegistryのdigestをIssue #16に記録。Dockerfile変更・ビルド失敗時は当該Buildで停止し、既存イメージ/社内Productionを置換しない。Secret値・顧客ファイルをビルドコンテキストへ含めない。
