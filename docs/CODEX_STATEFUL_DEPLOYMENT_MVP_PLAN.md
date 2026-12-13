# Codex Stateful Deployment MVP 重構計畫

- Repository: https://github.com/jiangweitaiwan/hermes_agui.git
- Target branch: `main`（實作前確認最新 HEAD）
- 日期：2026-12-13
- 主要入口：`docs/CODEX_DEPLOYMENT.md`

## 1. 目標與原則

將現有 Codex + 原生 GCP 部署路徑改為依期望狀態與實際狀態差異決策的部署方式。Codex 應能在取得授權的 GCP CLI 環境中，依文件完成盤點、規劃、必要測試、建置或重用映像、遷移、部署及驗證。沒有差異的資源不應被重建或更新。

- Desired State：Git 中當前版本的部署契約。
- Actual State：每次部署時從 GCP、Cloud SQL、Vercel 查詢的即時狀態。
- Deployment Evidence：歷史部署紀錄，只供追溯，不作為執行鎖或唯一真實來源。
- Codex 負責差異判斷及原生 CLI 操作；腳本只提供可重用的基礎能力。
- 不新增部署控制器、Recovery State Machine、Deployment Journal、Broker、Terraform 或新的 CI/CD framework。
- 不重新引入全面 IAM 預檢作為一般部署的阻擋條件；實際必要權限不足時，報告具體操作及錯誤，不自動擴權。
- 本計畫不授權重置資料庫、刪除雲端資源、輪替 Secret 或直接修改正式環境。

## 2. 實作前盤點

以最新 main 為準，核對下列路徑及其實際內容；若已改名，沿用現有對應檔案，不建立平行工具。

| 路徑 | 用途 |
|---|---|
| `docs/CODEX_DEPLOYMENT.md` | 唯一正式部署入口 |
| 根目錄 `CODEX_DEPLOYMENT.md`（若存在） | 舊版指引，確認引用後整併 |
| `AGENTS.md` | 開發者與 Codex 維護規則 |
| `scripts/deploy/preflight.sh` | 唯讀資源盤點 |
| `scripts/deploy/build.sh` | 建置與 digest 輸出 |
| `deploy/gcp/` | Cloud Build、部署設定、SQL 等既有設施 |
| `scripts/test.sh`、`scripts/acceptance.sh` | 既有測試入口 |
| `docs/deployments/` | 歷史部署證據 |

核對所有 service/job 的 image family、Docker build context、shared contracts、migration entry points、queue/scheduler 消費者、Secret mount、前端部署方式。不得直接將先前討論的示意拓撲當作正式設定。尤其 project ID 應以實際 repo 配置與授權環境確認（歷史環境為 `copilotkit-agui`），不可使用未確認的拼字或資源名稱。

## Part 1 — 重整 CODEX_DEPLOYMENT.md

### 1.1 文件結構

重寫為當前有效的 Runbook，包含：

1. Scope、唯一入口與必要工具／登入方式。
2. Desired State 來源與管理邊界。
3. 固定目標 Git commit、環境確認及唯讀盤點命令。
4. 差異分類及決策表。
5. 測試、build/reuse、migration、service/job update 的可執行命令與順序。
6. 背景任務相容性、必要隔離及恢復條件。
7. Smoke test、最終狀態核對、失敗處置及部署證據。
8. 版本維護規則。

命令須根據現有腳本及真實資源名稱提供，說明執行目錄、必要參數、輸出及成功判定；不得留下必須翻閱歷史報告才能理解的必要步驟。

### 1.2 歷史說明整併

將 Version-specific Deployment Requirements、Deployment Change Log 中仍有效的契約整合進對應章節；已完成的一次性操作由 Git history 或歷史報告保留。尚未套用的特殊遷移不可直接刪除，須保留其觸發條件與驗證方式，直到所有支援的部署起點均不再需要。

若根目錄有同名文件，先搜尋引用、遷移仍有效的 smoke/migration 規則，更新引用後改成簡短指向正式入口，或安全移除。不得保留兩份互相矛盾的 Runbook。

### 1.3 AGENTS.md 維護契約

要求每次開發涉及部署拓撲、環境變數、Secret 引用、migration、相容性、背景任務或驗證方式時，同一變更內更新相應的部署契約；一般程式改動無需增加版本備註。不得把已部署 digest、即時 Secret 版本或實際 GCP 狀態當作 Desired State 持續覆寫。

交付：重整後 Runbook、AGENTS.md、必要引用修正。

## Part 2 — 精簡 Desired State

### 2.1 規格位置

優先擴充既有結構化 deployment config；若既有 example config 無法直接作為正式規格，新增 `deploy/gcp/deployment.state.json` 並明確劃分兩者用途。相同欄位只保留一個權威來源，避免兩份配置同步維護。

### 2.2 最小資料模型

| 欄位 | 內容 |
|---|---|
| schemaVersion | 規格格式版本 |
| environment | project、region、必要環境識別 |
| images | image family、repository、build input/contract 來源 |
| services / jobs | 資源名稱、image family、必要依賴、管理欄位 |
| database | migration 來源、ledger/entry point、特殊遷移觸發規則的引用 |
| configuration | 受管理的 env/Secret reference/config 契約，未管理欄位保留 |
| background | queue、scheduler、consumer 關係及相容性規則引用 |
| frontend | 部署來源、驗證入口 |

欄位值由實際 repo 核對填入，不猜測現有 GCP 值。既有 SQL、Dockerfile、Cloud Build、runtime config schema 是其領域的權威來源，規格應引用而非複製。敏感值不得進 Git 或輸出報告。

管理語意：明確宣告的欄位才進行差異修正；未宣告欄位預設保留；額外資源只報告，不自動刪除。Secret 只管理名稱、引用與必要版本政策，不保存內容。資料庫 migration 以 source 與實際 ledger 比對，不手工列出全部版本。目標 image digest 由目標 commit 的可靠建置證據決定。

交付：單一結構化規格、欄位說明與最小格式驗證（優先沿用既有測試工具）。

## Part 3 — Diff-based Deployment

### 3.1 固定目標及盤點

確認 Git HEAD、工作區狀態、project/region、部署授權。以固定 commit 建置，不混入未提交檔案。擴充既有 preflight（必要時）以唯讀、結構化輸出：Cloud Run service/job 的 image digest、revision/traffic、受管理配置、Secret references、queue/scheduler 狀態、Artifact Registry/Cloud Build provenance。SQL ledger 透過既有安全連線或 migration status 入口查詢；不得為盤點新增永久高權限帳號。Vercel 狀態於相關變更時查詢。

區分查詢失敗、資源不存在、無差異；不得把 UNKNOWN 當作相符。不得輸出 Secret payload、完整敏感環境變數或 DB URL。盤點範圍限本次部署相關資源，不新增全面安全稽核。

### 3.2 決策規則

| 差異 | 必要操作 | 可跳過 |
|---|---|---|
| 無差異且來源可證明 | 最小狀態核對，輸出 NO_OP | build、migration、更新、完整驗收 |
| 純文件 | 文件/規格驗證 | 雲端寫入 |
| 純前端 | 前端測試及 Vercel 版本驗證 | Backend build/update、SQL |
| Host 或 Runtime build input 改變 | 對應測試、build/reuse、更新相關消費者 | 未受影響且相容的 image family |
| 受管理配置差異 | 更新受影響消費者並驗證 | 無關 image build、Secret 輪替 |
| Pending migration | 檢查相容性、執行必要 migration、核對 ledger | 已套用 migration |
| shared contract / fingerprint 改變 | 協調相關 Host/Runtime/Worker/Jobs rollout | 無關資源 |
| 來源或相容性未知 | 補查證據；必要時保守重建或停止 | 不可直接宣稱無差異 |

### 3.3 Image reuse 與 selective build

以不可變 digest 部署。重用映像需有可信 build provenance、目標 commit 或等價 build inputs 證據、相容的測試證據；tag 或歷史報告本身不足。檢查 Dockerfile、build context、lockfile、共用程式碼、schema/protocol/task fingerprint 等傳遞依賴。

優先沿用現有 Cloud Build；若它只支援雙 image 建置，可先保留雙建置作為保守 fallback，但不必更新無差異的服務。只有能安全沿用既有 build 定義時才加入簡單 image 選擇參數，不建立新 pipeline。每個 image family 可有不同來源 commit，報告須分別記錄。

### 3.4 Migration 與 rollout

比較實際 ledger 和目標 source，確認 pending、checksum、相容性及必要前置條件。不得因 image 更新就一律執行 migration job。若 migration 或 protocol 不相容，依現有 Runbook 停止相關 producer/consumer、等待必要的 in-flight 工作、執行 migration、依依賴順序更新並驗證後恢復。相容的普通更新不需全面暫停。

保留既有非受管理配置及 Secret references；使用精準更新命令，避免整份 replace 意外清除設定。執行前重新核對關鍵 live state，避免其他部署造成計畫過期。正式部署應單一操作者協調，不新增分散式鎖。

### 3.5 測試及證據

沿用 `scripts/test.sh`、`scripts/acceptance.sh` 與既有 Cloud Build tests；按影響範圍選擇測試，若無可靠細分入口則使用既有完整測試，不為省時任意略過必要測試。部署後確認 ready revision、traffic、digest、相關 job/config、ledger、背景任務及必要功能 smoke。Graph ingest、embedding 或 schema 改變時執行對應場景；普通更新不強制完整 browser/security suite。

每次部署輸出計畫與結果：target commit、環境、盤點時間、各 image provenance/digest、差異、執行及跳過理由、migration 結果、smoke 結果、未解決問題。沿用 `docs/deployments/` 格式；失敗不得標記成功。NO_OP 不需強制產生新的 Git commit。

失敗時停止後續依賴操作、保留證據、重新盤點實際狀態，再決定最小後續操作。不得盲目 rollback 已不相容的 schema 或重跑 destructive 操作。無需重建舊 recovery 機制。

## Part 4 — 驗收與效率驗證

先以 fixture 或唯讀盤點演練，不需為測試而修改正式 GCP。沿用現有測試框架，避免建立大型模擬平台。

| 情境 | 通過條件 |
|---|---|
| No-op | 已證明狀態一致；零 build、零 migration、零雲端寫入 |
| Runtime-only | 正確識別受影響 consumer；相容 Host 保留；無 pending migration 不執行 |
| Schema change | 只執行 pending migration；必要隔離、順序、ledger 與 smoke 明確 |
| Config drift | 只更新受管理欄位，保留未管理設定與 Secret |
| Unknown provenance / 查詢失敗 | 不誤判 NO_OP；有明確補查、保守重建或阻擋原因 |
| Shared contract change | 不錯誤跳過相依 image/service/job |
| Partial failure | 不宣稱成功；重盤點後能規劃剩餘必要操作 |

驗收報告應比較各情境的 build 次數、更新資源數、migration 次數、測試範圍及不必要操作數；無實測不得填造時間或節省比例。若具備正式環境授權，可選擇一次正常版本更新驗證；未獲授權則明確標記 live deployment 未驗證，不阻礙本次文件與工具重構交付。

## 5. 最終交付與完成定義

- 更新 `docs/CODEX_DEPLOYMENT.md`、`AGENTS.md`、必要的舊文件引用。
- 一份權威的結構化 Desired State（沿用或新增既有配置）。
- 必要的最小 preflight/build 修改及對應測試；無必要不修改。
- 新增 `docs/CODEX_STATEFUL_DEPLOYMENT_MVP_REPORT.md`：實際變更檔案、規格權威來源、決策案例、測試結果、未驗證事項、後續限制。

完成標準：Codex 只需從正式 Runbook 出發，即可找到全部必要命令、規格及決策依據；每次版本更新以修改現行契約取代追加歷史備註；可證明無差異時不執行不必要操作；不引入新的部署狀態機或大型框架。

## 6. 給 Codex 的執行指令

依 Part 1 → 2 → 3 → 4 實作。先核對最新 main 與實際檔案，盡量重用現有工具，僅修改達成 MVP 必需的內容。遇到與本計畫示意不符的資源名稱或拓撲，以可驗證的 repo 與 live evidence 為準，並在報告說明。不要擴大重構至應用程式功能、Graph Memory 或 IAM 架構。未經授權不執行正式環境寫入。完成後提供變更摘要、測試證據、可供下一次 Codex 部署使用的入口及剩餘限制。
