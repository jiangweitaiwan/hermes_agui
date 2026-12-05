# CI/CD Abandon Operation — DB Containment 實作報告

## 狀態與範圍

Repository：`jiangweitaiwan/hermes_agui`。本次 base：`b19d17a2450cdd2009713931000b37a5a8199247`；目標來源 operation：`46551794400`。

已將固定 UNKNOWN 的 DB blocker 換成即時唯讀驗證。Cloud Shell Dry Run、Apply 及 GitHub Actions Maintenance Handoff 共用 `database_containment()`；只有所有查詢與驗證成功才回傳 verified。沒有 override、額外 Workflow Input、Schema 變更、新 Cloud Run Service／Job 或資源回收框架。

**這是程式與本機驗證結果，Production eligibility 尚待管理者正式驗收。** 管理者提供的停止服務、NOLOGIN、無 session／lock 等觀察沒有寫成永久通過條件。本次未連線 Production GCP、讀取 Production Secrets／Journal、執行 Abandon／Reset、dispatch workflow 或部署。

## 實際修改檔案

| 檔案 | 本次變更 |
| --- | --- |
| `scripts/ci/abandon_database.py` | 新增 pinned Owner Secret 讀取、DSN identity 驗證、短生命週期 Auth Proxy、唯讀 PostgreSQL containment |
| `scripts/ci/abandon_checks.py` | 接上實際驗證；任何例外均回傳安全的通用 blocker，不輸出例外 payload |
| `scripts/ci/abandon_operation.py` | inventory 的 database_roles_verified 使用本次 DB 觀察結果 |
| `scripts/ci/clean_rollout.py` | 移除 require_iam_denied 與 secret_denied 的 temporary return／warning bypass，恢復有效邊界驗證 |
| `scripts/ci/deploy_llm_cloud_run.sh` | 使用指定 HERMES_PYTHON 執行部署程式，預設仍是 python3 |
| `.github/workflows/llm-images.yml` | Runner 建立含既有 agui-cloud extra 的 PM 環境；下載固定版本／SHA256 Proxy；reuse gate 加入 DB 測試與 PostgreSQL binaries 檢查 |
| `tests/scripts/test_abandon_database.py` | 新增憑證 identity、錯誤去密及真 PostgreSQL catalog／Apply／handoff 測試 |
| `tests/scripts/test_clean_rollout.py` | 新增真實 IAM／Secret 檢查入口的 HTTP 行為契約測試 |
| `docs/CICD_ABANDON_OPERATION_REPORT.md` | 更新本報告及管理者操作方式 |

沒有新增 Python dependency：使用現有 `agui-cloud` extra 的 psycopg。沒有修改 Generation Credentials 實作或 Preparation SQL。

## 即時 DB containment 驗證

沿用 `preparation.ownerSecrets` 的兩個 **numeric versions**：Host／Runtime Owner DSN。Secret payload 只留在程序記憶體，不傳給命令列、不寫檔、不回傳報告。DSN 按既有 `credentialURL` 契約拒絕重複／未知 query overrides，要求 database 與 `/cloudsql/<configured-instance>` 完全相符。

本機 `cloud-sql-proxy` 只連到 Deployment Config 指定的完整 instance connection name，以 `--gcloud-auth` 使用目前 gcloud 身分。使用獨立、private temporary Unix socket directory；結束後終止 Proxy 並移除 directory。Owner 密碼只交給 psycopg。連線後核對 driver 使用的 socket／hostaddr，防止 ambient libpq route 改道。

兩個 Owner 連線均設定 `default_transaction_read_only=on`、connect／statement／lock timeout，不呼叫任何 isolate、seal、prepare_login、reset 或 advisory lock acquisition 函式。沿用 Preparation 的固定 schema、角色命名及 marker 契約：

1. `current_database()`、`current_user`、database OID，以及各 Owner 所屬的兩個 reset schemas ownership；兩個連線 OID 必須相同；保留原有 Owner CREATE privilege 契約。Instance 身分由 Auth Proxy 的指定 instance 與驗證過的 DSN 綁定，而非猜測 server IP。
2. 六個原始 capability roles、config adoptedLogin、Journal 舊 credential roles、來源 operation 衍生的六個 `hg_*_<operation>`、目前存在的六個歷史 `*_clean` 全部必須存在且 NOLOGIN，且沒有 SUPERUSER／CREATEROLE／CREATEDB／BYPASSRLS。來源 Journal 如有 receipt，roles 必須符合該來源 operation 的固定命名。
3. 完整 session visibility 必須可證實：Owner 須有有效 `pg_read_all_stats` 或本身為 superuser；不以被遮蔽的 stats 推論安全。拒絕任何 DB 的舊 application sessions、target DB 的非受信任 client sessions、受信任身分在任何 DB 尚未結束的交易，以及 instance 所有 prepared transactions（其他 DB 的 prepared SQL 也可能改動 shared role 狀態）。只排除這次驗證器的兩個實際 backend PIDs。
4. 拒絕 target DB 的所有 advisory locks，包含 Preparation `92017099/92017100`、migration/reset `92017001/92017002`，不只檢查是否由已知舊角色持有。比僅檢查固定四把鎖更保守。
5. 固定 schemas 中存在 `clean_reset` 即拒絕；若存在 `deployment_epoch`，必須有唯一 singleton 且 epoch／operation 都為 NULL。這條 Abandon 路徑只接受 pre-reset 狀態，不自動批准歷史 reset markers。Journal 原有 destructive-intent／attempt allowlist 仍獨立執行。
6. 以 recursive `pg_auth_members` closure 查所有 LOGIN，包含 NOINHERIT／可經 SET ROLE 取得的能力。拒絕可達舊 capability、管理權限、database CREATE、schema CREATE／ownership、table ownership／寫入／column grants、sequence ownership／USAGE／UPDATE，以及可執行非系統 SECURITY DEFINER 函式的非受信任身分。使用 catalog privilege functions 同時涵蓋 PUBLIC grants。
7. 受信任 Owner 由 pinned Secret 認證與 live schema ownership 識別。Cloud SQL 管理身分只接受固定名稱加 catalog 屬性：`postgres` 必須 SUPERUSER 或為 cloudsqlsuperuser member；`cloudsqladmin`／`cloudsqlagent` 必須 SUPERUSER；`cloudsqlreplica` 必須 SUPERUSER 或 REPLICATION。不因任意角色是 superuser、名字有 cloudsql 前綴，或是 Owner 的 member 就豁免它。額外自訂管理 LOGIN 若能寫入會拒絕，需先審查部署契約，沒有臨時 allowlist 開關。

任何連線、Secret、Proxy、查詢、權限、identity 或狀態不明都 fail-closed。報告僅含 verified／通用 blocker，不含 SQL exception text、DSN、密碼、Secret payload 或完整 Cloud Run env。

## 既有狀態機與新 Generation

保留 Execution Mutex、Journal CAS、ABANDON_INTENT → ABANDONED、Maintenance Handoff、Pending Lease、Generation Inventory 及 Recovery 拒絕機制。

Apply 在取得 execution mutex 後重新讀取 state／Journal 並重新查 DB，不能使用先前 Dry Run 的 PASS。Maintenance Handoff 也重新查 DB，成功才接管新 pending lease；歷史 abandonment snapshot 不會被當作當前證據。

Handoff 只繼承 original queues／schedulers、舊 credential inventory 及退休 application／generation accounts。來源 generation receipt 轉成舊 inventory；新 Operation 不繼承 receipt、密碼、Secret version pins、Runtime Config pins 或 epoch。新 operation ID 仍由既有 `Generation` 與 Preparation `prepare_login` 建立新 generation SA／Secrets／DB logins；舊 generation NOLOGIN 是預期狀態，後續原有 `isolate_generation` 可再次隔離並終止舊 sessions，不需要先重新 LOGIN。

既有獨立 credential Journal 讀回／receipt 完整性檢查照常保留。Recovery 不能復活 ABANDON_INTENT／ABANDONED 來源；Rolling Upgrade 不能接管 handoff。未新增放寬或自動回收路徑。

## Cloud Shell 準備與操作指令

以下指令**只供管理者驗收，本次未執行**。使用包含本次修改的已審查 checkout，不能只 checkout base commit 後直接操作。停止所有舊版本 workflow／Recovery／管理程序；確認它們不再使用不遵循 mutex 的程式。維持 maintenance，避免其他管理者同時修改 DB／roles／GCP。

Cloud Shell 預期 Linux amd64，安裝工具前確認 `uname -m` 是 `x86_64`。Proxy 固定 v2.18.2，SHA256 在工作流與以下指令一致：

```bash
cd hermes_agui
umask 077
command -v python3 gcloud gh curl sha256sum
uname -m
git merge-base --is-ancestor b19d17a2450cdd2009713931000b37a5a8199247 HEAD
# 上一行僅檢查基礎歷史；仍須確認 checkout 已包含本次修改。
export HERMES_HOME="$PWD/.admin-home"
export HERMES_RUNTIME_DIR="$PWD/.admin-tools"
# PM output 必須是尚不存在的新目錄。
python3 -m pm.build_env --source . --out "$PWD/.abandon-env" --extra agui-cloud
mkdir -p "$PWD/.admin-bin"
curl --fail --silent --show-error --location \
  https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/v2.18.2/cloud-sql-proxy.linux.amd64 \
  --output "$PWD/.admin-bin/cloud-sql-proxy"
echo "07d61ae3876cf51377317d87996927a97beee5d1210fd33ef6dbcd6a2d8b1185  $PWD/.admin-bin/cloud-sql-proxy" | sha256sum --check
chmod 700 "$PWD/.admin-bin/cloud-sql-proxy"
export PATH="$PWD/.admin-bin:$PATH"
gcloud auth list --filter=status:ACTIVE --format='value(account)'
gh auth status
# 使用來源 Operation 的原始 Deployment Config；僅在 repo variable 未改變時可直接取用。
gh variable get DEPLOYMENT_CONFIG --repo jiangweitaiwan/hermes_agui > deployment-config.json
```

Dry Run（只讀 GCP／DB；會建立本機 Proxy、socket／network connections，不啟動 Cloud Run execution）：

```bash
.abandon-env/bin/python -m scripts.ci.abandon_operation \
  --config ./deployment-config.json --operation 46551794400
```

exit 0 代表當次所有 eligibility 檢查通過；exit 2 代表拒絕。DB 檢查無法確認時 database.verified=false。若 config variable 已改變，改用管理者保存的原始 config，不能修改 hash／Journal 來通過。

只有管理者確認最新 Dry Run、maintenance 與權限設定均合格後，才正式 Apply；程式仍會自行重驗：

```bash
.abandon-env/bin/python -m scripts.ci.abandon_operation \
  --config ./deployment-config.json --operation 46551794400 --apply \
  --confirm 'ABANDON 46551794400 copilotkit-agui/hermes'
```

成功後，使用既有 workflow inputs dispatch **新的** Clean Bootstrap；選擇已驗證仍有有效 immutable manifest／images 的 build run，不假定舊 operation artifact 仍可 reuse：

```bash
read -r -p 'Verified build run ID: ' VERIFIED_BUILD_RUN_ID
gh workflow run llm-images.yml --repo jiangweitaiwan/hermes_agui --ref main \
  -f deployment_mode=clean-bootstrap -f source_run_id="$VERIFIED_BUILD_RUN_ID" \
  -f recovery_operation= -f old_credential_version_override= \
  -f confirm_reset='RESET copilotkit-agui/hermes' -f deploy=true
```

## GitHub Actions 設定、連線與權限

沒有新增 inputs／repo variables／secrets。main 必須包含本次 Python、shell 與 workflow 修改；沿用現有 WIF、GCP_DEPLOY_SERVICE_ACCOUNT、DEPLOYMENT_CONFIG、llm-deploy environment approval、AUTO_DEPLOY_ENABLED、source/reuse/image/offline gates。

Runner 透過同一個 Proxy + pinned Owner DSN 檢查；工作流使用 PM 建立 `agui-cloud` interpreter，並將經 SHA256 驗證的 Proxy 加入 PATH。Cloud Shell 使用已登入 gcloud 身分；Actions 使用既有 WIF 登入後的部署身分。不需要另存 DB DSN 到 GitHub Secret、輸出 Owner 密碼或新增 Cloud Run Job。

**新增的存取需求必須由管理者核對，程式不自動 grant：**

- 執行者（Cloud Shell 管理者與 Actions deploy SA）須能讀取 config 兩個 Owner Secret 的指定版本：`secretmanager.versions.access`，以這兩個 Secret 的最小 resource scope 授權。既有部署只將 Owner refs 掛到 Job，不代表 runner 原本就有 payload 存取權。這是本次直接唯讀驗證需要明確審查的權限擴充；不要授予 generation／runtime／task／broker SA。
- Proxy 需要 `cloudsql.instances.get`、`cloudsql.instances.connect`（通常為 target project 的 `roles/cloudsql.client`），Cloud SQL Admin API 已啟用，以及實際網路可達性。使用密碼 DB auth，沒有要求 `cloudsql.instances.login`／IAM DB auth。
- 兩個 DB Owner 均需有效 `pg_read_all_stats`；若原本沒有，需由管理者另行審核授予這個唯讀 monitoring role。Owner 原有 schema ownership／CREATE 及查詢自己 markers 的權限仍須成立。不要求 Owner SUPERUSER／CREATEROLE，不自動調整 DB grants。
- 保留原有 Run／Queue／Scheduler／SA／Secret metadata、GitHub Actions 全分頁讀取、Journal read 及 Apply mutex／Journal CAS 寫入權限。
- IAM bypass 恢復後，部署者須能呼叫 Policy Troubleshooter（`policytroubleshooter.iamTroubleshoot`，並具備解析目標 policy 的必要可見性）；Secret denial probe 若需 impersonate 舊 application SA，仍須原契約的 `iam.serviceAccounts.getAccessToken`。無法 mint、HTTP 非明確 PERMISSION_DENIED、IAM UNKNOWN／GRANTED 均阻擋。

Proxy 採預設 public-IP route，並非授權網路白名單 bypass。管理者須確認 Cloud Shell 與 Actions runner 可達該 instance；若 instance 僅有 private IP，本次預設 GitHub-hosted runner 路徑不適用，需先安排具連線能力的 runner／既有網路，不能把連線失敗改成 PASS。本次沒有查詢或改動 Production network／IAM。

## IAM／Secret bypass 處理與 Build Image

Base 中 `CleanRollout.require_iam_denied()` 的直接 return、`secret_denied()` 的 warning + return 已移除。原有 Policy Troubleshooter／實際 Secret access denial 邏輯重新執行；測試證實只有 DENIED／403 PERMISSION_DENIED 可通過，UNKNOWN、GRANTED、404 或實際可讀均拒絕。沒有把 bypass 搬到其他位置，也沒有以 DB containment 取代 IAM 邊界。

**不需要重新 Build application／Preparation Images。** 本次只增加 runner／Cloud Shell 工具及部署 Python；沿用現有容器內的 Generation／Preparation SQL 與程式。可 reuse 經原本完整安全 gate 通過的 immutable images。正式部署仍必須審查 restored IAM／Secret gates 的實際權限結果，不能宣稱本機 mocks 已證明 Production IAM 隔離。

## 測試結果

使用專案 `scripts/run_tests.sh` 與 PM 建立的 dev／test／agui-cloud interpreter。本機臨時 PostgreSQL 16.4，獨立 trust-auth Unix socket／fixture roles；沒有使用 Production DSN 或憑證。PostgreSQL binaries 為 Zonky embedded 16.4.0 artifact，只作本機測試，未加入 repository 或部署依賴。CI reuse gate 使用 runner 的 pg_config／initdb／pg_ctl，並要求 binaries 存在；其他未安裝 psycopg／PostgreSQL 的本機環境，DB integration cases 會明確 skipped。

相關 11 個檔案回歸：**313 passed、0 failed、3 skipped**（三個 skip 為既有 legacy-host-grant 測試）。其中新增 DB containment 檔案 **28 passed、0 skipped**，新增 IAM／Secret 邊界案例 **8 passed**。

涵蓋完整隔離成功、舊 generation LOGIN、直接／column／sequence writers、PUBLIC SECURITY DEFINER、遞迴／NOINHERIT membership、可達 Owner、未知 superuser、冒名 cloudsqlagent、Session、Owner transaction、Prepared Transaction、Preparation Lock、Reset Marker／Epoch、stats 權限不足、錯誤去密、DSN identity、唯讀交易拒絕意外 mutation、Dry Run 後改為 LOGIN 導致 Apply 拒絕、Abandon 後加 Lock 導致 handoff 拒絕且不取 lease、移除 Lock 後成功接管。原有測試同時驗證新 Operation 的 Generation SA／Secrets／receipt namespace 獨立、不繼承舊 credentials。

回歸檔案：test_abandon_database、test_abandon_operation、test_clean_bootstrap、test_recovery_artifact、test_unified_deployment、test_clean_rollout、test_preparation_recovery、test_old_credential_override、test_legacy_host_grant、test_reuse_build、test_llm_image_rollout。

`scripts/check --base b19d17a2450cdd2009713931000b37a5a8199247`：**17 checks 中 16 通過，僅既有 no-tmp 失敗**。八個命中均來自未修改的 host-config.yaml、兩份歷史部署報告及歷史 verification artifacts；本次未新增命中。Ruff、code health（0 blocking／0 advisory）及其他檢查通過。`git diff --check`、shell `bash -n`、Abandon CLI `--help` 及 Proxy 的所用 flags 本機檢查通過。

完整回歸使用以下命令（PATH 中須有本機測試用 initdb／pg_ctl，HERMES_PYTHON 指向 PM test interpreter）：

```bash
scripts/run_tests.sh tests/scripts/test_abandon_database.py tests/scripts/test_abandon_operation.py \
  tests/scripts/test_clean_bootstrap.py tests/scripts/test_recovery_artifact.py \
  tests/scripts/test_unified_deployment.py tests/scripts/test_clean_rollout.py \
  tests/scripts/test_preparation_recovery.py tests/scripts/test_old_credential_override.py \
  tests/scripts/test_legacy_host_grant.py tests/scripts/test_reuse_build.py \
  tests/scripts/test_llm_image_rollout.py -j 3
```

## 尚未解決／正式驗收前提

1. 未對 Production 確認 Owner Secret payload 存取、Owner stats 權限、Cloud SQL 網路／API、IAM／Secret 邊界的實際結果；這些必須由管理者驗收。缺少任一條件會阻擋，沒有 override。
2. Mutex 在 SIGKILL／機器消失／釋放失敗後，仍可能需要管理者確認原執行者停止並以 generation／holder 核對 CAS 修復；不新增自動逾時搶鎖。
3. 舊版本執行者不遵循新 mutex；正式操作前必須停止且不再 rerun。只看到 GitHub 當下 idle 不能保證未來不再啟動舊程式。
4. 唯讀檢查是即時觀察，不是持續 DB 封鎖。管理者須維持外部 maintenance 並避免其他可信管理身分同時重新 LOGIN／授權／執行 destructive SQL；程式不取得 DB locks 或修改 role state。
5. 此路徑保守拒絕任意既有 reset marker、非空 epoch、額外管理 writer、以及 application advisory locks；不自動修復／刪除或批准歷史狀態。若遇到不同於既有契約的合法管理身分，應先正式審查契約與測試，不能臨時新增 bypass。

原本「缺少唯讀 DB 驗證介面」的程式 blocker 已實作解決；正式 eligibility 與新 Clean Bootstrap 成功仍須由管理者在 Production 驗收。
