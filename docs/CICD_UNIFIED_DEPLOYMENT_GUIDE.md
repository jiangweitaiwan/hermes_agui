# 統一部署操作指南

本指南對應 `CICD_UNIFIED_DEPLOYMENT_PLAN.md`。production 維持既有 Cloud SQL instance 與 `hermes` database；只允許重建四個應用 schemas。不得把未執行的 GCP 驗收視為完成；驗收狀態見 [實作報告](CICD_UNIFIED_DEPLOYMENT_REPORT.md)。

## 配置與身分

唯一 desired source 為 GitHub `llm-deploy` environment variable `DEPLOYMENT_CONFIG`，內容是 `deploy/gcp/deployment.config.example.json` 的完整 JSON。CLI 也接受本機檔案路徑。範例的 instance、queues、schedulers、非 DB Secrets 及 grants 必須先依現有 inventory 填妥，不能直接部署範例。

- `target` 固定 project=`copilotkit-agui`、region=`asia-east1`、database=`hermes`；instance 必須明確指定。
- `applications` 明列 Host、Runtime、Worker、Completion、Reconcile 的 DB env → 六組 logical capability，以及全部非 DB Secret 的 numeric version。
- `roles` 明列六組既有 capability、初次採用的實際 LOGIN (`adoptedLogin`) 與正式 Secret base name。既有 `_clean` LOGIN 可作為採用來源；不得以名稱 suffix 推斷部署模式。
- `preparation` 指定兩個 job、獨立 Preparation SA、Host/Runtime owner Secret 的 numeric version。Deploy SA 不得讀取 owner DSN。
- `identity` 指定 generation SA prefix、獨立 IAM broker service/URL/account 與明列的 resource IAM grants。`run.services` 僅允許 `roles/run.invoker`，`secrets` 僅允許 `roles/secretmanager.secretAccessor`，`storage.buckets` 僅允許 `roles/storage.objectUser`。`iam.serviceAccounts` 僅允許對獨立 task OIDC identity 的 `roles/iam.serviceAccountUser`（resource 為該 SA email），不得指向 Deploy、Preparation、broker 或應用身分；用於 Cloud Tasks 建立 OIDC task 時必要的 actAs。已列出的非 DB env Secrets accessor 由 CI 自動推導授予；volume-mounted config Secret 的 accessor 須明列在 grants。新增權限種類必須另行審查程式；不得填入 Owner、Editor 或 project-wide Secret accessor。
- `queues`、`schedulers` 與 `producers` 必須完整列出；外部 producer、未知 Cloud SQL consumer 或未知 application alias 均須先處理。
- `journal` 使用 uniform bucket-level access，prefix 固定 `deployment-journal`。不能授權 application identity 修改 journal、active manifest 或 credential receipts。
- `resetAllowlist`、`rotationPolicy=generation-logins`、`storageEpochPolicy=database-epoch-fenced` 是安全契約，不能任意擴大。

每次 clean 由 workflow run ID 產生 generation SA、六個 generation Secret 與六個 LOGIN；LOGIN 繼承固定六組 capability，不變更 schema owner。這是 generation credential rotation，並非為六個 capability 本身變更 owner 或密碼。SA/Secret/LOGIN 無須操作者逐代建立。舊資源不會自動刪除。

effective bindings 的 numeric Secret versions、LOGIN、epoch、image digests、release SHA 與獨立的 config/bindings hashes 保存於 `deployment-journal/active.json`。rolling 讀取這份已提交的來源，拒絕實際 templates 的 credential/identity drift，絕不重新讀取 `latest`。`latest` 只用於 Preparation Job 對尚未完成的當代 Secret addVersion 進行崩潰復原。

## 一次性設定與採用

先保存現有 services/jobs templates、DB roles/schema owners、IAM、queues/schedulers 與已驗證備份。此設定階段不 reset DB、不建立 staging。

1. 設定 workflow 原有 WIF main 限制、獨立 Deploy SA、Preparation SA、Application SA 與 Smoke SA。建立/檢查兩個 Preparation Job：`deploy/gcp/setup-database-aware-jobs.sh` 現在要求 `GCP_PREPARATION_SERVICE_ACCOUNT`，拒絕 Deploy/Preparation 共用 SA。沿用既有 owner refs、runtime config、VPC 與 Cloud SQL 設定，images 必須是 immutable digests。
2. 由安全管理者對既有 database 執行一次受限 SQL 函式安裝。使用 disposable、無自動重試的 job 或安全 SQL 環境，將暫時管理 DSN 綁定 `AGUI_PROVISION_DATABASE_URL`，設定 `DEPLOYMENT_PREPARATION_DB_OWNER` 為 Host preparation DB owner，執行：

   ```sh
   node --import tsx server/storage/install-deployment-credentials.ts
   ```

   安裝者需要建立 roles、授予六個既有 capability、終止 application sessions、在 `hermes_deployment` schema 建立 SECURITY DEFINER functions 的權限。固定六個 capability 必須已存在、不是 schema owner、不是 superuser/CREATEROLE/CREATEDB/BYPASSRLS。函式 owner 必須是受信任管理者；PUBLIC 無 EXECUTE。Preparation owner 只取得這兩個函式 EXECUTE 和 schema USAGE，沒有通用 CREATEROLE。安裝後立即移除管理 DSN mount 與 accessor；CI 不可長期持有它。
3. 配置最小 IAM（下表），確認 application 不能 impersonate 新代/Preparation SA，不能執行或修改 Preparation/business jobs，不能修改 Secret IAM、project IAM 或 deployment journal。維持 Cloud Run invoker IAM 與業務 token 雙層驗證。
4. GitHub `llm-deploy` 設 required reviewers 與 prevent self-review。保持 `AUTO_DEPLOY_ENABLED` 原語義；未啟用時不部署。
5. 在 Cloud Shell 的 checkout 設定非機密 config，先純本地 validate，再唯讀 check：

   ```sh
   export DEPLOYMENT_CONFIG="$PWD/deploy/gcp/deployment.production.json"
   export GCP_SMOKE_SERVICE_ACCOUNT='YOUR_SMOKE_SA@copilotkit-agui.iam.gserviceaccount.com'
   bash deploy/gcp/setup-unified-deployment.sh validate
   bash deploy/gcp/setup-unified-deployment.sh check
   ```

   成功輸出包含 `status`、`config_hash`、`target`；check 的 `ROLLING_ACTIVE` 表示已有 active bindings，`CLEAN_DEPLOYED` 表示最近一次已提交 clean，`RECOVERY_PENDING` 表示 durable lease 尚未完成，`UNPROVISIONED_OR_LEGACY` 表示尚無已提交 active manifest，`RECOVERY_PENDING_OR_PARTIAL` 表示需要檢查 pending lease、templates、Secret refs 或 IAM。check 不讀 Secret payload、不執行 SQL、不修復或刪除資源。初次採用必須執行受核准 clean；本版本不提供未經驗證的 rolling adoption write。

### IAM 清單

| 身分 | 必要權限及範圍 |
|---|---|
| Deploy | 既有 Run deployment、指定 preparation jobs execute/update、queue/scheduler control、Smoke；generation SA create/get/list/setIamPolicy，受 prefix 限制的 actAs/token mint；generation Secret create/get/list/setIamPolicy，**無 Secret payload accessor**；journal prefix objects get/create/delete；IAM Troubleshooter；owner Secret access 必須明確拒絕 |
| Preparation | owner refs 及實際 old/new application refs 的逐 Secret accessor；新代 Secret versionAdder；僅 `deployment-journal/credentials/` prefix 的 GCS get/create/delete；Cloud SQL connection；受限 SQL functions |
| 新代 Application | 新代 DB Secrets accessor、配置列出的非 DB Secrets、指定 Run invoker/GCS/queue 權限、指定 SQL instance connect；無 owner、journal mutation、IAM administration 或 preparation execution |
| Smoke | 指定服務 invoke 與既有 smoke 權限，不授予 DB owner |

IAM broker 是一次性部署的獨立 production control service，不能由本 workflow 的 Deploy SA 修改、setIamPolicy 或 impersonate。它持有 project getIamPolicy/setIamPolicy，但只接受經 Google ID token 驗證的指定 Deploy caller，request 僅允許 operation ID 與由統一配置導出的 policy hash；服務端固定授予本 config 指定 SQL instance 的 Cloud SQL client 與兩個 queue 的 Tasks enqueuer，拒絕 policy hash drift，保留 IAM etag、原 policy、resource conditions 與 read-back。沒有任意 role/member/policy API。Deploy 若有 project.setIamPolicy 或 broker 管理權，pipeline 在建立 generation 資源前拒絕。

安全管理者以已驗證 Runtime image 的 immutable digest 一次性部署 broker（不由本任務實際部署）：

```sh
# 從唯一 desired config 產生 broker policy；不要手動維護第二份 target/queue inventory。
export GCP_DEPLOY_SERVICE_ACCOUNT="$DEPLOY_SA"
bash deploy/gcp/setup-unified-deployment.sh broker-policy > identity-policy.json
# 管理者把產生的非機密 policy 保存為 BROKER_POLICY_SECRET 的 numeric version。
gcloud run deploy hermes-identity-broker \
  --project=copilotkit-agui --region=asia-east1 --image="$RUNTIME_IMAGE" \
  --service-account="$BROKER_SA" --no-allow-unauthenticated \
  --command=node --args=--import,tsx,server/storage/identity-broker.ts \
  --set-env-vars=DEPLOYMENT_IDENTITY_POLICY=/etc/hermes/identity-policy.json \
  --set-secrets="/etc/hermes/identity-policy.json=$BROKER_POLICY_SECRET:$BROKER_POLICY_VERSION"
gcloud run services add-iam-policy-binding hermes-identity-broker \
  --project=copilotkit-agui --region=asia-east1 \
  --member="serviceAccount:$DEPLOY_SA" --role=roles/run.invoker
```

broker SA 的 project custom role 只含 `resourcemanager.projects.getIamPolicy`、`resourcemanager.projects.setIamPolicy`、`iam.serviceAccounts.get`；另只讀自己的 pinned policy Secret，不讀 owner Secrets。它是特權信任邊界：其 image/config/IAM 由獨立管理者審查，Deploy 與 Application 均不得更新它。不可把 broker SA 掛到任何 application/preparation workload。Deploy mint 自己的 ID token 需要對自己 SA 的 scoped Token Creator（或環境等效 ID token 機制）。Cloud Run invoker 與 broker 內的 caller ID token 驗證必須同時成立。

generation Secret IAM 管理 custom role 至少需要 create/get/list/getIamPolicy/setIamPolicy；accessor/versionAdder 僅授予 Preparation 與新代 Application 到指定 Secret。SA 管理同樣限制 `identity.prefix`，保留 create/list 在 project 層的必要範圍，setIamPolicy/actAs/token creator 僅限 generation SA，不能涵蓋 broker、Preparation 或 Deploy 以外的特權 SA。journal/credential prefix 權限不能使用整個 bucket 的 Object Admin。現場 inherited IAM 若使上述 denial 不成立，必須先由管理者修正，pipeline 不會替你降級驗證。


## 日常部署

`git push origin main` → CI → build → rolling（僅 `AUTO_DEPLOY_ENABLED=true`）。build-only 不執行 generation、DB、IAM 或 Secret mutation。rolling 驗證 migration ledger/schema/release compatibility；不相容或不明狀態在 maintenance 前拒絕，絕不自動 reset。保留資料、credentials、epoch，沿用 active bindings。

Clean：Run workflow → branch `main` → `deployment_mode=clean-bootstrap` → `deploy=true` → `confirm_reset=RESET copilotkit-agui/hermes` → 獨立 reviewer。流程保存原狀、停止服務/producer、暫停 queues/schedulers、取消 execution；Preparation 禁止舊 LOGIN、終止 sessions、生成/驗證當代 credentials；CI 驗證舊身分不能 access 新 Secret、不能取得新 SA/owner/preparation 權限後，才允許 allowlist reset。執行 migration、managed control bootstrap、epoch、digest deploy、smoke、binding read-back、CAS commit，最後 resume；原先 paused 的 queue/scheduler 保持 paused。

下一次 rolling 與下一次 clean 都使用相同 `DEPLOYMENT_CONFIG`。不得手工改寫 active.json、versions 或當代 LOGIN 來跳過 safety gate。

## Recovery 與診斷

- 不要 rerun destructive workflow。保留原 run ID／manifest，dispatch `recovery_operation=原ID`，精確確認 `RECOVER 原ID copilotkit-agui/hermes`，再次獨立核准。原 release 必須仍符合 main HEAD 與 manifest 驗證，否則停止並人工審查。
- global active CAS pending 不自動逾時或被下一個 deployment 竊取。只有同 operation、release、config 的 forward recovery 可重入。
- Credential receipt 位於 `deployment-journal/credentials/原ID.json`；逐角色 intent/version 不含密碼。DB 密碼已寫但 version 未寫的中斷，可在隔離下重建；version 已寫但 receipt 丟失，可讀取當代版本驗證並補 receipt。無法確認時繼續隔離。
- schema reset marker 保證同 operation 不重複 DROP；reset 後只允許 forward recovery。admission 已開啟、未知 template drift 或 successful run 均拒絕 destructive recovery。
- rolling 中斷維持原有人工 forward-recovery 限制；新增 global pending lease 需人工確認 DB/credential/admission 一致後處理，不能直接刪除它繼續部署。
- `FAILED_SAFE` 不代表可以刪 pending；`RECOVERY_REQUIRED`、`journal_incomplete`、`containment_incomplete` 均需保留停機狀態調查。不得以 traffic=0、scaling=0 或 Secret pinning 取代身分隔離。

## 操作者真 GCP 驗收

使用正式維護窗口及核准，不建立 staging。先完成 IAM broker 阻礙，備份並記錄原 queue/scheduler 狀態。依序 clean → 建立驗證資料 → rolling → 確認資料及版本保留 → 第二次 clean → 確認新 epoch 與同 database OID。保存 journal 與 numeric-version read-back。

必須額外執行負向測試：帶 tag 的舊 revision、直接舊 Job execution、舊 SA 對新 Secret numeric/latest API access、舊 SA mint 新身分 token、舊密碼/既有 DB socket、舊 epoch task、未知 consumer/DB alias、缺 IAM、Secret write 中斷、reset 後中斷及重複 recovery、並行與 stale main。確認非目標 schema、extensions、GCS 物件不變，paused 資源不被啟用。未知或無法驗證一律停止，不能降低 gate。

## Deploy-only：重用已完成的 Image build

在 `LLM console CI/CD` 手動選擇 `main`，設定 `source_run_id` 為同 repository
`llm-images.yml` 的來源 Run ID，並設定 `deploy=true`。來源 `ci / verify` 與
`build` 必須成功；來源 Deploy 可以失敗。Artifact 必須尚未過期。
`AUTO_DEPLOY_ENABLED`、environment reviewer、WIF、main tip 與既有部署安全限制仍適用。
未提供 `source_run_id` 時維持原流程；`deploy=false` 不部署。

Clean Bootstrap 範例：`deployment_mode=clean-bootstrap`、`source_run_id=123456789`、
`recovery_operation` 留空、`confirm_reset=RESET copilotkit-agui/hermes`、`deploy=true`。
Rolling Upgrade 使用 `deployment_mode=rolling-upgrade`。不能同時提供
`source_run_id` 與 `recovery_operation`；Forward Recovery 請沿用原操作方式。

Deploy-only 直接使用原始 Manifest 的 immutable digest、commit 與 CI 證據，
以本次 main checkout 的腳本部署。來源 commit 必須為部署 commit 的祖先。
允許變更限於 `reuse_build.py` 的明確部署腳本清單、此 workflow、
`tests/scripts/*.py` 與 `docs/**/*.md`。CI gate、生產證據工具、應用程式、migration、
Dockerfile、lockfile、Cloud Build 與其餘檔案變更都必須重新跑 Full Pipeline。
來源與目前 checkout 的 rollout policy 都須符合原 Manifest，且會執行部署單元測試。
此模式不執行 PostgreSQL integration、Node build 或 Image build。

部署 JSON 的 `commit` 仍代表 Image 來源，另外提供 `pipeline_mode=deploy-only`、
`source_run_id`、`image_source_commit`、`deployment_commit`。Clean Bootstrap 的
operation/journal 仍使用本次 Run，並非來源 Run。


### 修正 Recovery 的舊憑證版本

若 Recovery 尚未隔離舊 Login、生成 Credential 或 Reset Database，可在原有
`clean-bootstrap` 手動 dispatch 與 `RECOVER <operation> copilotkit-agui/hermes`
授權下指定 `old_credential_version_override=AGUI_OLD_B_URL=3`。
這只替換既有 inventory 項目的正整數 Secret version，Secret name、Role、env、
Operation、Config hash 與 Database target 均沿用 Journal。指定版本必須存在且為 ENABLED。

流程要求可確認的前置階段歷史、尚無資料庫操作、Preparation execution 已終止，
並確認 credential receipt 不存在（只有 404 可接受）；receipt 在舊 Login 隔離前寫入，
因此即使空 receipt 也會拒絕修正。任何未知狀態均停止。
原版本、新版本及明確授權的修正原因先以 CAS 寫入 Recovery Journal，再更新 Preparation Job。
後續 Recovery 可不帶 override，沿用已記錄的 inventory；重送相同版本不重複記錄。
完整 Role、Database、Cloud SQL socket 驗證仍會執行。新版 Preparation image 的失敗診斷
會輸出 `credentialEnv`、`usernameMatch`、`databaseMatch`、`socketMatch`，不輸出 DSN 或密碼。
原始 image 的診斷能力不會因部署腳本更新而改變。
若要將本次 Preparation 診斷程式一併部署，需先取得包含該程式的已驗證 build，
再於 Recovery 指定該 build 的 `source_run_id`，沿用既有 artifact 更新審查；
本次未放寬 image reuse 的相容性白名單。
