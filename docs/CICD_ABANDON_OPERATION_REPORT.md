# CI/CD Abandon Operation — Cloud SQL Compatibility Fix

## 範圍與狀態

Repository：`jiangweitaiwan/hermes_agui`。Base：`fc7750e52279055a54bdd3091ad819c9b910cbe6`。目標 Operation：`46551794400`。

本次僅修改 `scripts/ci/abandon_database.py`、`scripts/ci/abandon_checks.py`、`tests/scripts/test_abandon_database.py` 與本報告。沒有操作 Production GCP、變更系統帳號權限、Preparation SQL、Schema、Generation Credentials、Journal 狀態機、Workflow Inputs、IAM／Secret 邊界，亦沒有新增 Cloud Run Service／Job 或重新 Build Application Images。

管理者提供的 Production 結果：Cloud containment、Journal、Pending Lease、Execution Mutex、Owner Secret 存取、Proxy 連線及兩個 Owner 的 pg_read_all_stats 均通過；舊 Application／Clean／Generation Roles 均為 NOLOGIN。這些是管理者提供的既有觀察，本次沒有重新連線確認，也沒有將它們寫成永久通過條件。

## 相容性問題與受信任身分契約

舊查詢要求 `cloudsqlagent` 為 SUPERUSER，且未納入 `cloudsqlimportexport`、`cloudsqlsuperuser`；Production 的三者均為 LOGIN、NOSUPERUSER、CREATEROLE、CREATEDB、NOBYPASSRLS，因而被 WRITERS 查詢判為 uncontrolled writers。

新版只對下列**確切名稱**及 catalog 屬性給予管理身分信任：

| 身分 | 判定條件 |
| --- | --- |
| `cloudsqlagent`、`cloudsqlimportexport`、`cloudsqlsuperuser` | LOGIN、NOSUPERUSER、CREATEROLE、CREATEDB、NOBYPASSRLS |
| `postgres` | 沿用 SUPERUSER 或為 `cloudsqlsuperuser` member 的原契約 |
| `cloudsqladmin` | 沿用 SUPERUSER |
| `cloudsqlreplica` | 沿用 SUPERUSER 或 REPLICATION |
| 兩個 pinned Owner | 沿用指定 Secret version、DSN target、實際認證身分與 schema ownership 等驗證 |

Cloud SQL 原生管理身分不一定有 PostgreSQL SUPERUSER；這次修正不要求或授予該權限。角色名稱及 catalog 僅用於既有 pinned Cloud SQL target 的驗證，不能單獨證明角色建立來源。實際服務管理角色仍須由管理者核對；屬性偏離上述契約時不受新規則信任。本次不從未提供的其他 catalog 欄位推定額外身分條件。

沒有 `cloudsql%` 前綴豁免，也不會將管理 Role 或 Owner 的任意 LOGIN members 加入 trusted 清單。WRITERS 的 recursive `pg_auth_members` closure 保持不變，忽略 INHERIT／SET 選項差異而保守檢查所有可達能力；自訂 LOGIN 即使經多層 Membership 取得管理權限仍被拒絕。

舊 Application／Clean／Generation Role 的存在、NOLOGIN 與管理屬性檢查不變。Database／Schema CREATE、ownership、table／column／sequence grants、PUBLIC grants、非系統 SECURITY DEFINER、Sessions、未完成交易、Prepared Transactions、Advisory Locks、Reset Markers／Epoch 檢查均保留。只讀連線與 fail-closed 行為不變，沒有 override 或 bypass。

## 安全診斷

沿用 `verified`／`blockers` 契約。已審查的程式內部驗證失敗回傳固定 `reason_code`、`stage` 及固定 blocker。可獨立驗證的問題彙整於 `failures`，例如：

```json
{
  "verified": false,
  "blockers": [
    "Uncontrolled database writer or role membership",
    "Reset marker exists"
  ],
  "failures": [
    {
      "stage": "writer_validation",
      "reason_code": "UNCONTROLLED_WRITER",
      "uncontrolled_writers": ["example_writer"],
      "blockers": ["Uncontrolled database writer or role membership"]
    },
    {
      "stage": "marker_validation",
      "reason_code": "RESET_MARKER",
      "blockers": ["Reset marker exists"]
    }
  ]
}
```

兩個 Owner 各自驗證共用 catalog，故 failures 可能有重複原因；頂層 blockers 會去重。完整 session visibility、連線身分或來源 generation 等前置條件不足時停止該連線的相依檢查；另一個已連線 Owner 仍可繼續。SQL 例外後不在該交易繼續查詢，避免將已 aborted 的交易當成有效觀察。

Secret／Proxy／連線等外部例外僅回傳 Exception type、Validation stage，以及存在且格式有效的 HTTP status（100–599）／SQLSTATE（五碼大寫英數）。例如：

```json
{
  "verified": false,
  "stage": "owner_secret_validation",
  "reason_code": "EXTERNAL_ERROR",
  "exception_type": "HTTPError",
  "http_status": 403,
  "blockers": ["Database containment UNKNOWN or unsafe: live read-only validation failed"]
}
```

不輸出 Driver exception message、Secret payload、DSN、Password、Token、SQL 內容或完整 traceback。外部例外中的訊息不會被當作內部固定驗證原因。報告只額外投影 writer 角色名稱，不輸出連線或 Session 原始資料。

Abandon Dry Run、取得 mutex 後的 Apply 重驗、Maintenance Handoff 均沿用同一個 `database_containment()` → `observe()` → `verify()` 路徑。歷史 PASS 不取代當下驗證。

## 回歸測試

使用專案 `scripts/run_tests.sh`、PM 建立的 dev／test／agui-cloud interpreter、本機 PostgreSQL 16.4（Zonky embedded 16.4.0 artifact），以獨立 trust-auth Unix socket 與 fixture roles 執行；沒有使用 Production 憑證。測試工具與暫存檔不納入提交。

最終 11 個回歸檔案：**323 passed、0 failed、3 skipped**；三個 skip 均為既有 legacy-host-grant 案例。DB containment 檔案：**38 passed、0 skipped**。

新增／保留案例涵蓋三個原生角色的實際 catalog、自訂 CREATEROLE／CREATEDB LOGIN、cloudsql 前綴冒名、經 bridge 遞迴取得管理角色的 LOGIN、舊 Generation LOGIN、PUBLIC grants、Sessions／Locks／Prepared Transactions／Markers、具體失敗代碼、多項獨立失敗彙整、HTTP／SQLSTATE 安全投影與敏感訊息遮蔽。Apply／Handoff 測試先加入三個原生管理角色，再驗證安全時通過、後續 LOGIN／Lock 變更仍遭重驗拒絕。第一個 Owner 發生 Driver 例外時，另一個 Owner 的 Marker 診斷仍能回報。

新原生 catalog 測試已在未修改的指定 base `fc7750e` 重現失敗（1 failed），修正後通過。

`scripts/check --base fc7750e52279055a54bdd3091ad819c9b910cbe6`：17 項中 **16 通過，僅既有 no-tmp 失敗**；八個命中均位於未修改的 host-config.yaml、兩份歷史部署報告及歷史 verification artifacts。Ruff 與 code health 通過（0 blocking、0 advisory）。`git diff --check` 與 Abandon CLI `--help` 亦通過。

回歸命令（PATH 須包含本機 initdb／pg_ctl，HERMES_PYTHON 指向上述 test interpreter）：

```bash
scripts/run_tests.sh tests/scripts/test_abandon_database.py tests/scripts/test_abandon_operation.py \
  tests/scripts/test_clean_bootstrap.py tests/scripts/test_recovery_artifact.py \
  tests/scripts/test_unified_deployment.py tests/scripts/test_clean_rollout.py \
  tests/scripts/test_preparation_recovery.py tests/scripts/test_old_credential_override.py \
  tests/scripts/test_legacy_host_grant.py tests/scripts/test_reuse_build.py \
  tests/scripts/test_llm_image_rollout.py -j 3
```

## 尚未驗證的 Production 條件與交接

1. 尚未以修正版本重新驗證 Operation `46551794400` 的完整即時 containment／eligibility；管理者先前驗證的條件亦可能隨時間改變。
2. 尚未獨立核對 Production 三個原生管理身分的上述 catalog 屬性、兩個 Owner 的實際查詢可見性與新診斷輸出。
3. 尚未驗證本次修正後的正式 Apply／Maintenance Handoff／新 Clean Bootstrap；本機測試不能證明 Production IAM、Secret denial 或網路邊界。
4. 唯讀驗證是即時觀察，不是持續 DB 封鎖。須維持 maintenance、停止舊版本管理／部署程序，並避免其他管理身分並行修改角色或執行 reset。不能以修改 Production 系統帳號權限來配合測試。

完成程式審查並使用含本次修正的 checkout 後，由管理者重新執行 Dry Run（本次未執行）：

```bash
.abandon-env/bin/python -m scripts.ci.abandon_operation \
  --config ./deployment-config.json --operation 46551794400
```

沿用原始 Deployment Config、pinned Owner Secrets、已驗證的 Proxy 安裝與管理者認證。exit 0 表示該次全部 eligibility 檢查通過，exit 2 表示拒絕；先審查最新 report 再依既有管理流程決定後續操作，不會自動執行 Apply。
