# Stateful Codex Deployment MVP 實作報告

日期：2026-12-13（UTC）  
Base／驗證來源：`f879dccef3faa01daba8ffa34e308f6884c7af1d` 加本次 working-tree 修改。  
工作分支：`codex/stateful-deployment-mvp`。`git ls-remote origin refs/heads/main` 核對時 main 等於指定 base。

## 結果與範圍

- **Repo Part 1–4 實作完成**：正式 runbook、Desired State、唯讀 discovery、差異部署／report 維護契約已落地。
- **Repo 靜態與隔離 helper 驗證完成**，不是完整 Basic CI PASS。
- **GCP 唯讀驗證未完成**：本環境找不到 `gcloud`；未嘗試讀取正式 Secret 值或連線正式 DB。
- **實際部署驗證未完成／NOT_COMPLETED**：本次沒有 production rollout 授權，未執行 Cloud Build、migration、Run update、IAM／Secret／queue／scheduler 修改或寫入 smoke。
- 未新增 deploy CLI、controller、journal、state machine、recovery ID、部署資料庫或 CI/CD framework。Codex 仍是比較與執行者。

## 修改檔案

| 檔案 | 結果 |
|---|---|
| `docs/CODEX_DEPLOYMENT.md` | 唯一正式指南；保留原生建置／遷移／fresh installation；以 target/desired/live 比較、決策矩陣、測試重用、選擇性 rollout/smoke、中斷重盤點取代版本追加模式 |
| `CODEX_DEPLOYMENT.md` | 簡短 redirect；有效的 2048、Inspector、Parser/Matcher、checkpoint、Graph smoke 規則已移至正式指南，歷史操作留 Git／既有 reports |
| `deploy/gcp/deployment.state.json` | 新增 schemaVersion 1 Desired State；拓撲、image mapping、source-derived inputs/SQL、配置／Secret resource 契約與 preserve 政策 |
| `deploy/gcp/deployment.config.example.json` | 整合後刪除；全 repo 搜尋未發現執行程式消費端，僅舊計畫文件提及，不修改歷史計畫 |
| `scripts/deploy/preflight.sh` | 唯讀 JSON discovery，明確 project/region；服務與 revisions、Job templates/executions、recent/ongoing builds、Tasks/Scheduler；排除 literal env、HTTP headers/body、build substitutions |
| `AGENTS.md` | 唯一正式入口、規格原地維護、source-derived 不重複清單、最小差異部署、reports 非控制輸入及禁止新框架契約 |
| `deploy/gcp/README.md` | 指向唯一 runbook 與 Desired State；移除過時逐版本操作、舊 CI/CD smoke 指示；保留 fresh installation、pool budget、backup、資料保留與安全限制 |
| 本報告 | 實作、決策、證據與未驗證事項 |

`build.sh`、Cloud Build、migrators、SQL/grants、`scripts/test.sh`、`scripts/acceptance.sh` 均未修改。

## 最終 Desired topology 與政策

下列是 repository 宣告的期望拓撲；不是本次 GCP actual-state 核對結果。

| 項目 | Desired |
|---|---|
| Project / region | `copilotkit-ag-ui` / `asia-east1` |
| Registry / build source bucket | `asia-east1-docker.pkg.dev/copilotkit-ag-ui/hermes` / `copilotkit-ag-ui-hermes-data` |
| Host image consumers | `hermes-host` service；`hermes-completion`、`hermes-reconcile` jobs |
| Runtime image consumers | `hermes-runtime`、`hermes-worker` services；`hermes-runtime-migrate` job |
| SQL | instance `hermes-db`、DB `hermes`；source SQL 與兩個 PostgreSQL name/sha256 ledgers 比較 |
| Delivery | `hermes-memory`；既有 worker/completion/reconcile 三個 schedulers |
| Frontend | Vercel main automatic deployment |
| Compatibility | 2048 embedding；保留相容 Active Release／published prompts／run pins |

資源與 image mapping 為 managed；migration、build inputs、task contract 為 source-derived。
未指定 scaling、IAM、env、Secret numeric pin、schedule、原有 delivery pause 為 preserve。
未知資源只報告。Secret 契約列資源名稱及 consumer，不保存值或歷史版本；owner migration
script/DSN 必須另查，不能依 image 更新直接執行。配置範例是契約參考，不是 live config。
Required references 依原 runbook／managed source contracts 整理，仍須於首次實際部署前
核對 consumer 的真實 mounts、env references、entrypoint、service account 與權限。

## 決策範例與 Scenario 驗證

以下為人工 dry-plan review，沒有新增決策程式模擬 Codex，也沒有對 production 製造故障。

| Scenario | 假設 observation / 差異 | 最小 plan 與驗證結果 |
|---|---|---|
| A NO_OP | target build inputs 等價、可信 digest/test evidence、serving resources 健康一致，ledger/schema/grants 相符 | SKIP 全部 build/update/migrate/config；不改 revision、IAM、Secret、queue。規則已檢查；**live no-op 未驗證** |
| B FRONTEND_ONLY | Vercel-only 路徑；backend embedded assets/API 相容且允許保留 | 驗證 Vercel target SHA/API；零 GCP build/update。**有條件成立**：Runtime Dockerfile 也 COPY frontend，不能單看目錄就判斷 Runtime 無影響 |
| C RUNTIME_ONLY | Runtime-only code 改變；Host 生成 contract 與其他 inputs 不變；無 pending SQL | BUILD/REUSE Runtime；只 UPDATE 不同的 Runtime/Worker/migration Job image；Host family SKIP；migration Job 不 execute。既有雙 image build 仍可執行，但不擴大 rollout |
| D ADDITIVE_SCHEMA | tracked 新 SQL 不在可信 live ledger；既有 checksum/schema 相符 | migration integrity + disposable PG tests、backup、相容性決定 drain/fence/order；既有 owner migrator/grants；核對 ledger/schema/資料保留；未知 ledger 不當成空集合。**未實際套用 SQL** |
| E PARTIAL_DEPLOYMENT | Runtime 已 target 且健康、Worker 舊 digest；其他資源已相符 | SKIP Runtime，僅補 UPDATE Worker；若 migration Job 也落後才更新其 image；成功 SQL 依 ledger SKIP；不讀歷史 report 恢復。未知 fence／running execution 停止診斷 |

本次修改未變更應用程式、Dockerfile、lockfiles、shared contracts、SQL/grants 或 Cloud Build。
檢查 Host Dockerfile COPY 與 Runtime context 後，這次 repo 規格／preflight 修改不要求發布新 backend image。
這不等於證明目前 production 已符合 base，也不構成 live NO_CHANGE 驗收。

## 實際測試證據

| 檢查 | 結果 |
|---|---|
| `python3 -m json.tool deploy/gcp/deployment.state.json` | PASS |
| JSON topology/reference consistency 檢查 | PASS：全部 services/jobs image 指向既有 image key；全部 managed consumers 有配置契約；三個 Job executeOnImageUpdate=false |
| `bash -n scripts/deploy/preflight.sh scripts/deploy/build.sh` | PASS |
| `python3 -m scripts.ci.migration_gate` | PASS，scope=`SQL integrity only`；未變更歷史 SQL/grants |
| 隔離 fake-gcloud 執行 preflight | PASS：11 次唯讀呼叫；涵蓋 revisions/executions；每次明確 project + region/location；未呼叫 update/execute/deploy/create/delete/pause/resume/submit/update-traffic |
| fake-gcloud discovery failure | PASS：首個 services list 回傳 17 時 script 回傳 17，未繼續；避免 process substitution 吞掉 API failure |
| `git diff --check` | PASS |
| 相對 Markdown links（修改的入口文件） | PASS，排除歷史文件／動態 URL；無缺失檔案 |
| `bash scripts/test.sh` | **NOT RUN（啟動被前置條件阻擋）**：`HERMES_PYTHON: PM-built interpreter required`；沒有 PM-built test interpreter 或配置好的 disposable PG，不宣稱 Basic CI PASS |
| Full Acceptance／dependency audit／Cloud Build | NOT RUN |

隔離檢查與暫存輸出位於 ignored `work/deployment/`，不作部署控制輸入。
本次沒有修改 application code；未為文件重構擴大安裝整套應用／資料庫環境。

## 尚未驗證與後續實際部署前必做

1. 在有 gcloud／批准唯讀 DB 存取的環境盤點 Actual State：serving revisions/digests/traffic、config references、SA、mounts、Jobs/executions、queue/schedulers、fences、pending work。
2. 核對 Cloud Build/source identity、Artifact Registry immutable provenance、完整 inputs 與 exact target 的 CI 證據；本次沒有已驗證可重用的 live digest。
3. 核對兩個 live ledgers 的 SQL checksum、schema/grants 與 Active Release 相容性；無權限不能認定無 pending。
4. 以真實 gcloud 驗證 JSON projection 格式與 GCP API 行為；fake-gcloud 只證明 shell 控制流程／讀取範圍，不證明真實 API 輸出。
5. 在準備好 PM interpreter／disposable PG 的環境執行 Basic CI；需要的 provider/GCS/Tasks/Graph、健康與背景 Job 完成測試依實際變更執行。
6. 下次真實且已授權部署再完成 A–E 適用的 live rollout 驗收、Vercel target verification 與歷史 JSON report。不要為驗收建立無用資源或破壞 production。

## 與計畫差異

- 不做 selective build：保留既有雙映像建置與跨元件測試，優先 selective deployment，符合條件式 MVP 範圍。
- 沒有 live GCP 盤點／正式 rollout：缺 gcloud 且未授權 production 修改，明確列為未完成。
- Frontend-only 不能無條件跳 GCP：現有 Runtime Dockerfile 包含 frontend assets，已加入完整 inputs／API 相容性檢查條件，避免錯誤宣稱等價。
- 未產生虛構 DEPLOYED／NO_CHANGE JSON：此次是 repo 實作報告；實際部署時才依正式 runbook 在 `docs/deployments/` 新增歷史證據。
