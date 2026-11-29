# CI/CD Unified Deployment Configuration — 實作計畫書

## 1. 任務與基準

Repository: `jiangweitaiwan/hermes_agui`。參考實作 commit: `0fc2f6d68190e506a2f25307abdec2f5ef47a16b`，以及 `docs/CICD_CLEAN_BOOTSTRAP_PLAN.md`、實作報告。Codex 開工前須檢查當前 branch HEAD、既有 workflow、部署腳本及測試，若已演進，以實際程式契約為準，不回退其他功能。本文為實作規格，不代表現有程式已具備這些能力。

目標：同一份 production deployment configuration 支援 rolling upgrade 與可重複執行的 clean bootstrap；操作者不再為 clean 建立第二套固定 roles、Secrets、SA 或手工組裝 bindings。保留資料庫 `hermes` 與 Cloud SQL instance；clean 僅重建明確允許的應用 schemas。日常 push 不得意外清除資料。

非目標：改造 Graph Memory、Agent、前端、LLM 業務邏輯；建立 staging GCP；由 Codex 實際部署 production；自動刪除舊雲端資源。單一 PR、一次整合驗收。

## 2. 架構決策

### 2.1 統一配置，不等於取消安全身分隔離

兩種模式共用正式的 project、region、SQL instance/database、服務與 jobs inventory、queues、schedulers、runtime config、GCS bucket、角色與 Secret 名稱配置。保留 Deploy SA、Preparation SA、Application SA 的職責分離，禁止 Deploy SA 讀取 owner DSN 或直接持有 DB owner 密碼。

固定使用六組邏輯 DB 權限：`hermes_host`、`hermes_runtime`、`hermes_llm_admin`、`hermes_llm_runtime`、`hermes_llm_reader`、`hermes_llm_host_reader`。既有 grant role 與 LOGIN role 實際名稱須以 migrations 和現場 inventory 核對；不得假設舊 role 必然是 owner 或 login。Schema owner 不參與 application credential rotation。六組正式 Secret 名稱可沿用現有可用名稱（即使含 clean 字樣）；不要求人工改名。禁止以 suffix 推斷部署模式。

### 2.2 安全隔離的必要條件（重要）

固定 DB login + 密碼輪替，只能阻擋持有舊密碼的程序，不能阻擋具有 Secret accessor 權限的舊 revision 主動取得新 version。Secret version pinning 也不構成 IAM 隔離；不得假設能以 Secret Manager version 級別 IAM 達成隔離。

推薦預設策略：固定正式 Role、固定正式 Secret 名稱、固定正式 Application SA 配置；在 clean reset 前證明所有舊執行環境已完全停止且不可重新啟動，暫時撤除 application 的敏感 Secret 存取並驗證生效，禁止 LOGIN、終止連線，輪替密碼，再重建、部署及恢復權限。恢復共用 SA 權限前，必須證明舊 revisions/jobs 不可重新執行，包括 tagged URL、min instances、在途 requests、job executions、其他持有同一身分的服務及外部 triggers；必要時刪除舊 revisions 或暫時移除舊工作負載。不得僅以 traffic=0 或 max/min instances=0 當作證明。

如果 Cloud Run 或 IAM 無法可靠證明上述條件，採用自動 generation-based application identity：每一代使用獨立 SA、必要時獨立 credential Secret 資源，舊身分不得讀取新 Secret、寫入新 epoch、取得新身分 token。正式配置只保存邏輯 bindings 與 identity policy；實際 generation 資源由 CI 自動管理，不要求人工維護 clean 專用配置。若連此策略也不能驗證隔離，必須 fail closed，不得 reset。不可保留一個沒有隔離能力的 fallback。Codex 必須在報告中說明採用哪種策略及證據；優先實作可驗證、最少複雜度的方案，而非同時實作兩套完整機制。

## 3. 配置契約與單一真實來源

建立通用 DeploymentConfig schema，建議沿用現有 workflow variables 並統一 `LLM_CLEAN_SQL_INSTANCE` → `LLM_SQL_INSTANCE`、`LLM_CLEAN_APPLICATION_BINDINGS` → `LLM_APPLICATION_BINDINGS`、`CLEAN_BOOTSTRAP_CONFIG` → `DEPLOYMENT_CONFIG`。實際命名須與既有契約整合，避免重複來源；可採單一非機密 JSON manifest 或既有通用 variables + 一個受控 manifest，不得兩處手動同步相同資料。

配置包含：schemaVersion；target(project, region, instance, database)；五個 application resources（host/runtime/worker/completion/reconcile）與兩個 preparation jobs；各 resource 的 DB env → logical role → Secret 名稱、application identity；owner Secret refs；非 DB Secret refs；queues、schedulers、producer inventory；journal bucket/prefix；storage epoch policy；reset allowlist；credential rotation policy。配置僅存 Secret reference，禁止存明文 DSN/password。

區分靜態 desired config 與 CI 產出的 effective bindings（image digest、實際固定 numeric Secret versions、generation、hash）。後者由 durable journal/active deployment manifest 保存，rolling 讀取已提交的 active bindings，不能重新讀 latest 造成回退或漂移。初次採用時可從現有 templates 推導，須驗證全量 inventory 與 DB role；之後版本更新由 CI 管理，不要求人工改 GitHub Variables。若舊配置和新配置同時存在且互相矛盾，拒絕執行。配置 hash、effective bindings hash 和 release SHA 必須分開且可驗證。

## 4. 部署模式與相容性

保留 `workflow_dispatch` 的 `deployment_mode=rolling-upgrade|clean-bootstrap`、deploy flag、精確 reset confirmation、required reviewer 與 prevent self-review；具體 input 名以 repo 現況為準。push main 預設 rolling；AUTO_DEPLOY_ENABLED 保持既有語義。build-only 不得修改 DB/IAM/Secrets。

CI 自動判定：比較目前 DB migration ledger、schema contract/capabilities、目標 migrations 及 release compatibility，而非只比較欄位名稱。相同且可用則直接部署；可安全增量 migration 則 rolling；不相容或無法判定則 FAILED_SAFE/NEEDS_CLEAN_BOOTSTRAP 並輸出原因。不得因 schema mismatch 自動執行破壞性 reset。操作者明確 dispatch clean 並核准即可，不要求再手動 bootstrap。空 DB 可走既有非破壞性初始化路徑（若沒有則明確要求 clean）。

## 5. Clean Bootstrap 狀態機

1. Preflight：鎖定 release SHA/digests，確認 main HEAD、核准紀錄、target、配置、journal lock、inventory、owner 權限、IAM、備援與 recovery 可行性。確認 schema allowlist、跨 schema 依賴；不可 DROP DATABASE 或未經驗證的 CASCADE。檢查無其他 deployment 或未完成 recovery。
2. Quiesce：保存 traffic、revision/job templates、queue/scheduler 原始狀態；阻斷新請求、停止所有 producers、暫停 queues/schedulers、取消或等待在途 jobs/runs，處理延遲 task；核對實際 read-back。無法確認完整 inventory 即拒絕。
3. Isolate：按第 2.2 節證明舊 workload 不可取得新憑證或寫入新 epoch；禁止 application roles LOGIN、終止所有既有 app DB sessions，驗證無重連。Preparation owner 不受影響；對外部 DB login 或共用角色不確定時 fail closed。
4. Credential preparation：以 Preparation 專用受限身分自動產生隨機密碼，寫入既有正式 Secrets 的新版本；固定 role 的密碼同步更新。DB 與 Secret Manager 不具跨系統交易，逐角色記錄不含密碼的 intent/receipt、version ID；崩潰後辨識現況、驗證新 DSN 或在隔離下安全重新輪替。禁止記錄密碼、輸出 DSN 或透過 GitHub artifacts 傳送。新憑證不得提前向舊 workload 開放。
5. Reset：將不可逆邊界寫入 durable journal，僅重建現有 allowlist（核對 `hermes_agui_host`、`hermes_agui_host_migrations`、`hermes_agui_runtime`、`hermes_agui_runtime_migrations`）；保留 instance、database、extensions、其他 schemas。確認依賴不會連帶刪除非目標物件。
6. Migration/Bootstrap：重用既有 Host/Runtime migration、grants、LLM control bootstrap；如 bootstrap 需要 app admin role，僅在已證明舊 workload 隔離後開啟新 credential，或使用適當的獨立 preparation 身分。驗證 ledger、active release、completionFence=1、graphFence=1、新 epoch（依實際 contract）。
7. Deploy：使用 immutable digests、numeric Secret versions、統一 effective bindings 更新全部 service/job templates；更新與 epoch 有關的 storage/queue 設定。確認無舊 revision/template 仍能以新憑證執行。
8. Verify/Commit：驗證新登入成功、舊密碼拒絕、舊身分不能取得新憑證（或舊 workload 已不可執行的可驗證證據）、舊 epoch task 被拒絕、各 service/job 健康、managed mode 與 DB schema 正確；原子或 CAS 提交 active manifest。
9. Resume：按依賴順序恢復原始 queue/scheduler/traffic 狀態，不得無條件啟用原先停用的資源；完成 read-back，journal 最終 DEPLOYED。保留新一代 active bindings 供下一次 rolling 使用。

## 6. Rolling Upgrade 與 recovery

Rolling 重用上述 config parser、inventory、release lock、active manifest、deployment/smoke/report utilities；維持現有 database-aware upgrade 的安全順序。一般 rolling 不輪替 credentials、不重置 schema、不改 epoch（除非既有契約明確要求），所有業務資料保留。不得重新套用初始/legacy bindings。

Reset 前若失敗，只有在證明 DB/credential 狀態一致時才可恢復舊服務；若已輪替密碼且不能安全回復，維持隔離並標記 RECOVERY_REQUIRED。Reset 後只允許 forward recovery；同一 run 不重複 DROP，不重複執行已完成的非冪等 bootstrap。保留現有 recovery dispatch、原始 run ID、journal CAS 與 approval。恢復操作須重新檢查 target、commit、配置 hash、權限、inventory；若發現不明狀態則停止。不要自動 rerun destructive jobs。Secret version 回收只能在成功且確認不再引用後另行進行；本計畫不自動刪除舊資源。

## 7. Source code 修改清單

以下為候選入口，開工時以實際檔案為準：

- `.github/workflows/llm-images.yml`：統一 config loading、模式選擇、approval、build-only 防副作用、report；移除 clean 專用人工 variables 依賴。
- `scripts/ci/clean_bootstrap.py`、`scripts/ci/clean_rollout.py`、`scripts/ci/database_rollout.py`：抽取共用 config/inventory/bindings/journal；維持獨立的模式 orchestrator；避免複製完整 deploy pipeline。
- `examples/copilotkit/server/storage/provision-clean.ts`、`clean-operations.ts`、`deployment-cli.ts`（核對實際路徑）：重構為通用 credential lifecycle、隔離驗證與 resumable receipts；沿用 DB grant/migration。
- `deploy/gcp/setup-clean-bootstrap.sh`、`provision-clean-logins.sh`、`setup-database-aware-jobs.sh`：整合為一次性通用 setup/check；移除操作者必須預先建立 clean credentials 的要求；舊 script 可保留明確 deprecated wrapper，但不得形成第二條部署路徑。
- `deploy/gcp/` 的範例 JSON、IAM 說明、runbook：改為一份通用設定範例，列出一次性 setup 與 runtime 所需最小權限。禁止 project-wide Secret accessor、Owner/Editor 等便利性廣泛授權；動態 credential 資源需要的 IAM 必須明列並限制範圍。

## 8. 既有環境採用與操作體驗

目前可能同時存在 legacy roles/Secrets、空的 clean Secret 殼、已建立的 clean roles 或不完整 IAM。提供只讀 `check`/inventory 命令，分類：未 provision、部分 provision、已 clean 成功、rolling active、recovery pending。不得假定 clean 已完成。對已存在且可驗證的正式 credentials 直接採用；對空殼、不一致或未完成 journal 明確報告，必要時由受控 workflow 修復；不得自動刪除任何現用憑證。

一次性 setup：操作者設定 WIF、最小 IAM、通用 config、兩個 preparation jobs 所需 owner refs/授權、reviewer、既有 GCP 資源；提供實際 Cloud Shell 指令與非機密輸出示例。此 setup 不得 reset DB。若需要特權管理者一次性安裝受限 SQL 函式，文件明確列出其最小權限和撤除方式。不得把 postgres 超級管理憑證長期放入 CI。

日常：`git push origin main` → CI → build → rolling deploy（啟用 auto deploy 且符合核准政策）。

重建：Run workflow → main → clean-bootstrap → deploy=true → 精確確認 `RESET copilotkit-agui/hermes`（以實際 contract 為準）→ reviewer → 自動隔離/輪替/reset/migrate/deploy/resume。第二次 clean 使用同一份靜態 config，無須再手動建立 roles、Secrets、bindings 或 SA。若需新一代實體身分，由 pipeline 產生，不由操作者維護。

## 9. 驗收矩陣（一次整合驗收）

| 案例 | 必須通過 |
|---|---|
| Build-only / auto deploy 關閉 | 無 DB、Secret、IAM 或 Cloud Run mutation |
| Rolling schema 相同 | 資料與 credentials 保留；使用 active bindings |
| Rolling 相容增量 migration | 正確升級、保留資料 |
| Rolling 不相容 | 安全拒絕，不 reset |
| Clean 缺核准或確認/target 錯誤 | 任何破壞性操作前拒絕 |
| 首次 clean（legacy 或合法既有 clean） | 同一 database、僅 allowlist 重建、active release/epoch 正確 |
| Clean → rolling | 不回退 credential versions；新資料保留 |
| Clean → clean | 同一配置可重複執行；新 epoch；無人工 provisioning |
| 舊連線 / 舊密碼 / 舊 workload | 不能寫新 DB；舊 token/identity 不能繞過隔離；測試帶 tag revision、舊 job、latest 或直接 Secret API 的風險 |
| IAM 不足、inventory 缺失 | fail closed；未驗證隔離不得 reset |
| DB rotation 與 Secret write 中間失敗 | 可辨識狀態，安全恢復或持續隔離，不洩漏密碼 |
| Reset 後中斷 / 重複 recovery | forward recovery，不重複 reset；維持原有 fence |
| Scheduler / queue 原先停用 | resume 後保持原狀；舊 epoch 任務拒絕 |
| 並行部署 / main HEAD 改變 | lock/CAS 或 stale release gate 拒絕 |
| 非目標 schema、extension、GCS 物件 | 保留；無跨 schema 意外 cascade |

測試策略：沿用 repo 現有 Python/TypeScript suites；新增集中 unit tests 驗證 config、狀態轉換與錯誤分支；以真 PostgreSQL（測試容器或本機）驗證 role、password rotation、session termination、migration/reset、第二次 clean；GCP API 用 mock/fake 驗證呼叫順序及 fail-closed。不得把 mock 結果宣稱為真實 GCP 隔離證明。產出真實 GCP 手動驗收步驟（操作者執行），包含舊身分/憑證負向測試。CI 僅保留關鍵 regression gate，不為本任務建立新的 staging 資源或重跑多套相同全量測試。

## 10. 交付及完成定義

1. 可執行 source code、workflow、共用 schema、setup/check scripts 與 tests。
2. `docs/CICD_UNIFIED_DEPLOYMENT_GUIDE.md`：完整一次性設定、現有環境採用、rolling/clean/recovery 指令、失敗診斷、最小 IAM 清單；不要求手工生成 clean bindings。
3. `docs/CICD_UNIFIED_DEPLOYMENT_REPORT.md`：變更檔案、最終配置 contract、被移除/保留的舊設定、隔離策略及證據、每項驗收結果與實際測試指令、尚未驗證的 GCP 行為、已知限制、操作指南連結。
4. 不修改 production GCP、Secrets 或 GitHub 環境設定；不觸發 production reset，不自行合併 main 或啟用 auto deploy。交付 commit/PR 供操作者審閱。

完成的判準：只有一套邏輯 production deployment configuration；首次 clean、下一次 rolling、再次 clean 三個路徑皆可依同一配置運作；無需操作者手工維護 clean 系列資源；安全隔離與 recovery 不退化。若無法證明隔離，將工作標示未完成並列出具體阻礙，而不是放寬 gate。
