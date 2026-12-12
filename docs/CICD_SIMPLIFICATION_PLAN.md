# Hermes AG-UI — CI/CD Simplification & Codex Managed Deployment MVP

## 1. 專案背景

Repository：https://github.com/jiangweitaiwan/hermes_agui.git

目前專案透過 GitHub Actions 執行 Test、Build、Deploy，並具有完整的 Clean Bootstrap、Forward Recovery、Deployment Journal、Operation Handoff、Credential Generation 與 Identity Broker 機制。

由於後續開發與 GCP 部署將主要由 Codex 操作，原有自動部署架構已造成不必要的維護成本。

本次重構將部署流程改為：

**Lightweight CI + Codex Managed Deployment**

先建立一條獨立、最小、可實際運作的部署路徑，確認成功後，再移除原有 CI/CD 部署基礎設施及相應測試。

---

## 2. 重構目標

1. GitHub Actions 只負責基本程式品質檢查。
2. Codex 可以不依賴 GitHub Actions，直接完成 GCP 部署。
3. 重用既有 Build、Migration、Test 與部署能力。
4. 移除舊 Recovery State Machine 與相關基礎設施。
5. 建立並持續維護 `docs/CODEX_DEPLOYMENT.md`。
6. 後續功能開發主要維護應用程式、測試與必要部署文件，不再維護大型 CI/CD Framework。
7. 保留正式環境資料、Graph Memory、Bot 設定、LLM Registry 與既有運行能力。

### 2.1 非目標

本次 MVP 不實作：

- 新的 CI/CD Framework。
- 新的 Deployment State Machine。
- 自動 Forward Recovery。
- 自動化 Credential Rotation。
- 新的 Deployment Journal。
- 新的 Identity Broker。
- 跨環境部署管理平台。
- Terraform 或 Kubernetes 遷移。
- 自動化 Canary Deployment Framework。
- 無人值守的正式資料庫重建流程。

優先使用 GCP 原生能力、既有工具及簡單腳本。

---

## 3. 目標架構

```text
Developer / Codex
        |
        | Push
        v
GitHub Repository
        |
        v
GitHub Actions
  - Basic Tests
  - Typecheck
  - Build Validation
  - Migration Validation

================================

User authorizes deployment
        |
        v
Codex
        |
        | Reads CODEX_DEPLOYMENT.md
        |
        +--> Test
        +--> Preflight
        +--> Cloud Build
        +--> Database Migration (if required)
        +--> Cloud Run Deployment
        +--> Smoke Test
        +--> Deployment Report
```

GitHub Actions 與 GCP 部署完全解耦。

GitHub Actions 不需要正式環境的 GCP Credentials、OIDC Token、Deployment Secrets 或部署權限。

---

## 4. 目標檔案結構

以下為建議結構，Codex 應優先重用現有實作，不必為了符合目錄結構而大量搬移程式。

```text
.github/
  workflows/
    ci.yml
    acceptance.yml

scripts/
  test.sh
  acceptance.sh

  deploy/
    preflight.sh
    build.sh
    migrate.sh
    deploy.sh
    smoke.sh

deploy/
  gcp/
    cloudbuild.llm-images.yaml
    deployment.config.example.json
    ...existing runtime configs...

docs/
  CODEX_DEPLOYMENT.md
  CICD_SIMPLIFICATION_PLAN.md
  CICD_SIMPLIFICATION_REPORT.md
```

設計原則：

- 腳本只封裝穩定、重複執行的操作。
- 簡單的 `gcloud` 操作可以直接記載於部署文件。
- 不需要為每個部署步驟新增 Python Module 或抽象介面。
- 不需要新增統一的 Deployment CLI Framework。
- 不需要為每個錯誤設計 Recovery State。
- Rollback 可先以 Runbook 記載，不強制新增 `rollback.sh`。

---

# Part 1 — 建立獨立的 Codex 部署路徑

## 5. Phase 1：建立新部署流程

### 5.1 保留現有 CI/CD

此階段不得先刪除原有部署程式或 GCP 資源。

新部署路徑必須：

- 不依賴 GitHub Actions 執行結果之外的部署產物。
- 不依賴 GitHub Run ID。
- 不依賴舊 Release Manifest。
- 不依賴 Recovery Operation。
- 不讀寫舊 Deployment Journal 作為流程控制。
- 不依賴 Identity Broker 建立每次部署專用的 Service Account。
- 不要求每次部署重新建立 DB Credentials。

但若舊部署仍處於 maintenance、pending 或 isolation 狀態，必須先確認並解除其實際影響，才能開始新部署。

不可單純忽略舊 Operation 狀態，直接對正式環境進行寫入。

### 5.2 盤點既有 GCP 狀態

Codex 首先以唯讀方式檢查：

- Cloud Run Services。
- Cloud Run Jobs。
- 各服務目前使用的 Image Digest。
- Cloud SQL Instance、Database、Schema 與 Migration Ledger。
- Secret Manager 的 Secret Reference 與版本。
- Runtime Config。
- Service Accounts 與必要 IAM Binding。
- Cloud Tasks Queues。
- Cloud Scheduler。
- Artifact Registry。
- 舊 Deployment Journal。
- 舊部署留下的 maintenance、paused queues、停用 DB Roles 或撤銷的權限。

使用實際 GCP 狀態作為依據，不可只依賴舊部署報告。

確認目前專案的實際部署拓撲與現有設定後，將必要資訊寫入 `CODEX_DEPLOYMENT.md`。

不得將 Secret Value、Token、DB Password 或包含密碼的 URL 寫入文件。

---

## 6. 最小部署流程

### Step 1：Test

執行應用程式測試。

重用現有：

```text
scripts/run_tests.sh
scripts/ci/llm_offline_ci.sh
scripts/ci/llm_acceptance.sh
```

逐步將測試入口從舊 CI/CD 解耦。

最低要求：

- Python Tests。
- Node Tests。
- TypeScript Typecheck。
- Frontend Build。
- Migration Integrity。
- 核心 PostgreSQL Tests。
- Graph Memory 與 LLM Registry Contracts。

測試失敗不得開始正式部署。

若採用既有 GitHub CI 結果，必須確認測試通過的 Commit 與實際部署 Commit 一致。

### Step 2：Preflight

確認：

- GCP Project 與 Region。
- Git Commit SHA。
- Working Tree / Build Source。
- 目標 Cloud Run Services 與 Jobs。
- 現有 Image Digest。
- 必要 Secret Reference。
- 是否存在 Pending Migration。
- 是否有其他部署正在進行。
- 舊 CI/CD 是否仍控制正式環境。

輸出簡單的檢查結果。

Preflight 只做必要檢查，不建立新的 IAM Policy Verification Framework。

不需要逐項呼叫 Policy Troubleshooter。

必要權限應以實際操作能力或最小的非破壞性檢查確認。

### Step 3：Build Image

優先重用：

```text
deploy/gcp/cloudbuild.llm-images.yaml
Dockerfile.agui
examples/copilotkit/Dockerfile
scripts/ci/source_identity.py
```

由 Codex 直接調用 Cloud Build。

維持現有 Host / Runtime Image 分工：

```text
hermes-host
hermes-runtime
```

使用同一個 Git Commit 作為 Build Source。

應使用 tracked source archive 或其他等效方式，避免將本機 Secrets、Credential Files 與未追蹤檔案上傳至 Cloud Build。

Build 完成後取得 Artifact Registry 的 Image Digest。

正式部署使用：

```text
image@sha256:...
```

不依賴 GitHub Artifact Download、Source Run ID 或舊 Release Manifest。

若 Image 已存在，且能確認對應正確的 Git Commit，可直接使用，不必重建。

不另外實作 Image Reuse Management Framework。

### Step 4：Database Migration

以保留既有資料為預設。

重用 Host 與 Runtime 現有 Migration Entry Points：

```text
hermes_agui.storage.migrate
examples/copilotkit/server/storage/migrate-cli.ts
```

以及必要的：

```text
scripts/ci/migration_gate.py
deploy/gcp/database-grants.sql
deploy/gcp/event-driven-grants.sql
```

其他 Grant Scripts 依實際功能保留。

Migration 原則：

- 無 Schema 變更時，不執行不必要的 Migration。
- 有 Schema 變更時，先驗證 Migration Integrity。
- 使用適當的 Schema Owner 或 Migration Identity。
- 正式 Migration 前確認必要的備份及恢復能力。
- 優先使用 additive migration。
- 不重建現有 Database 或 Schema。
- 不重新產生全部 Database Credentials。
- 不清除 Graph Memory、Session、LLM Registry 或 Bot 設定。
- 不自動刪除舊 Migration History。

如果 Migration 涉及不相容變更：

1. 暫停受影響的寫入與背景工作。
2. 完成必要備份。
3. 執行 Migration。
4. 更新相關 Services / Jobs。
5. 驗證成功後恢復服務。

如果 Migration 失敗，停止後續部署，保留診斷資訊，由 Codex 檢查實際資料庫狀態。

不建立新的自動 Recovery Mode。

### Step 5：Deploy Cloud Run

Codex 使用既有 GCP 設定與 Cloud Run 原生部署能力。

盤點並更新實際需要更新的 Services / Jobs，例如：

- `hermes-host`
- `hermes-runtime`
- `hermes-worker`
- `hermes-reconcile`
- `hermes-completion`
- `hermes-scheduler`（若實際部署及版本變更需要）

不是每次部署都必須更新所有資源。

一般 Image-only 更新應保留既有：

- Service Account。
- Environment Variables。
- Secret Mounts。
- Cloud SQL Connection。
- CPU / Memory。
- Scaling Configuration。
- Network Configuration。
- IAM Invoker Binding。
- Cloud Tasks / Scheduler 設定。

禁止在每次部署時重新建立所有 GCP 基礎設施。

部署順序依應用程式相依關係決定，並明確記載在 `CODEX_DEPLOYMENT.md`。

例如 Managed LLM Registry 尚未初始化時，應先確保 Runtime 可以完成初始化，再啟動依賴 Active Release 的 Host 與 Worker。

如果需要驗證候選版本，可使用 Cloud Run no-traffic Revision。

不應假設 no-traffic 就能阻止所有背景副作用；Worker、Jobs 與事件觸發機制仍須獨立確認。

### Step 6：Smoke Test

最低驗證項目：

- Cloud Run Revision Ready。
- Runtime API 可正常回應。
- Host API 可正常回應。
- Host 與 Runtime 通訊正常。
- LLM Registry 可正常讀取。
- PostgreSQL Connection 正常。
- Graph Memory 可正常讀取。
- Worker / Completion / Reconcile 相關功能正常。
- Cloud Tasks / Scheduler 處於預期狀態。
- Vercel Frontend 與 Runtime API 相容。

唯讀檢查優先。

若需要執行實際寫入或 LLM 調用測試，使用明確指定的測試 Bot、Thread 或隔離測試資料，避免污染正式記憶。

不得只根據 Cloud Run Ready 就宣告整體部署成功。

### Step 7：Deployment Report

部署完成後輸出簡單報告。

```json
{
  "commit": "<git-sha>",
  "status": "DEPLOYED",
  "images": {
    "host": "<image-digest>",
    "runtime": "<image-digest>"
  },
  "migrations": {
    "required": false,
    "status": "NOT_REQUIRED"
  },
  "revisions": {},
  "smoke_tests": {},
  "limitations": []
}
```

狀態可以使用：

- `DEPLOYED`
- `FAILED`
- `NOT_COMPLETED`

Report 只作為操作紀錄及診斷證據，不作為下一次部署的強制輸入。

不得將 Report 演變成新的 Deployment State Machine。

---

# Part 2 — 建立 CODEX_DEPLOYMENT.md

## 7. Phase 2：部署文件成為主要操作規範

建立：

```text
docs/CODEX_DEPLOYMENT.md
```

此文件是 Codex 部署 Hermes AG-UI 時的主要操作規範。

任何版本更新涉及部署需求改變時，必須同步更新此文件。

### 7.1 文件必須包含的章節

```text
# Hermes AG-UI — Codex Deployment Guide

1. Deployment Principles
2. Environment and GCP Topology
3. Authentication and Required Permissions
4. Services and Image Mapping
5. Required Configuration and Secret References
6. Test Commands
7. Deployment Preflight
8. Image Build
9. Database Migration
10. Cloud Run Deployment
11. Frontend Deployment
12. Smoke Tests
13. Rollback and Failure Handling
14. Fresh Installation
15. Version-specific Deployment Requirements
16. Deployment Change Log
```

### 7.2 GCP Environment

記載實際確認過的：

- GCP Project。
- Region。
- Artifact Registry。
- Cloud SQL Instance。
- Database Name。
- Services / Jobs。
- Service Account Reference。
- Secret Reference。
- Cloud Tasks / Scheduler Mapping。

以現有 GCP 環境為準，不要直接照抄舊文件。

### 7.3 Version-specific Deployment Requirements

此章節是未來版本更新的重點。

每次改版時，Codex 應檢查是否涉及：

- 新 Migration。
- 新環境變數。
- 新 Secret。
- Runtime Config 變更。
- 新 Cloud Run Job。
- 新 IAM Permission。
- 新 Service Account。
- 新 Cloud Tasks Queue。
- 新 Scheduler。
- Image Build Context 變更。
- Frontend 與 Backend API 相容性。
- Graph Memory Backfill / Reindex。
- LLM Registry 或 Task Contract 變更。

若無上述變更，明確記載一般 Image-only Upgrade 即可。

建議格式：

```markdown
## Version-specific Deployment Requirements

### Release: <version or commit>

- Database migration: Not required
- New secrets: None
- Runtime config changes: None
- New GCP resources: None
- Backfill / reindex: None
- Deployment mode: Image-only upgrade
- Required smoke tests: Standard
- Rollback restrictions: None beyond standard checks
```

如果有特殊需求，必須提供實際執行步驟及驗證方式。

不需要為每種新功能修改通用 Deployment Framework。

### 7.4 文件維護規範

在 repo 現有 `AGENTS.md` 中加入簡短規則：

> Whenever a change affects deployment, database migrations, runtime configuration, environment variables, secrets, GCP resources, service dependencies, or operational compatibility, update `docs/CODEX_DEPLOYMENT.md` in the same change.
>
> Before deploying Hermes AG-UI, read `docs/CODEX_DEPLOYMENT.md`, verify the target commit and live environment, and follow the documented procedure.
>
> Do not introduce new deployment orchestration or recovery state machines without explicit approval.
>
> Never reset production data or perform destructive infrastructure changes without explicit authorization.

每次版本更新都應檢查並維護部署文件。

若沒有部署需求變更，只需在版本需求或 Change Log 簡短記錄，不必重寫整份文件。

本次 MVP 不需要新增複雜的文件同步檢查程式。

---

# Part 3 — 驗證新部署路徑

## 8. Phase 3：完成一次獨立部署

此階段是刪除舊 CI/CD 之前的必要驗收。

Codex 必須實際使用新部署路徑完成一次經使用者授權的 GCP 部署。

驗收項目：

- [ ] 讀取 `CODEX_DEPLOYMENT.md`。
- [ ] 確認正式環境目前狀態。
- [ ] 確認不存在與舊部署並行操作的風險。
- [ ] Test 通過。
- [ ] Preflight 通過。
- [ ] Cloud Build 成功，或正確重用已驗證 Image。
- [ ] 取得 Host / Runtime Image Digest。
- [ ] Migration 成功或確認不需要。
- [ ] Cloud Run Services / Jobs 更新成功。
- [ ] Smoke Test 通過。
- [ ] 舊資料與 Graph Memory 保留。
- [ ] 既有 Bot 與 LLM Registry 正常。
- [ ] 背景 Worker / Completion 功能正常。
- [ ] 產生 Deployment Report。
- [ ] 未使用 GitHub Deployment Workflow。
- [ ] 未建立新的 Recovery Operation。

若新部署尚未成功：

- 保留舊部署程式。
- 診斷並修正新部署路徑。
- 不進入大規模刪除階段。
- 不以 Mock Tests 取代實際部署驗收。

若沒有 GCP 存取權限或正式部署授權，應明確回報 `NOT_COMPLETED`，不得宣稱完成此階段。

---

# Part 4 — 精簡 GitHub Actions

## 9. Phase 4：建立 Lightweight CI

### 9.1 Basic CI

將現有：

```text
.github/workflows/llm-ci.yml
```

重構或重新命名為：

```text
.github/workflows/ci.yml
```

觸發條件：

```yaml
on:
  push:
  pull_request:
  workflow_dispatch:

permissions:
  contents: read
```

可加入 CI concurrency cancellation，避免相同 branch 重複執行過時的測試。

Basic CI 只負責：

| 檢查項目 | 要求 |
|---|---|
| Python Tests | 必須 |
| Node Tests | 必須 |
| Typecheck | 必須 |
| Frontend Build | 必須 |
| Migration Integrity | 必須 |
| Core PostgreSQL Tests | 保留 |
| Graph Memory Contracts | 保留 |
| LLM Registry Contracts | 保留 |
| Repository 基本完整性檢查 | 保留適用項目 |

不執行：

- Cloud Build。
- Artifact Registry Publishing。
- Cloud Run Deploy。
- 正式 Cloud SQL Migration。
- GCP OIDC Authentication。
- Deployment Approval。
- Recovery Operation Validation。
- Deployment Journal Verification。
- 正式 IAM Boundary Verification。

Basic CI 使用單一共用測試入口，例如：

```bash
bash scripts/test.sh
```

Codex 本地測試與 GitHub Actions 應盡量使用相同入口。

保留現有 pinned dependency、lockfile、PM 工具及 disposable PostgreSQL 安全隔離。

### 9.2 Full Acceptance

保留：

```text
.github/workflows/llm-acceptance.yml
```

或者重新命名為：

```text
.github/workflows/acceptance.yml
```

僅手動執行。

保留：

- 完整 Python / Node Tests。
- PostgreSQL Integration Tests。
- Playwright Browser Tests。
- Graph Memory E2E。
- LLM Management Console Tests。
- Security / Dependency Audit。

不需要每次 Push 都執行。

### 9.3 測試腳本解耦

重構：

```text
scripts/ci/llm_offline_ci.sh
scripts/ci/llm_acceptance.sh
```

移除對舊 Deployment Report、Release Manifest、Recovery Policy 等不再需要的依賴。

檢查目前的：

```text
COMPATIBILITY_BASE_COMMIT
CI_EVIDENCE_DIR
rollout_policy.py
llm_release_manifest.py
```

保留實際用於 Migration Integrity 或應用程式相容性驗證的能力，移除純部署狀態機需求。

不可為了使 CI 通過而：

- 跳過失敗的應用程式測試。
- 大量增加 test exclusions。
- 修改測試預期以掩蓋功能退化。
- 將真實錯誤標記為 PASS。

---

# Part 5 — 移除舊 CI/CD

## 10. Phase 5：清理舊部署程式

前置條件：

- 新部署路徑已完成實際驗收。
- Basic CI 已正常運作。
- Full Acceptance 的必要應用測試已保留。
- 舊部署未持續執行。
- 舊部署留下的環境隔離狀態已處理。

### 10.1 移除 GitHub Deployment Workflow

刪除：

```text
.github/workflows/llm-images.yml
```

同步清理其他 workflow 與文件中對它的引用。

若存在 GitHub Branch Protection 或 Required Check 設定，將其調整為新的 Basic CI Check，避免 PR 因已刪除的 Workflow 永久阻塞。

### 10.2 舊程式清理候選

以下為候選清單，Codex 必須先完成實際 dependency / call-site 分析，再決定刪除範圍。

```text
scripts/ci/abandon_checks.py
scripts/ci/abandon_database.py
scripts/ci/abandon_operation.py
scripts/ci/clean_bootstrap.py
scripts/ci/clean_rollout.py
scripts/ci/deployment_state.py
scripts/ci/maintenance_handoff.py
scripts/ci/reuse_build.py
scripts/ci/unified_rollout.py
scripts/ci/llm_release_manifest.py
scripts/ci/llm_build_outputs.py
scripts/ci/deploy_llm_cloud_run.sh
```

以下模組需要優先檢查並分離仍有用途的功能：

```text
scripts/ci/llm_rollout.py
scripts/ci/database_rollout.py
scripts/ci/deployment_config.py
scripts/ci/deployment_mutex.py
scripts/ci/deployment_security.py
scripts/ci/generation_credentials.py
scripts/ci/legacy_host_grant.py
scripts/ci/completion_rollout.py
scripts/ci/event_queues.py
scripts/ci/secret_volumes.py
scripts/ci/rollout_policy.py
```

若其中的程式仍用於：

- Migration。
- Runtime Configuration。
- Cloud Tasks / Scheduler 管理。
- Secret Mount。
- 必要部署互斥。
- 應用程式相容性驗證。
- 初次環境初始化。

則應先提取或保留必要部分。

不得將整套舊程式重新包裝成 `scripts/deploy/` 後宣稱已完成精簡。

### 10.3 清理 Application-side Deployment Components

檢查：

- Deployment Credentials 安裝程式。
- Identity Broker Entry Points。
- Database Preparation Entry Points。
- Clean Credential Functions。
- Deployment Epoch 相關程式。
- Maintenance Control 相關程式。

區分：

1. 舊 CI/CD 專用功能。
2. 應用程式運行時真正依賴的功能。

只刪除第一類。

尤其不要將 Runtime 的 Job Recovery、Graph Memory Retry、Completion Delivery 或 DB Lease 誤認為 CI/CD Recovery。

### 10.4 清理相應測試

候選包括：

```text
tests/scripts/test_abandon_operation.py
tests/scripts/test_abandon_database.py
tests/scripts/test_reuse_build.py
tests/scripts/test_clean_bootstrap.py
tests/scripts/test_recovery_artifact.py
tests/scripts/test_clean_rollout.py
tests/scripts/test_llm_image_rollout.py
tests/scripts/test_unified_deployment.py
tests/scripts/test_preparation_recovery.py
tests/scripts/test_old_credential_override.py
tests/scripts/test_legacy_host_grant.py
tests/scripts/test_llm_release_manifest.py
tests/scripts/test_cicd_integrity.py
```

原則：

- 已刪除功能的測試可以同步刪除。
- 混合測試應保留仍有價值的應用行為測試。
- 不要因舊測試目前失敗，就直接判定該功能不需要。
- Migration、資料隔離及應用程式安全測試仍須保留。

清理後，重新執行 Basic CI 與 Full Acceptance。

---

# Part 6 — 清理 GCP 基礎設施

## 11. Phase 6：GCP Resource Cleanup

此階段與 repo 程式清理分開執行。

先以唯讀方式產生 Cleanup Inventory。

### 11.1 候選清理資源

| Resource | 處理方式 |
|---|---|
| GitHub Workload Identity Provider | 確認無其他用途後移除 |
| `github-hermes-cicd` SA | 確認 Cloud Build 已不依賴後停用或移除 |
| `hermes-identity-broker` | 確認無運行時依賴後移除 |
| `hermes-database-prepare` | 確認必要 DB 準備能力已有替代後移除 |
| Deployment Journal Bucket | 封存舊紀錄並確認無依賴後清理 |
| 舊 Generation Service Accounts | 確認無服務或 Job 使用後清理 |
| 舊 Deployment Secrets | 確認無引用後清理 |
| 舊 Deployment DB Roles | 確認無 Login、Session、Ownership、Grant 依賴後清理 |
| GitHub Deployment Environments / Variables | 確認不再使用後清理 |

特別注意：現有 Cloud Build 可能仍使用 `github-hermes-cicd` SA。

必須先確認新的 Build Identity 可以正常執行 Cloud Build，再移除原有 SA。

### 11.2 必須保留的資源

- Cloud SQL Instance 與正式 Database。
- 正式 Graph Memory 與 Session 資料。
- Runtime 使用的 GCS Bucket。
- Artifact Registry。
- Cloud Run Services。
- 運行時使用的 Cloud Run Jobs。
- Cloud Tasks。
- Cloud Scheduler。
- Secret Manager 的有效 Secrets。
- Runtime / Worker / Host 使用的 Service Accounts。

### 11.3 Cleanup 安全原則

先列出：

```text
KEEP
DELETE_CANDIDATE
UNKNOWN
```

對於 `UNKNOWN` 不得直接刪除。

正式 GCP 資源刪除需要使用者明確授權。

優先停用不再使用的部署身分與執行入口，確認沒有影響後，再永久刪除。

不得執行正式資料庫 Reset。

不得刪除既有 Migration Ledger。

不得刪除仍被 Graph Memory、Bot Profile 或 Session 引用的 GCS Objects。

---

# Part 7 — Failure Handling

## 12. 最小化失敗處理

新架構不需要自動 Recovery Framework，但需要明確的操作規範。

| 失敗階段 | 處理方式 |
|---|---|
| Test | 停止部署，修正程式 |
| Build | 檢查 Cloud Build Logs，修正後重建 |
| Preflight | 修正環境設定，不進行正式寫入 |
| Migration | 停止部署，檢查 Schema 與 Migration Ledger |
| Cloud Run Deploy | 檢查 Revision、Logs 與目前流量 |
| Smoke Test | 停止流量切換或依相容性決定是否回滾 |
| Worker / Queue | 檢查 Job、Queue 與實際處理狀態 |

再次執行前，Codex 應檢查實際 GCP 狀態，而不是依賴先前腳本假設。

### 12.1 Rollback

使用 Cloud Run 原生 Revision / Traffic Management。

只有在確認舊 Image 與目前 Database Schema、LLM Active Release、Config、Task Contract 相容時，才能回滾 Image。

如果已執行不相容 Migration：

- 不自動回滾舊 Image。
- 不自動執行破壞性 Down Migration。
- 不盲目恢復舊 DB Backup。
- 由 Codex 根據實際狀態提出修復方式。

此規範記載於 `CODEX_DEPLOYMENT.md` 即可。

不需要 Recovery Operation ID、Recovery Artifact 或 Maintenance Handoff。

---

# Part 8 — 最終驗收

## 13. Acceptance Criteria

### A. Repository

- [ ] 原有 `llm-images.yml` 已移除。
- [ ] 舊 Recovery Orchestration 已移除。
- [ ] 不再依賴 GitHub Run ID。
- [ ] 不再需要舊 Deployment Journal。
- [ ] 舊程式及測試無殘留引用。
- [ ] 保留必要 Build / Migration / Smoke 工具。
- [ ] 未建立替代性的複雜部署 Framework。

### B. GitHub CI

- [ ] 每次 Push 可執行 Basic CI。
- [ ] PR 可執行 Basic CI。
- [ ] Full Acceptance 可手動執行。
- [ ] 不需要 GCP 正式環境 Credentials。
- [ ] Python / Node / Typecheck / Build 通過。
- [ ] Migration / PostgreSQL 核心測試通過。

### C. Codex Deployment

- [ ] Codex 可依文件獨立完成部署。
- [ ] 不需要觸發 GitHub Deployment Workflow。
- [ ] Build Source 與 Git Commit 一致。
- [ ] 使用可追溯的 Image Digest。
- [ ] 無不必要的 DB Credentials Rotation。
- [ ] 無不必要的 Service Account Generation。
- [ ] 無破壞性資料庫操作。
- [ ] Smoke Test 通過。
- [ ] 部署結果可追溯。

### D. Documentation

- [ ] `docs/CODEX_DEPLOYMENT.md` 建立完成。
- [ ] 部署指令符合目前實際環境。
- [ ] 包含 Migration 與 Image-only Upgrade 流程。
- [ ] 包含 Failure Handling / Rollback。
- [ ] 包含新版本 Deployment Requirements。
- [ ] `AGENTS.md` 已加入部署文件維護規範。
- [ ] 舊 CI/CD 文件已標示 Deprecated / Historical。

### E. Runtime Integrity

- [ ] Host 正常。
- [ ] Runtime 正常。
- [ ] Worker 正常。
- [ ] Graph Memory 正常。
- [ ] LLM Management Console 正常。
- [ ] Bot / Thread / Session 正常。
- [ ] Cloud Tasks / Completion / Reconcile 正常。
- [ ] Frontend 與 Backend 相容。
- [ ] 既有正式資料完整保留。

---

## 14. Implementation Report

完成後建立：

```text
docs/CICD_SIMPLIFICATION_REPORT.md
```

報告必須包含：

1. 重構摘要。
2. 新部署流程。
3. 保留的腳本與原因。
4. 刪除的程式與測試。
5. 重構前後 Workflow 數量。
6. 重構前後部署專用程式碼規模。
7. 實際 Test Results。
8. 實際 GCP Deployment Results。
9. Image Digest 與 Cloud Run Revisions。
10. GCP Resource Cleanup Inventory。
11. 尚未完成事項及原因。
12. `CODEX_DEPLOYMENT.md` 的維護方式。

必須區分：

- Implemented。
- Tested。
- Deployed。
- Not verified。
- Pending approval。

不得將 Mock Test、靜態檢查或未執行的部署命令視為正式部署成功。

---

## 15. Codex 實作指令

依下列順序完成：

```text
Phase 1
  建立最小獨立部署路徑
        |
Phase 2
  建立 CODEX_DEPLOYMENT.md
        |
Phase 3
  完成一次實際 GCP 部署
        |
        | PASS
        v
Phase 4
  精簡 GitHub Actions
        |
Phase 5
  刪除舊 CI/CD 程式及相應測試
        |
Phase 6
  盤點並經授權清理舊 GCP 資源
        |
Final Acceptance
  測試 + 再次部署驗證 + Report
```

各階段使用獨立 Git Commit，以便檢查與回退。

Phase 3 尚未驗證成功前，不得執行 Phase 5 與 Phase 6 的破壞性清理。

優先重用既有程式，不過度設計。

最終目標不是建立另一套 CI/CD 系統，而是讓 Codex 能依照一份持續維護的部署文件，使用最少的工具，安全、可重複地完成 Hermes AG-UI 的版本部署。