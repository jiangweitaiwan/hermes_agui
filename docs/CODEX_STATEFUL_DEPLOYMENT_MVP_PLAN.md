# Hermes AG-UI — Stateful Codex Deployment MVP 實作計畫書

- Repository: https://github.com/jiangweitaiwan/hermes_agui.git
- Branch: `main`
- 建議存放：`docs/CODEX_STATEFUL_DEPLOYMENT_MVP_PLAN.md`
- 執行者：Codex

## 1. 背景與目標

既有 CI/CD 已精簡為 GitHub Actions 應用測試與 Codex 使用 GCP 原生工具部署。此次不重建部署框架，而是將累加式部署文件改成維護當前期望狀態的規格，使 Codex 能比較目標 Git 版本、Desired State 與 Actual State，只執行必要操作。

核心目標：統一部署入口、結構化部署拓撲、重用可信 Image 與測試證據、按差異更新資源、按 Ledger 執行 Migration、選擇性 Smoke Test，以及中斷後重新盤點實際狀態。

非目標：Deployment Controller、State Machine、Journal、Recovery Framework、Terraform/Pulumi、部署資料庫、Credential Rotation、新 IAM 稽核框架、自動無人值守部署。Codex 是決策與執行者，不另寫程式模擬其決策。

## 2. 實作前盤點

先核對最新 main、AGENTS.md、部署文件、Cloud Build、Dockerfile、Migration CLI、測試與現有 helper。取得授權後唯讀核對 GCP 實際狀態。前次審查所見環境為 project `copilotkit-ag-ui`、region `asia-east1`，不是舊專案 `copilotkit-agui`。以下拓撲為待核對基準，不是最新線上狀態證明。

| 資源 | 基準 |
|---|---|
| Artifact Registry | asia-east1-docker.pkg.dev/copilotkit-ag-ui/hermes |
| Cloud SQL | copilotkit-ag-ui:asia-east1:hermes-db；DB hermes |
| GCS | copilotkit-ag-ui-hermes-data |
| Host Image | hermes-host、hermes-completion、hermes-reconcile |
| Runtime Image | hermes-runtime、hermes-worker、hermes-runtime-migrate |
| Cloud Tasks | hermes-memory |
| Scheduler | hermes-worker-schedule、hermes-completion-schedule、hermes-reconcile-schedule |
| Frontend | Vercel main 自動部署 |

核對 Service Account、Secret Reference、Config Contract、Migration Ledger、Image Provenance、Traffic、Job 狀態及現有 Fence。不得把歷史 Secret 版本或 Image Digest 當作目標值。若無 GCP 權限，完成 repo 重構與唯讀計畫驗證，報告未驗證項目，不宣稱正式環境已驗收。

## 3. 架構與權威來源

```text
Target Git Commit + Desired State + Live Actual State
                         |
                 Codex Compare / Plan
                         |
       Test / Build or Reuse / Migration / Update
                         |
                   Verify / Report
```

| 資訊 | 唯一權威來源 |
|---|---|
| 目標程式 | Git Target Commit |
| 期望拓撲與管理契約 | deploy/gcp/deployment.state.json |
| 操作與決策規則 | docs/CODEX_DEPLOYMENT.md |
| 實際 Image、Traffic、Secret Reference | Cloud Run / Secret Manager |
| 建置來源 | Cloud Build / Artifact Registry |
| 期望 Schema | Repository Migration SQL |
| 已執行 Migration | PostgreSQL Migration Ledger |
| LLM Active Release | PostgreSQL |
| 歷史部署證據 | docs/deployments/ |

Desired State 是宣告式規格，不是部署執行狀態。Report 只作歷史證據，不作下一次部署控制輸入。

## Part 1 — 重構部署指南

修改 `docs/CODEX_DEPLOYMENT.md` 為唯一正式 Current-state Oriented Runbook。包含部署原則、Desired State、認證、Live Discovery、Change Detection、決策規則、測試、Image Build/Reuse、Migration、Config、Cloud Run、Vercel、Smoke、失敗處理、Fresh Installation、Report、規格維護。

- 移除 append-only Version-specific Requirements 與 Deployment Change Log 模式。
- 將仍有效的規則整合至對應章節：2048 embedding dimension、Parser/Matcher 相容性、Graph Smoke 等。
- 已完成歷史操作留在 Git history 或既有 deployment reports；仍適用於舊版本升級的操作改為有明確觸發條件的規則，不得直接刪除。
- Migration 版本由 SQL 與 Ledger 推導，不手工複製版本清單。
- 根目錄 `CODEX_DEPLOYMENT.md` 在有效內容遷移後改成簡短 redirect；同步更新 `AGENTS.md`、`deploy/gcp/README.md` 與相關引用，移除失效的舊 CI/CD 操作入口。
- 保留可用的 fresh installation 指引與現有安全限制；日常部署不必閱讀歷史補充文件。

驗收：唯一正式入口；當前規則完整；歷史操作不會被誤判為待執行；無失效引用。

## Part 2 — Desired State

新增 `deploy/gcp/deployment.state.json`，基於現有 `deploy/gcp/deployment.config.example.json` 擴充。檢查所有消費端後才整合或移除舊 example。以下是建議最小結構，實作時以真實 repo 與環境契約修正。

```json
{
  "schemaVersion": 1,
  "environment": {
    "project": "copilotkit-ag-ui",
    "region": "asia-east1",
    "imagePrefix": "asia-east1-docker.pkg.dev/copilotkit-ag-ui/hermes",
    "buildSourceBucket": "copilotkit-ag-ui-hermes-data"
  },
  "images": {
    "host": {"name": "hermes-host"},
    "runtime": {"name": "hermes-runtime"}
  },
  "services": {
    "hermes-host": {"image": "host"},
    "hermes-runtime": {"image": "runtime"},
    "hermes-worker": {"image": "runtime"}
  },
  "jobs": {
    "hermes-completion": {"image": "host"},
    "hermes-reconcile": {"image": "host"},
    "hermes-runtime-migrate": {"image": "runtime", "executeOnImageUpdate": false}
  },
  "database": {"instance": "hermes-db", "name": "hermes", "migrationPolicy": "source-ledger", "destructiveReset": false},
  "configuration": {"defaultPolicy": "preserve", "requiredSecretReferences": {}, "requiredEnvironment": {}},
  "delivery": {"queue": "hermes-memory", "schedulers": ["hermes-worker-schedule", "hermes-completion-schedule", "hermes-reconcile-schedule"], "schedulePolicy": "preserve"},
  "compatibility": {"hostRuntimeContract": "source-defined", "embeddingDimension": 2048, "preserveActiveRelease": true},
  "frontend": {"provider": "vercel", "branch": "main", "deployment": "automatic"}
}
```

補齊實際必要 Config/Secret Reference 契約及 build input 來源指引；空物件只是示意，不代表沒有必要配置。避免重複 Cloud Build 已宣告的 Dockerfile/context。

管理政策：`managed` 明確要求符合期望值（如資源與 Image mapping）；`preserve` 保留線上值（如未指定的 scaling、IAM、scheduler、Secret pin）；`source-derived` 由原始碼推導（Migration、Build Inputs、Task Contract）。未知資源只報告，不自動刪除。

不得儲存歷史 commit、digest、revision、build ID、部署狀態、Recovery ID、Secret Value、Token、Password、Active Release ID 或 Migration 執行結果。Secret 更新僅在契約要求且授權時進行，不全面切換 latest。不得覆蓋使用者手動調整的 preserve 欄位。

驗收：合法 JSON、拓撲核對、必要契約可辨識、無敏感資訊、無重複執行狀態。MVP 不建立獨立 schema validator framework。

## Part 3 — Diff-based Deployment

### 3.1 操作順序

Read Target → Discover → Compare → Plan → Test → Apply → Verify → Report。使用現有腳本與 gcloud，不新增統一 deploy CLI。

### 3.2 Live Discovery

小幅優化 `scripts/deploy/preflight.sh`，保持唯讀，優先 `gcloud --format=json`：Git SHA/working tree、Cloud Run serving revisions/digests/traffic、Jobs image/execution、相關 Cloud Build、Queue/Scheduler。按需要查 Artifact Registry provenance、Secret Reference、DB Ledger、Schema Grants、Admission Fence、Pending/Running Jobs、Active Release 相容性。避免每次全域 IAM 稽核。暫存輸出可放 gitignored `work/deployment/`，不保存敏感值，不作下次必要輸入。

### 3.3 Image 與 Build

- 比較實際部署 Image 的可信來源與 target commit 的完整 build inputs：Dockerfile、context、source、lockfiles、shared contracts、build config 等。不能只看目錄名或 tag；未知來源或無法證明等價則保守 build。
- 若 Artifact Registry 已有符合目標且具可信 Cloud Build/source identity 與測試證據的 immutable digest，直接重用。
- 否則使用 `scripts/deploy/build.sh`；保留 clean tree、tracked archive、source identity 驗證與現有 Cloud Build 跨元件驗證。
- 無 backend 變更則跳過 build；只有一個元件受影響時只部署受影響資源。現有雙 Image Build 可保留；只有少量安全修改即可支援 selective build 時才做。Selective Deployment 優先。
- 確認 Host/Runtime protocol、shared dependencies、DB、LLM Task Contract、Worker checkpoint 相容後才能跳過另一元件。

### 3.4 Migration 與配置

比較 tracked Migration SQL 與 live ledger：全部一致則跳過；pending 則依現有 migrator 套用；checksum 不符、schema/ledger 不一致、部分失敗則停止診斷。無法讀取 ledger 不得宣稱無 pending。重用 `python -m hermes_agui.storage.migrate`、`node --import tsx server/storage/migrate-cli.ts`、既有 migration gate 與必要 grants SQL，實際命令以 repo 為準。檢查 migration job 的維護腳本與舊 tag 引用，不盲目執行歷史 smoke 模式。

Managed drift 才規劃修正；preserve 保留；source-derived 按契約比較。只更新受影響的配置與消費端。Active Release 相容則保留，不相容則停止直接推進並診斷。禁止 destructive reset。

### 3.5 Deployment Plan 與決策矩陣

修改正式環境前輸出簡短 plan：target SHA、每個資源的 observed/desired、BUILD/REUSE/UPDATE/SKIP/MIGRATE 與理由、相容性、測試、維護策略。已授權的正常非破壞性部署不逐步重複確認；超出授權的 infra 變更或破壞性操作另行確認。

| 類型 | 操作 |
|---|---|
| NO_OP | 不 build、不更新資源、不產生 revision |
| FRONTEND_ONLY | 驗證 Vercel target commit 與 API compatibility |
| HOST_ONLY | Host、Completion、Reconcile；確認 Runtime 相容 |
| RUNTIME_ONLY | Runtime、Worker、Migration Job image；確認 Host 相容 |
| BACKEND_FULL | 更新必要的全部 backend 資源 |
| CONFIG_CHANGE | 只更新受影響配置及消費端 |
| SCHEMA_CHANGE | 必要 Migration、相容性 rollout |
| INFRA_CHANGE | 只更新明確授權的資源 |

類型可組合，不是持久化狀態機。Migration Job image 更新不等於執行 Migration。已符合 target 的資源跳過更新。

### 3.6 Test Policy

保留 `scripts/test.sh`、`scripts/acceptance.sh`。相同 target commit 的可信 Basic CI PASS 可重用，否則執行 Basic CI。保留 Cloud Build 既有驗證。Schema 更新須 Migration Integrity 與 PostgreSQL tests；重大跨元件變更須必要 integration/acceptance。Full Acceptance 按風險或手動執行，不強制每次重跑。已知 dependency audit 失敗、未執行測試與限制必須如實記錄，不標記為 PASS。

### 3.7 Rollout 與 Maintenance

相容 Image-only 優先原生 Cloud Run revision rollout，不預設暫停所有背景工作。不相容 schema、protocol、task contract、checkpoint 或新舊 worker 混跑風險時才使用既有 drain/fence/pause；無法證明相容則保守隔離。No-traffic 不等於 side-effect fence。依 schema 相容性安排 migration 與 rollout 順序；不能安全回退 schema 時不得盲目回滾 image。完成後只恢復本次主動改變且確認安全的狀態，保留原本停用的 queue/scheduler。遇到其他部署進行中或未知 fence，先診斷，不並行修改。

### 3.8 Selective Smoke Test

所有變更 backend 資源確認 Ready、實際 serving digest、traffic、authenticated health、相關 DB 連線與背景工作錯誤。Host tagged hostname 可能被 allowlist 拒絕，依現有規則於 promotion 後驗證 canonical health；不得以 tag health 400 直接判定程式故障。

| 變更 | 功能 Smoke |
|---|---|
| Host | Chat、Session、Completion |
| Runtime API | Bot、Thread、相關 API |
| Graph Parser | Document/Session Ingest |
| Matcher | Subject Match/Create |
| Abstractor | Edge Publication |
| Embedding | 2048 dimension、Indexing |
| Retrieve | Query、Storyteller、Memory Retrieval |
| LLM Management | Registry、Active Release、Provider |
| Schema | Ledger、Schema、Grants、資料保留 |
| Frontend | Vercel、API compatibility |

只執行受影響功能與必要跨元件回歸；測試寫入使用隔離 Test Bot/Thread/Namespace，清理僅限本次測試資料且符合授權。確認背景 job 真正完成，而非只確認已觸發。

### 3.9 中斷處理

重新讀取 target/desired/live state，重新計算差異。已建置 Image 驗證後重用；已更新且健康的 Runtime 跳過；尚未更新的 Worker 補齊；已成功 Migration 依 Ledger 跳過。部分 Migration、未知 fence、未完成執行或 smoke failure 必須診斷。不得盲目重跑、解除 fence 或依歷史 report 假設實際狀態。不新增 Recovery Operation ID 或框架。

## Part 4 — Report 與維護契約

沿用 `docs/deployments/`，實際部署產生精簡 JSON，避免覆蓋歷史證據。記錄 target SHA、時間、status（DEPLOYED/NO_CHANGE/FAILED/NOT_COMPLETED）、部署類型、build/reused digests、更新 resources、migration/config、skip reasons、observed images/revisions/ledger、CI/health/smoke 結果、limitations。記錄必要 provenance 與驗證證據；不含敏感值。Report 不是部署控制狀態。

更新 `AGENTS.md`，要求：

1. `docs/CODEX_DEPLOYMENT.md` 為唯一正式 runbook；`deploy/gcp/deployment.state.json` 為當前 desired topology/contracts。
2. 變更 infra、config、secret、migration、service dependency、build inputs 或相容性時，同一 change 檢查並更新相關現有規格；以原始碼可推導者不重複記錄。
3. 取代過時規則，不追加版本部署註解；普通應用變更若不影響部署契約，不必修改部署文件。
4. 每次部署比較 target/desired/live，只執行必要操作，保留未受管理的設定與資料。
5. Report 僅為歷史證據；未經明確批准不新增 controller、journal、recovery state machine 或 orchestration framework。

## Part 5 — MVP 驗收

| Scenario | 驗收結果 |
|---|---|
| A No-op | 無 build、migration、secret/IAM、queue 或 revision 變更 |
| B Frontend-only | 無 GCP build/update；驗證 Vercel |
| C Runtime-only | build/reuse runtime；更新 Runtime/Worker/相關 job；Host 保留；無 pending 則不 migrate |
| D Additive Schema | 識別 pending、integrity、適當維護策略、ledger/schema 驗證、保留資料 |
| E Partial Deployment | Runtime 已符合則跳過；補齊 Worker；不依賴歷史 recovery report |

優先以唯讀實際盤點驗證 A；B–E 可使用現有 Git 差異與 dry plan/隔離測試驗證。不得為驗收刻意破壞 production、建立無用資源或製造部署失敗。若無實際新版本或部署授權，將正式 rollout 驗收列為未完成，留待下一次真實部署。

完成條件：
- [ ] 唯一正式指南，只保留有效規則及條件式升級規則。
- [ ] Desired State 合法、必要契約與實際拓撲核對。
- [ ] No-op 與 frontend-only 不觸發不必要 GCP 操作。
- [ ] Image reuse 有可信來源與測試證據。
- [ ] Selective deployment 不更新無關資源。
- [ ] Migration 依 live ledger 判斷。
- [ ] Config/Secret/IAM 預設保留。
- [ ] 中斷後可重新比較實際狀態。
- [ ] 既有 Basic CI 正常，失敗或未執行項目明確記錄。
- [ ] AGENTS.md 維護契約完成，未新增部署框架。

## 6. 預期檔案變更

| 檔案 | 操作 |
|---|---|
| docs/CODEX_DEPLOYMENT.md | 重構 |
| deploy/gcp/deployment.state.json | 新增 |
| deploy/gcp/deployment.config.example.json | 核對引用後整合 |
| scripts/deploy/preflight.sh | 小幅唯讀優化 |
| scripts/deploy/build.sh | 必要時小幅修改 |
| 現有 cloudbuild.llm-images.yaml | 優先保留 |
| AGENTS.md | 更新 |
| CODEX_DEPLOYMENT.md | Redirect |
| deploy/gcp/README.md | 更新入口 |
| docs/deployments/ | 保留 |
| scripts/test.sh、scripts/acceptance.sh | 原則上不修改 |

不新增 deploy.sh、reconcile.py、state_manager.py 或類似部署框架。若發現必須超出範圍的重構，先說明原因與最小替代方案。

## 7. Codex 交付要求

依 Part 1 → 2 → 3 → 4 → 5 實作。先核對 repo 實況再修改；保持改動最小、避免破壞現有測試及部署路徑。完成後提交 `docs/CODEX_STATEFUL_DEPLOYMENT_MVP_REPORT.md`，包含修改檔案、最終拓撲、Desired State、決策範例、各 scenario 驗證、實際測試結果、未驗證項目、與本計畫的偏差及理由。區分 repo 實作完成、唯讀驗證完成、實際部署驗證完成三種結果。

本計畫基於前次 repo 審查，未直接核對最新 GCP live state；JSON 格式與欄位為 MVP 設計選擇，Codex 須以真實契約修正。Selective Build 為條件式優化，不是強制交付。

## 8. 未來日常部署指令

> 讀取 docs/CODEX_DEPLOYMENT.md 與 deploy/gcp/deployment.state.json，比較最新 main 與 GCP 實際部署狀態，完成已授權的必要差異部署與驗證。跳過不必要的 Build、Migration、Config 與資源更新，保留正式環境資料，最後輸出 Deployment Report。

核心原則：維護當前部署規格，而不是維護一套部署系統；以實際狀態為基礎，每次只執行必要差異。
