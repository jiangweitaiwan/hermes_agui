# CI/CD Recovery Diagnostics 實作報告

基底：`198c77c37ea5dbeeb1c891c6ffc4379195d36f2e`。採 MVP，沿用現有 Workflow、Journal CAS、準備 Job 與安全授權；未執行 GCP Build、部署或 Production 資源操作。

## 修改檔案與修正

| 檔案 | 修改 |
|---|---|
| `examples/copilotkit/server/storage/deployment-credentials.ts` | JSON/schema 驗證、Google auth、URL、連線、鎖、receipt、隔離、Secret、登入操作的 stage/role；失敗輸出安全 JSON；連線失敗也釋放 Pool；新 Secret 寫入後驗證登入。 |
| `examples/copilotkit/server/storage/deployment-diagnostics.ts` | 共用小型診斷函式；只輸出白名單類型、代碼、HTTP status 與經審閱的固定錯誤原因，不輸出第三方 message/payload/stack。 |
| `examples/copilotkit/server/storage/deployment-cli.ts` | reset/migrate/release 等資料庫準備命令使用相同安全診斷，command 作為 stage。 |
| `scripts/ci/database_rollout.py` | Report executions 補上 stage、image、錯誤代碼、安全摘要及精確 execution 的 Logging 查詢；更新 Job 後同步記錄 image。 |
| `scripts/ci/clean_bootstrap.py` | 驗證及建立受限的 Recovery artifact 更新紀錄。 |
| `scripts/ci/clean_rollout.py` | 保留原始 intent，接受經驗證的 artifact 更新並沿用 Journal CAS 寫入。 |
| `scripts/ci/unified_rollout.py` | 核對原始 configuration hash；lease 繼續綁原始 operation source，避免新版 image commit 與既有 pending lease 衝突。 |
| `scripts/ci/reuse_build.py` | 允許 recovery/source run 不同；原有可信 workflow、main、CI gates、來源/policy/ancestor 驗證全部保留；未指定 source 時解析 Journal 的有效 build。 |
| `.github/workflows/llm-images.yml` | 優先使用明確指定的 build，否則讀取已核准的有效 build；補上 Recovery 測試及 input 說明。 |
| `examples/copilotkit/tests/deployment-credentials.test.ts`、`deployment-diagnostics.test.ts` | 例外 stage、PG/Google 代碼、JSON/schema、安全摘要及敏感資料不外洩。 |
| `tests/scripts/test_reuse_build.py`、`test_clean_rollout.py`、`test_recovery_artifact.py` | 原映像、不同 build、拒絕條件、更新後再失敗再續跑，以及實際 Job image/身分與 Report。 |

另檢查 Host migration、candidate deployment、compatibility verification：Host migration 未捕捉並吞掉例外；candidate/compatibility 既有安全失敗處理保留，沒有擴大成全專案 logging 重構。

## 安全錯誤範例

下例是測試注入，並非已確認的 Production 根因：

```json
{"event":"credential_preparation_failed","stage":"prepare_login","logicalRole":"hermes_host","errorType":"DatabaseError","errorCode":"42501","httpStatus":null,"reason":"Insufficient PostgreSQL privilege","recoveryRequired":true}
```

```json
{"event":"credential_preparation_failed","stage":"receipt_read","logicalRole":null,"errorType":"GaxiosError","errorCode":null,"httpStatus":403,"reason":"Google API request failed (HTTP 403)","recoveryRequired":true}
```

未知錯誤不採信原始 message；主動拋出的已知 receipt/DSN/安全條件有固定、安全 reason。不得輸出密碼、DSN、Secret payload、Token、Authorization、完整 HTTP/SQL 參數。Log 不新增 framework。

Report 的 `executions` 保留原格式並增加 `stage`、`image`、`error_code`、`reason`、`logging_command`。查詢指令按 job/execution 篩選；不額外呼叫 Logging API，因此不需要新增讀 Log 權限，也不會讓 Logging API 錯誤蓋過原始失敗。Cloud Run condition 的任意 message 不寫入 Report。

## Recovery Artifact 更新機制

1. 經現有 deploy-only 來源驗證：同 repository 的 `llm-images.yml`、main、成功的 `ci / verify` 與 build、未過期 manifest、commit/digest/policy 與目前部署來源相容性檢查。
2. 明確填入 `source_run_id` 才能改換 artifact；依原授權規則要求 main dispatch、deploy enabled、確認字串及獨立審核（若政策啟用）。未放寬原授權。
3. 比較原始 project/database/instance、operation、configuration hash。已完成部署不可 Recovery。
4. 必須存在 `CREDENTIAL_RESOURCES_READY` 歷程；只接受已知的破壞性操作前階段與 preflight/isolate/verify-isolation/recovery-check/seal 操作。任何 destructive boundary、reset/migrate/release 記錄、reset commit、candidate 記錄或未知階段皆拒絕換映像。既有 receipt 的 operation/configHash 必須相符。
5. 原 `intent`（operation、epoch、source、target）不變，Credential Generation 仍取原 operation。保留 `original_manifest`（原 digest、commit、images、source run），在 `artifact_updates` 記錄前後 digest/images、新 commit/source run、recovery run、UTC timestamp，並設定 `effective_source_run_id`。沿用原 Journal object 與 GCS generation CAS，不重建 Journal。
6. Job 執行前既有 `update_job` 會更新 digest 並讀回驗證；配置 hash 仍核對 Service Account、Secret/env、Cloud SQL 等，僅 image 可變。Report image 與更新值同步。
7. 再失敗後，未填 source 的 Recovery 使用 `effective_source_run_id`；舊 Journal 無此欄位則回退原 operation build。原映像 Recovery 仍允許既有的破壞性操作後流程，只有「換 artifact」受新窗口限制。

部署 lease 的 pending release 保留原 source，完成後的 active release/images 使用本次 artifact，兩者分別代表 operation 與實際交付結果。

## 測試結果

- Python：透過 `scripts/run_tests.sh` 執行上述 6 個部署測試檔，**104 passed**。
- TypeScript：`npx --no-install vitest run tests/deployment-credentials.test.ts tests/deployment-diagnostics.test.ts`，**9 passed**。
- `npx --no-install tsc --noEmit`：通過。
- 回歸紅綠驗證：在獨立的原始 commit worktree 執行新增行為測試，新 artifact 狀態機測試因原 manifest 限制失敗；3 個 JSON/PG/Google 診斷測試因沒有 failure log 失敗。修正版本全數通過。
- `python scripts/check`：17 項中僅 `no-tmp` 失敗，8 個命中均在未修改的 `host-config.yaml`、既有 CI/CD 報告及歷史 graph-memory verification artifacts。code health：0 blocking、0 advisory；其餘檢查通過。沒有為此次工作修改既有 baseline 或無關檔案。
- `git diff --check`：通過。

測試使用 fake cloud/既有架構，沒有新增 GCP staging。已涵蓋原映像 Recovery、新映像核准、錯誤來源/gates、target/config/receipt 不一致、破壞性與未知歷程拒絕、operation/epoch 不變、更新後再失敗續跑及 Job digest/Service Account。

## Build 與 Deploy-only Recovery

先將修正經審閱合入 main；此工作未替使用者 push、merge 或觸發 Workflow。

1. 先做 build-only：

```sh
gh workflow run llm-images.yml --repo jiangweitaiwan/hermes_agui --ref main \
  -f deployment_mode=rolling-upgrade -f deploy=false
```

2. 等 `ci / verify`、build 成功並確認 `llm-release-manifest` artifact 存在，取得新的 Build Run ID。
3. 明確執行既有 Operation Recovery：

```sh
gh workflow run llm-images.yml --repo jiangweitaiwan/hermes_agui --ref main \
  -f deployment_mode=clean-bootstrap \
  -f source_run_id=<新的BuildRunID> \
  -f recovery_operation=46551794400 \
  -f 'confirm_reset=RECOVER 46551794400 copilotkit-agui/hermes' \
  -f deploy=true
```

4. 完成既有 Environment approval（若要求）。下載 `llm-deploy-report`，確認 `artifact_updates`、`effective_source_run_id`、operation/epoch 不變及 preparation execution 的 image。若再次失敗，直接使用對應 `logging_command` 查看安全 stage/code/reason。
5. 若 artifact 未再更換，後續 Recovery 可省略 `source_run_id`，保留相同 recovery_operation/confirm_reset；如需換另一個 build，仍須重新明確指定並通過窗口驗證。

## Operation 46551794400 的結論與限制

依計畫記載，其失敗點為 `CREDENTIAL_RESOURCES_READY` 後的 Credential Preparation；**此情境已支援以新版 Image 繼續原 Operation**，不需新增 SA/Job/Service 或手動修改 Journal、Secret、Job image。現有 `DEPLOYMENT_CONFIG`、IAM、AUTO_DEPLOY_ENABLED、approval 設定仍須有效且與原 configuration hash 相同。

**尚未線上證實該 Operation 當前可通過所有檢查**：本次未讀取 Production Journal/receipt 或實際執行 GCP。若實際 Journal 已進入破壞性階段、configuration hash 不同、歷程缺少必要證據，或新版 manifest/gates 不可信，會安全拒絕更新，不應手動刪除 Journal 或重新啟動 clean-bootstrap 來繞過。

此修改改善診斷並解除受限的映像更新阻塞；未確認或修正目前 Production Credential Preparation 的實際根因。下一次錯誤的結構化 Log 才能辨識 PostgreSQL、IAM、Secret Manager 或 GCS 的具體失敗位置。Build artifact 若過期仍須提供新的可信 build；不建立通用跨版本相容框架。
