# CI/CD 錯誤診斷與部署重試改良計畫

## 1. 專案背景

Repository：

[https://github.com/jiangweitaiwan/hermes_agui.git](https://github.com/jiangweitaiwan/hermes_agui.git)

Base Commit：

`63761e4e9f5e4db3a41e91bd58a601d32ed9e01b`

目前 Clean Bootstrap 已執行至：

```
CREDENTIAL_RESOURCES_READY
    ↓
Credential Preparation Job
    ↓
RECOVERY_REQUIRED
```

目前部署資訊：

- GCP Project：`copilotkit-agui`
- Region：`asia-east1`
- Database：`hermes`
- Operation ID：`46551794400`
- Recovery Run ID：`46728504833`
- Failed Execution：`hermes-database-prepare-7dqzb`

Cloud Run Job 只輸出以下錯誤：

```
Credential preparation failed;
isolation retained;
forward recovery required
```

目前存在三個問題：

1. 程式隱藏原始例外，導致部署失敗後難以定位原因。
2. 修改程式並重新 Build Image 後，原有 Recovery Manifest 鎖定機制不允許使用新版 Image。
3. 如果每次部署失敗都建立新的 Operation，可能累積大量未使用的 Service Accounts、Secrets、IAM Bindings 及 PostgreSQL Roles。

## 2. 實作目標

本次修改只包含三個部分：

- Part 1：改善 CI/CD 錯誤診斷。
- Part 2：簡化 Deploy 重試流程。
- Part 3：安全清理廢棄 Operation 及其資源。

基本原則：

- 環境設定錯誤：修正環境後，沿用原始 Image 與 Operation，重新執行 Deploy。
- 程式碼錯誤：安全終止舊 Operation，重新 Build Image，再建立新的 Operation。
- 每次 Deploy 重試重新執行可安全重複的環境檢查。
- 相同 Operation 重試不得累積新的 Generation 資源。
- 不支援跨 Image Recovery。
- 不重新設計現有 CI/CD 架構。

---

## 3. Part 1：改善 CI/CD 錯誤診斷

### 3.1 Credential Preparation Job

主要修改檔案：

```
examples/copilotkit/server/storage/deployment-credentials.ts
```

目前程式捕捉例外後，只輸出通用錯誤訊息。

改為輸出結構化 Error Log，至少包含：

| 欄位               | 說明                         |
| ---------------- | -------------------------- |
| event            | 固定事件名稱                     |
| stage            | 發生錯誤的執行階段                  |
| logicalRole      | 涉及的 Logical Role，如適用       |
| errorType        | 例外類型                       |
| errorCode        | PostgreSQL、Node.js 或內部錯誤代碼 |
| httpStatus       | HTTP Status，如適用            |
| reason           | 安全且具體的錯誤原因                 |
| recoveryRequired | 是否需要 Recovery              |

範例：

```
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

上述為預期格式範例，不代表目前已確認的錯誤原因。

### 3.2 Stage Logging

在既有關鍵操作前記錄 Stage。

至少涵蓋：

```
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

涉及個別 Logical Role 時，同時記錄 Role 名稱。

例如：

```
{
  "event": "credential_preparation_progress",
  "stage": "prepare_login",
  "logicalRole": "hermes_host"
}
```

要求：

- 不重新拆分既有函式。
- 不修改原本的 Credential Preparation 業務邏輯。
- 確保 JSON Parse、Schema Validation、PostgreSQL Connection 及 Google API 例外均可被捕捉。
- 對於程式主動拋出的錯誤，提供明確的內部錯誤代碼或安全摘要。
- 不讓後續資源釋放或 Logging 錯誤覆蓋原始錯誤。

### 3.3 敏感資訊保護

Log 不得包含：

- Database Password。
- 完整 Database URL 或 DSN。
- Secret Payload。
- Access Token 或 Identity Token。
- Authorization Header。
- 完整 HTTP Request 或 Response。
- 包含憑證的 SQL Parameters。

不得直接輸出完整 Exception Object。

優先使用已知安全欄位、錯誤代碼及明確定義的錯誤摘要。

不引入新的 Logging Framework。

### 3.4 改善其他部署階段的錯誤輸出

檢查 Clean Bootstrap 相關程式，特別是：

- Credential Preparation。
- Database Reset。
- Database Migration。
- Release Bootstrap。
- Candidate Deployment。
- Compatibility Verification。

如果存在隱藏原始錯誤、只輸出通用訊息的情況，使用相同原則補充診斷資訊。

只修改實際存在診斷不足的地方，不進行全專案 Logging 重構。

### 3.5 改善 CI/CD Report

Cloud Run Job 執行失敗時，CI/CD Report 至少應包含：

```
{
  "failure": {
    "stage": "credential_preparation",
    "job": "hermes-database-prepare",
    "execution": "hermes-database-prepare-xxxxx",
    "errorCode": null,
    "reason": "Preparation Job failed",
    "logQuery": "..."
  }
}
```

若現有 CI/CD Service Account 已具備 Cloud Logging 讀取權限，可以擷取該 Execution 的結構化錯誤摘要。

若沒有讀取權限：

- 保留原始錯誤。
- 提供可直接執行的 Cloud Logging 查詢指令。
- 不因為無法讀取 Log 而產生新的部署失敗。
- 不為此新增 Service Account。

沿用現有 Report 格式，只補充必要欄位。

---

## 4. Part 2：簡化 Deploy 重試流程

### 4.1 設計原則

保留現有 Manifest 鎖定機制。

不支援跨 Image Recovery，不實作 Recovery Artifact 更新機制。

部署失敗後，依照錯誤類型採取不同處理方式。

| 失敗原因            | Image    | Operation           |
| --------------- | -------- | ------------------- |
| IAM 權限錯誤        | 沿用       | 沿用                  |
| GCP 環境設定錯誤      | 沿用       | 沿用                  |
| PostgreSQL 權限錯誤 | 沿用       | 沿用                  |
| Secret 設定錯誤     | 沿用       | 沿用                  |
| 程式碼錯誤           | 重新 Build | 安全終止舊 Operation 後新建 |

如果環境修正涉及 Deployment Configuration Hash 改變，仍須遵守現有 Recovery 驗證，不得直接跳過 Hash 檢查。

### 4.2 環境設定錯誤：重新 Deploy

修正環境設定後，使用現有 Deploy-only Recovery 流程。

沿用：

- Operation ID。
- Credential Generation。
- Image Manifest。
- Deployment Journal。
- Credential Receipt。

每次重新 Deploy 時，重新執行可安全重複的檢查，包括：

- Deployment Configuration Validation。
- GCP Resource Validation。
- IAM Validation。
- Broker Validation。
- Database Connectivity Validation。
- Secret Validation。

不要求從上一次失敗的單一程式指令繼續執行。

允許重新執行完整的 Deploy 檢查流程，但已完成且不可安全重複的操作，仍須根據 Journal 狀態處理。

不得無條件重新執行 Database Reset、Credential Isolation 等具有副作用的操作。

### 4.3 Generation 資源重用

檢查現有：

```
scripts/ci/generation_credentials.py
```

保留確定性的 Generation 資源命名方式。

相同 Operation 重跑時，應重用：

- Generation Service Account。
- Generation Secrets。
- 已存在且有效的 Secret Versions。
- Generation IAM Bindings。
- PostgreSQL Generation Login Roles。
- Credential Receipt。

預期行為：

```
第一次 Deploy
    ↓
建立 Generation Resources
    ↓
Credential Preparation 失敗
    ↓
修正環境
    ↓
第二次 Deploy
    ↓
重新檢查環境
    ↓
重用 Generation Resources
    ↓
繼續執行部署
```

不得因為重複執行 Deploy，而無條件建立新的 Service Account、Secret 或 Secret Version。

若資源只建立了一部分，應沿用現有建立或採用既有資源的機制，補齊缺少的部分。

若發現既有資源與預期不一致，應停止並輸出具體原因，不得直接覆蓋。

### 4.4 程式碼錯誤：重新 Build 與 Deploy

如果需要修改容器內程式：

```
Deploy 失敗
    ↓
修正程式碼
    ↓
Build 新 Image
    ↓
安全終止舊 Operation
    ↓
建立新的 Operation
    ↓
重新執行 Clean Bootstrap
```

新 Operation 使用新的 Image Manifest。

不修改舊 Operation 的 Manifest。

舊 Operation 的終止與資源處理，依照 Part 3 執行。

若舊 Operation 無法安全終止，應拒絕建立新的 Operation，並輸出具體原因。

### 4.5 Workflow

優先沿用現有 GitHub Actions Workflow：

```
.github/workflows/llm-images.yml
```

沿用現有 Inputs：

```
deployment_mode
source_run_id
recovery_operation
confirm_reset
deploy
```

不新增另一套 Deploy Workflow。

不新增跨 Image Recovery 專用參數。

保留原有：

- Deployment Approval。
- Reset Confirmation。
- Recovery Confirmation。
- Manifest Verification。
- Deployment Journal Lock。
- Destructive Boundary Protection。

---

## 5. Part 3：廢棄 Operation 與資源清理

### 5.1 背景

目前每個 Credential Generation 可能建立：

| 資源                     | 每個 Generation 的數量 |
| ---------------------- | ----------------- |
| Service Account        | 1                 |
| Secrets                | 6                 |
| Secret Versions        | 視執行進度而定           |
| IAM Bindings           | 多筆                |
| PostgreSQL Login Roles | 最多 6              |
| Credential Receipt     | 1                 |

如果每次程式碼修改後都建立新的 Operation，且未處理舊 Operation，將可能累積大量廢棄資源。

因此需要簡單的 Operation 終止及清理機制。

### 5.2 實作方式

首先檢查 Repository 是否已有：

- Operation Abandon。
- Generation Cleanup。
- Credential Revocation。
- Resource Retirement。

優先重用現有功能。

若沒有適合的功能，新增一個簡單的手動 Cleanup Script。

建議位置：

```
scripts/ci/cleanup_generation.py
```

實際檔案名稱及位置由 Codex 根據既有程式結構決定。

建議操作介面：

```
python -m scripts.ci.cleanup_generation \
  --operation 46551794400
```

預設只檢查並列出待處理資源，不進行刪除。

明確確認後才執行：

```
python -m scripts.ci.cleanup_generation \
  --operation 46551794400 \
  --apply
```

以上為建議介面，優先沿用既有 CLI 設計。

### 5.3 清理前置檢查

執行清理前，必須確認：

1. Operation 尚未成為有效部署。
2. 沒有正在執行的 Deployment 或相關 Job。
3. 待清理資源不屬於其他 Operation。
4. 待清理資源未被有效部署使用。
5. Cloud Run Service、Revision、Job 不再引用待清理資源，或已透過安全程序解除引用。
6. PostgreSQL Roles 不存在使用中的連線或未處理的依賴。
7. 不會刪除下一次 Clean Bootstrap 所需的管理員憑證。
8. 尚未進入不可安全終止的破壞性操作，或現有程式已具備安全終止程序。

特別注意：

Credential Preparation 可能已經將舊 PostgreSQL Login 設為 NOLOGIN，即使尚未進入 Database Reset，也不能直接假設 Operation 可以安全終止。

必須確認下一次 Clean Bootstrap 仍然具備必要的資料庫管理與憑證準備能力。

若無法確認安全性，停止清理並輸出原因。

### 5.4 清理範圍

| 資源                                | 處理方式                |
| --------------------------------- | ------------------- |
| Generation Service Account        | 確認未使用後刪除            |
| Generation Secrets                | 確認未引用後刪除            |
| Generation Secret Versions        | 隨所屬 Secret 安全處理     |
| Generation IAM Bindings           | 移除該 Generation 專屬權限 |
| PostgreSQL Generation Login Roles | 確認無依賴後刪除            |
| Cloud Run Job 的 Generation 專屬設定   | 安全解除或替換引用           |
| Credential Receipt                | 保留                  |
| Deployment Journal                | 保留                  |
| Shared Service Accounts           | 不刪除                 |
| Shared Secrets                    | 不刪除                 |
| Logical PostgreSQL Roles          | 不刪除                 |
| Database Owner Roles              | 不刪除                 |

只處理指定 Operation 所擁有的資源。

不得僅根據資源名稱前綴進行批次刪除。

資源歸屬應根據既有 Journal、Receipt、Generation ID 及相關資源資訊確認。

### 5.5 Operation 終止

安全終止及清理完成後：

- 使用既有 Journal 機制記錄 Operation 已終止。
- 保留原始 Operation ID。
- 保留原始 Image Manifest。
- 保留失敗原因及歷史紀錄。
- 記錄已清理及尚未清理的資源。
- 允許下一次 Clean Bootstrap 建立新的 Operation。

優先沿用現有 Operation 終止狀態。

若沒有適當狀態，可新增最小必要的終止狀態，例如 `ABANDONED`。

不得直接刪除 Deployment Journal 或清空 active/pending 狀態來繞過 Recovery。

若清理中途失敗，應保留可再次執行清理的狀態，不得將未完成的清理標記為成功。

### 5.6 Maintenance 狀態

若舊 Operation 已進入 Maintenance：

- 保留必要的 Maintenance 狀態。
- 不自動恢復可能已失效的舊服務。
- 不自動恢復 Queue 或 Scheduler。
- 下一個 Clean Bootstrap Operation 應能安全接續部署。
- 新部署成功後，再依照原有流程恢復服務。

本次不實作通用的跨版本 Recovery Framework。

### 5.7 不實作自動資源回收服務

本次不新增：

- Garbage Collector Service。
- Cleanup Cloud Run Job。
- Cleanup Scheduler。
- 自動定期資源掃描。
- 自動刪除歷史 Generation 的背景程序。

使用手動 Cleanup Script 即可。

---

## 6. 預期部署流程

### 6.1 正常部署

```
Build Image
    ↓
Deploy
    ↓
Preflight
    ↓
Credential Preparation
    ↓
Database Reset / Migration
    ↓
Release Bootstrap
    ↓
Cloud Run Rollout
    ↓
Deployment Success
```

### 6.2 環境設定錯誤

```
Deploy Failed
    ↓
讀取 Error Log
    ↓
修正 GCP / IAM / DB 設定
    ↓
Deploy-only Recovery
    ↓
重新執行環境檢查
    ↓
重用原始 Generation Resources
    ↓
繼續部署
```

### 6.3 程式碼錯誤

```
Deploy Failed
    ↓
讀取 Error Log
    ↓
修正程式碼
    ↓
Build New Image
    ↓
檢查舊 Operation 是否可安全終止
    ↓
清理廢棄 Generation Resources
    ↓
終止舊 Operation
    ↓
建立新的 Clean Bootstrap Operation
    ↓
Deploy
```

---

## 7. 測試要求

沿用現有測試架構，只補充本次修改涉及的關鍵測試。

### 7.1 錯誤診斷

| 測試                          | 預期結果                   |
| --------------------------- | ---------------------- |
| PostgreSQL Error            | 輸出 Stage 與 Error Code  |
| Google API Error            | 輸出 Stage 與 HTTP Status |
| Request Validation Error    | 輸出明確錯誤摘要               |
| Sensitive Error Payload     | 不洩漏密碼、Token 或 DSN      |
| Cloud Logging Access Denied | 不覆蓋原始部署錯誤              |

### 7.2 Deploy 重試

| 測試                    | 預期結果                     |
| --------------------- | ------------------------ |
| 相同 Operation 重試       | 不建立新的 Generation SA      |
| 相同 Operation 重試       | 不建立新的 Generation Secrets |
| 已存在有效 Secret Version  | 重用既有 Version             |
| 部分資源已建立               | 安全補齊缺少的資源                |
| Deploy 重試             | 重新執行環境檢查                 |
| 已完成的破壞性操作             | 不無條件重複執行                 |
| Recovery Manifest 不一致 | 維持原有拒絕機制                 |

### 7.3 Operation Cleanup

| 測試                                 | 預期結果                   |
| ---------------------------------- | ---------------------- |
| Cleanup Dry Run                    | 只列出資源，不刪除              |
| Cleanup Failed Operation           | 清理指定 Generation 的未使用資源 |
| Cleanup Active Generation          | 拒絕刪除                   |
| Cleanup Referenced Resource        | 拒絕刪除                   |
| Cleanup Interrupted                | 可安全再次執行                |
| Cleanup After Credential Isolation | 驗證後續 Bootstrap 能力      |
| Unsafe Destructive Operation       | 拒絕終止                   |
| New Operation After Cleanup        | 可以重新執行 Clean Bootstrap |

不需要建立新的測試框架。

不需要建立 GCP Staging Environment。

Codex 不需要實際部署或刪除 GCP Production 資源。

---

## 8. 預期修改範圍

優先檢查：

```
examples/copilotkit/server/storage/
  deployment-credentials.ts

scripts/ci/
  generation_credentials.py
  clean_rollout.py
  clean_bootstrap.py
  llm_rollout.py

.github/workflows/
  llm-images.yml
```

以及上述程式直接依賴的：

- Deployment Journal 模組。
- Deployment Report 模組。
- Credential Management 模組。
- 現有測試。

若缺少 Cleanup 功能，可新增一個簡單的 Cleanup Script。

實際修改範圍以 Repository 現有實作為準，不要求每個列出的檔案都必須修改。

---

## 9. 不在本次實作範圍

- 不重新設計 CI/CD Pipeline。
- 不重新設計 Clean Bootstrap。
- 不重新設計 Rolling Upgrade。
- 不重新設計 Credential Generation。
- 不支援跨 Image Recovery。
- 不新增 Recovery Compatibility Framework。
- 不新增 Logging Framework。
- 不新增 Service Account。
- 不新增 Cloud Run Service 或 Job。
- 不新增 Scheduler。
- 不新增自動 Garbage Collector。
- 不新增不必要的資料庫 Schema。
- 不修改 Graph Memory 或 Agent 業務邏輯。
- 不放寬現有安全檢查。
- 不刪除 Deployment Journal。
- 不進行無關程式重構。
- 不實際操作 GCP Production Environment。

---

## 10. 目前失敗 Operation 的後續處理

目前 Operation：

```
46551794400
```

最後已知狀態：

```
CREDENTIAL_RESOURCES_READY
RECOVERY_REQUIRED
```

由於本次需要修改容器內的 TypeScript 程式，實作完成後需要重新 Build Runtime Image。

Codex 應根據目前程式確認並提供以下操作步驟：

1. Build 新版 Image。
2. 對 Operation `46551794400` 執行 Cleanup Dry Run。
3. 確認舊帳號隔離狀態、資源引用及下一次 Bootstrap 所需的憑證。
4. 若可安全終止，執行 Cleanup 並終止舊 Operation。
5. 使用新版 Image 建立新的 Clean Bootstrap Operation。
6. 執行 Deploy。
7. 若再次失敗，根據新版結構化 Log 定位問題。
8. 若只是環境設定問題，修正後沿用新的 Operation 及 Image 執行 Deploy-only Recovery。

若目前 Operation 無法安全終止，Codex 應在報告中提供最小必要的手動修復步驟，不得直接繞過 Journal 或安全驗證。

---

## 11. 交付要求

完成實作及必要測試後，產出：

```
docs/CICD_RECOVERY_DIAGNOSTICS_REPORT.md
```

報告至少包含：

1. 實際修改的檔案。
2. 原始問題與修正方式。
3. 新版 Error Log 範例。
4. Deploy-only Recovery 操作方式。
5. Generation 資源重用機制。
6. Cleanup Script 使用方式。
7. Cleanup 安全檢查及限制。
8. 測試結果。
9. 目前 Operation `46551794400` 的後續處理步驟。
10. 尚未解決的問題。

特別確認：

- 是否可以安全終止目前 Operation。
- 是否需要手動調整 Cloud Run Job 的資源引用。
- 是否需要額外的 IAM 權限。
- 是否可以使用新版 Image 建立新的 Clean Bootstrap Operation。
- 相同 Operation 重試是否會累積廢棄資源。

---

## 12. 最終驗收標準

本次實作完成後，應達成：

1. CI/CD 失敗時，可以直接從 Log 判斷失敗階段及具體原因。
2. 修正環境設定後，可以沿用原始 Image 重新 Deploy。
3. 相同 Operation 重複 Deploy 不會累積新的 Generation 資源。
4. 修改程式碼後，可以安全終止舊 Operation，使用新版 Image 重新部署。
5. 廢棄 Generation 資源可以透過簡單的手動程序清理。
6. 現有 Manifest 驗證及 Recovery 安全機制不受影響。
7. 不增加不必要的 GCP 基礎設施或部署架構複雜度。

以最小可行修改為原則，優先讓 Clean Bootstrap CI/CD 跑通，不過度設計。