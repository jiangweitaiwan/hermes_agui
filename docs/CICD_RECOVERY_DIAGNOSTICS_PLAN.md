# CI/CD Recovery Diagnostics 改良計畫

## 1. 背景

Repository：`jiangweitaiwan/hermes_agui`

Base commit：63761e4e9f5e4db3a41e91bd58a601d32ed9e01b

目前 Clean Bootstrap 已經執行至：

```text
CREDENTIAL_RESOURCES_READY
    ↓
Preparation Job
    ↓
RECOVERY_REQUIRED
```

目前部署資訊：

- Operation ID：`46551794400`
- Recovery Run ID：`46728504833`
- Cloud Run Job Execution：`hermes-database-prepare-7dqzb`
- Deployment Mode：`clean-bootstrap`

Cloud Run Job 只輸出：

```text
Credential preparation failed; isolation retained; forward recovery required
```

由於程式捕捉例外後沒有輸出具體原因，無法直接判斷是 PostgreSQL、IAM、Secret Manager、GCS 還是程式邏輯錯誤。

此外，目前 Recovery 綁定原始 Image Manifest，導致容器內程式修正後，可能無法使用新版 Image 繼續既有 Operation。

## 2. 實作目標

1. CI/CD 發生錯誤時，可以直接從 Log 定位失敗的操作與原因。
2. 修正程式後，可以使用新版 Image 繼續既有 Clean Bootstrap Recovery。
3. 保留現有 Deployment Journal、Credential Generation、Receipt 與安全檢查。
4. 避免為了診斷問題反覆手動查詢 GCP 資源。

本次不改變 Clean Bootstrap、Rolling Upgrade 或 Credential Generation 的業務邏輯。

## 3. Part 1：改善錯誤診斷

### 3.1 Credential Preparation Job

主要修改檔案：

```text
examples/copilotkit/server/storage/deployment-credentials.ts
```

目前 `.catch()` 隱藏了原始例外。

改為輸出結構化錯誤資訊，至少包含：

| 欄位 | 說明 |
|---|---|
| event | 固定事件名稱 |
| stage | 失敗的執行階段 |
| logicalRole | 涉及的 Logical Role，如適用 |
| errorType | 例外類型 |
| errorCode | PostgreSQL、Node.js 或內部錯誤代碼 |
| httpStatus | Google API HTTP Status |
| reason | 經安全處理的具體錯誤原因 |
| recoveryRequired | 是否需要 Recovery |

範例：

```json
{
  "event": "credential_preparation_failed",
  "stage": "prepare_login",
  "logicalRole": "hermes_host",
  "errorType": "DatabaseError",
  "errorCode": "42501",
  "httpStatus": null,
  "reason": "Insufficient PostgreSQL privilege",
  "recoveryRequired": true
}
```

上述為示意，並非目前已確認的錯誤原因。

### 3.2 加入 Stage Logging

在既有關鍵操作前更新 Stage，不重新拆分或重構函式。

至少涵蓋：

```text
validate_request
google_auth
validate_database_url
postgres_connect
advisory_lock
receipt_read
validate_old_credentials
receipt_write
isolate_generation
secret_read
prepare_login
secret_add_version
verify_new_login
completed
```

涉及個別 Role 的操作，應同時記錄 Logical Role。

例如：

```json
{
  "event": "credential_preparation_progress",
  "stage": "prepare_login",
  "logicalRole": "hermes_host"
}
```

確保 JSON Parse、Schema Validation、Google API、PostgreSQL Connection 等例外均能進入錯誤處理。

對於程式主動拋出的錯誤，例如 Receipt 不一致、DSN 驗證失敗，應提供明確且安全的 reason 或內部錯誤代碼，避免只輸出 `Error`。

### 3.3 敏感資訊保護

Log 不得包含：

- Database Password
- 完整 Database URL / DSN
- Secret Payload
- Access Token / Identity Token
- Authorization Header
- 完整 HTTP Request 或 Response
- 可能包含憑證的 SQL Parameters

不得直接使用 `console.error(error)` 輸出完整例外物件。

優先使用安全欄位及已知錯誤代碼；對未知例外使用安全摘要。

不需要引入新的 Logging Framework。

### 3.4 檢查其他部署階段

檢查現有 Clean Bootstrap 路徑上的錯誤處理，特別是：

- Credential Preparation
- Database Reset
- Database Migration
- Release Bootstrap
- Candidate Deployment
- Compatibility Verification

如果存在捕捉例外後只輸出通用錯誤訊息的情況，使用相同原則補充診斷資訊。

只修改實際存在診斷不足的地方，不進行全專案 Logging 重構。

### 3.5 CI/CD Report

修改相關 Python CI/CD 程式，使 Cloud Run Job 失敗時，Report 至少包含：

- 失敗階段
- Job Name
- Execution Name
- 可安全取得的錯誤代碼與摘要
- Cloud Logging 查詢指令

若現有 CI/CD Service Account 已具備讀取 Log 的權限，可以擷取對應 Execution 的結構化錯誤摘要。

若無權限讀取 Log，不應讓原本的錯誤被新的 Logging 錯誤覆蓋，也不需要為此新增 Service Account。

保留既有 Report 格式，僅補充必要欄位。

## 4. Part 2：允許 Recovery 使用修正後的 Image

### 4.1 現有問題

目前 Recovery 使用原始 Operation 的 Manifest。

當容器內的程式存在 Bug 時：

```text
Operation failed
    ↓
修改程式
    ↓
Build 新 Image
    ↓
Recovery 拒絕不同的 Manifest
```

這會導致既有 Operation 無法正常進行 Forward Recovery。

### 4.2 修改原則

將以下兩種資訊區分：

**Operation Identity：**

- Operation ID
- Credential Generation
- Deployment Target
- Deployment Configuration Hash
- Deployment Journal
- Credential Receipt

**Execution Artifact：**

- Source Run ID
- Source Commit
- Host Image Digest
- Runtime Image Digest
- Release Manifest

Recovery 必須保留 Operation Identity，但允許在明確授權及驗證後更新 Execution Artifact。

不允許透過更新 Image 建立新的 Credential Generation 或重新開始 Clean Bootstrap。

### 4.3 沿用現有 Workflow Inputs

優先沿用：

```text
deployment_mode
source_run_id
recovery_operation
confirm_reset
deploy
```

不新增另一套 Recovery Workflow。

調整語意：

| Input | 用途 |
|---|---|
| recovery_operation | 指定既有 Operation |
| source_run_id | 指定本次 Recovery 使用的 Build Manifest |
| confirm_reset | 確認 Recovery 操作 |
| deployment_mode | 維持 clean-bootstrap |
| deploy | 明確執行部署 |

若未指定新的 `source_run_id`，維持原本使用原始 Manifest 的行為。

若指定新的 `source_run_id`，則視為要求使用新版 Artifact 進行 Recovery，必須通過現有授權流程及下列驗證。

### 4.4 Recovery Artifact 驗證

新版 Manifest 必須：

1. 來自相同 Repository 的可信 Build Workflow。
2. 通過既有必要 CI Gates。
3. 符合既有 Image Digest、Manifest 與來源驗證。
4. Deployment Target 與原始 Operation 相同。
5. Deployment Configuration Hash 與原始 Operation 相同。
6. 與目前 Recovery Phase、Credential Receipt、Journal 格式及已執行的資料庫操作相容。

不得直接移除原始 Manifest 驗證來達成此功能。

本次優先支援尚未進入 `DESTRUCTIVE_BOUNDARY` 的 Recovery Artifact 更新，涵蓋目前 Credential Preparation 失敗的情境。

已進入破壞性資料庫操作的 Recovery，若無法證明新版 Artifact 相容，應繼續拒絕更新。

不需要建立通用的跨版本 Recovery Compatibility Framework。

### 4.5 Deployment Journal

保留原始 Operation 與原始 Manifest 資訊。

Artifact 更新時，使用現有 Journal 寫入及併發控制機制，記錄：

- Original Source Run ID
- Previous Image Digests
- New Source Run ID
- New Image Digests
- Recovery Run ID
- Updated Timestamp

後續 Recovery 應使用已核准的有效 Manifest，並確保再次失敗後仍能繼續 Recovery。

不要刪除或重建 Journal。

### 4.6 確保 Job 使用新版 Image

僅下載新版 Manifest 不代表 Cloud Run Job 已經使用新版 Image。

確認執行 Preparation Job 前：

- Job 已使用核准的新版 Image Digest。
- 原本的 Service Account、Secret Mount、Cloud SQL Connection 等設定仍然保留。
- Job 實際執行的 Image 與 Report 記錄一致。

避免 Recovery 仍然執行舊版程式。

## 5. Part 3：測試

沿用既有測試架構，僅補充本次修改所需的關鍵測試。

| 測試 | 預期結果 |
|---|---|
| PostgreSQL Error | 輸出 Stage 與 Error Code |
| Google API Error | 輸出 Stage 與 HTTP Status |
| Request Validation Error | 輸出明確的驗證失敗原因 |
| Sensitive Error Payload | Log 不洩漏憑證 |
| Original Image Recovery | 原有行為不受影響 |
| Authorized New Image Recovery | 可使用新版 Manifest |
| Invalid Manifest Recovery | 拒絕執行 |
| Recovery Target Mismatch | 拒絕執行 |
| Recovery Artifact Update | Operation ID 與 Credential Generation 不變 |
| Recovery After Artifact Update | 再次失敗後仍可繼續 Recovery |
| Incompatible Destructive Recovery | 拒絕更新 Artifact |

不需要重新設計測試架構，不需要額外建立 GCP Staging Environment。

Codex 不需要實際部署 GCP。

## 6. 修改範圍

優先檢查：

```text
examples/copilotkit/server/storage/deployment-credentials.ts

scripts/ci/generation_credentials.py
scripts/ci/clean_rollout.py
scripts/ci/clean_bootstrap.py
scripts/ci/llm_rollout.py

.github/workflows/llm-images.yml
```

以及上述程式直接依賴的 Manifest、Journal、Report 和測試模組。

實際修改範圍以 Repository 現有實作為準，不要求每個檔案都必須修改。

## 7. 不在本次實作範圍

- 不重新設計 CI/CD 架構。
- 不重新設計 Credential Generation。
- 不新增資料庫 Schema，除非有無法避免的必要性。
- 不新增 Service Account。
- 不新增 Cloud Run Service 或 Job。
- 不新增 Scheduler。
- 不新增 Logging Framework。
- 不修改 Graph Memory 或 Agent 業務邏輯。
- 不放寬現有安全檢查。
- 不刪除既有 Deployment Journal。
- 不自動執行新的 Clean Bootstrap。
- 不實際操作 GCP Production Environment。

## 8. 實作完成後的預期操作

首先 Build 新版 Image，取得新的 Build Run ID。

然後使用現有 Workflow 執行 Deploy-only Recovery：

```text
deployment_mode: clean-bootstrap

source_run_id: <新的 Build Run ID>

recovery_operation: 46551794400

confirm_reset: RECOVER 46551794400 copilotkit-agui/hermes

deploy: true
```

預期繼續原本的 Operation，而不是建立新的 Operation。

如果 Credential Preparation 再次失敗，Cloud Run Log 應直接提供具體 Stage、Error Code 與安全錯誤摘要，供後續 Debug。

## 9. 交付要求

完成程式修改及必要測試後，產出：

```text
docs/CICD_RECOVERY_DIAGNOSTICS_REPORT.md
```

報告包含：

1. 實際修改的檔案。
2. 原始問題與修正方式。
3. 新版結構化錯誤 Log 範例。
4. Recovery Manifest 更新機制。
5. 測試結果。
6. 實際 Build 與 Deploy-only Recovery 操作步驟。
7. 尚未解決的問題及安全限制。

特別確認目前 Operation `46551794400` 是否可以使用新版 Image 繼續 Recovery，以及是否需要額外的手動設定。

本次以最小可行修改為原則，優先完成錯誤診斷及既有 Operation 的 Forward Recovery，不進行無關重構。