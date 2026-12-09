# OpenRouter LLM Management MVP 實作報告

日期：2026-12-09。基準：`94a0fc5`。本次僅實作與本機驗證，未執行正式部署。

## 實作範圍與檔案

- `examples/copilotkit/server/llm/config.ts`、`control-contract.ts`：固定官方 endpoint、手動 Model ID、僅 OpenRouter 的 allowlist 例外，以及 deployment-owned `credentialSecret`。
- `hermes_agui/core/llm_registry.py`、`managed_llm.py`：相同模型格式、endpoint、capability、Embedding 限制與 Host policy 驗證。
- 新增 `examples/copilotkit/server/llm/credentials.ts`、`hermes_agui/core/llm_credentials.py`：使用既有 ADC / Google Auth 呼叫 Secret Manager REST，不增加依賴套件或 credential cache。
- `server/llm/providers/openai-compatible.ts`、`client.ts`、`playground.ts`：非同步 credential 注入與共用解析，保留 static keyEnv、現有 Provider Adapter、JSON schema 與 fallback/retry 行為。
- 新增 `server/llm/openrouter-validation.ts`：bounded synthetic JSON / streamed tool-call probes。
- `server/llm/control-store.ts`：Draft 引入 approved providers、發布前金鑰版本驗證、執行時附加部署 credential reference。
- `server/llm/control-api.ts`：管理金鑰 API、metadata、未選模型時的 connection test。
- `hermes_agui/core/service.py`：每次 Managed OpenRouter Run 讀取最新 Secret version，必要時重建 native client。
- `frontend/LLMManagement.tsx`：Providers 金鑰表單及 Tasks 手動模型輸入。
- `deploy/gcp/{runtime.managed.example.json,host.managed.example.yaml,README.md}`：approved provider、Secret resource、IAM 與 rollout 說明。
- 新增測試：`tests/llm-openrouter.test.ts`、`tests/llm-openrouter-api.test.ts`、`tests/browser/llm-openrouter.spec.ts`（均位於 `examples/copilotkit`）、`tests/hermes_agui/test_openrouter_managed.py`。
- 新增 `examples/copilotkit/playwright.openrouter.config.ts`，以既有測試頁與 Mock API 驗證 UI，無新服務或大型 acceptance pipeline。

## 最終架構與 Credential Resolution

`llmControl.credentialSecret` 是部署設定的完整 Secret resource，例如
`projects/PROJECT/secrets/hermes-llm-openrouter-api-key`，不接受前端提供 Secret ID。
Runtime / Worker / Host 使用同一 Secret，scope 為整個 deployment。

管理 API 先向官方 `GET https://openrouter.ai/api/v1/key` 驗證輸入，成功才向 Secret Manager
新增版本。驗證與寫入錯誤均清理 upstream 錯誤，不回傳完整或部分金鑰。讀取失敗不使用 ambient OpenRouter key。
金鑰不進入 DB、Draft、Release、fingerprint、audit、localStorage；前端僅暫存於 password input，成功後清空。

Runtime / Worker 的 `ControlStore` 從已驗證 Release 建立執行 context，附加 policy 的 Secret reference，
該 reference 不寫入 snapshot。Graph provider 每次請求解析最新金鑰；Playground、synthetic probes 使用同一解析邏輯。
既有 Prompt Regression 是 deterministic corpus，沒有額外 LLM 呼叫需要接線。

Host 每個新 Run 讀最新 Secret version，將 key 注入既有 `native_settings()`，使用 `custom` native provider
與固定 OpenRouter URL。Client identity 加入 Secret version；相同 Session / Release 在 rotation 後會重建 client，
保留原生 transcript。執行中的 Run 可使用原 key 完成。Release / rollback 固定模型與 prompt，金鑰版本不被 pin。

Static execution、metadata、control probes / playground 與其他 openai-compatible provider 仍沿用既有 keyEnv；Vertex 維持 ADC。
Managed mode 才執行 Secret-backed OpenRouter release probes 與版本失效檢查，static release 維持原有僅控制面的語意。
未使用 OpenRouter 時，不讀取其 Secret，不影響 Vertex 啟動或執行。

## Registry 與發布驗證

僅 deployment-approved、ID 為 `openrouter`、driver 為 `openai-compatible`、URL 完全相符的 Provider
可接受未預列的 Model ID。格式為 1–200 字元的 ASCII 識別字，可含 `. _ : / -`，不可空白或含 URL query。
Python / TypeScript 使用同一規則，維持其他 Provider allowlist、capability、fallback、snapshot integrity 與 Embedding protection。
六個非 Embedding role 可選 OpenRouter，`graph_embedding` 不開放。

GET Draft 會補上 policy 新增的 Provider，管理員正常 Save Draft 後即可驗證發布；不改 active release、歷史或 DB schema。
Validate 對候選中的 OpenRouter 模型依「Model + native/JSON capability」去重，最多 16 組，
每組 timeout 5 秒、無 retry、最多 128 output tokens。Agent 必須收到有效 SSE tool-call，普通 chat 成功不足以通過。
JSON request 保留 `response_format: json_object`，僅 OpenRouter 額外設定 `provider.require_parameters=true`。

Validation 保存於原有 immutable evaluations，suite key 包含 Secret version 的 hash。
Publish 使用目前 version 對應的 validation，rotation 後必須重新 Validate。
沿用 draft revision、candidate hash、generation、Release pinning 與 rollback。

## API / 前端

- 新增 `PUT /api/admin/llm/providers/openrouter/credential`，body `{apiKey}`，回覆 `{providerId:"openrouter",configured:true}`。
- 沿用 authentication、deployment administrator、same-origin、rate limit、bounded request body 與 `Cache-Control: no-store`。
- Providers metadata 保留舊欄位，新增 `modelInputMode` 與 `supportedRoles`，credentialAvailable 表示是否可讀取已設定的 Secret。
- 已設定 key 但 Draft 尚未使用 OpenRouter 時，connection test 可直接驗證該 key，無需硬編碼預設模型。
- Providers 顯示唯讀 URL、password 欄位、Save API Key 與原 Synthetic probe；失敗不顯示成功狀態。
- Tasks 的 OpenRouter 使用 Model Name input；Vertex 保留 approved model select。修改清除 validation，不自動 Publish。
- Timeout、Retries、Max Tokens、Fallback 與 Embedding 唯讀介面保留。

## 測試結果

命令中的 Python interpreter 使用環境既有 `/workspace/scratch/hermes-agui/test-env/bin/python`，沒有安裝新套件。

| 驗證 | 指令 / 結果 |
|---|---|
| Node 完整 suite | `HERMES_PYTHON=… npm test -- --maxWorkers=2`：268 PASS、37 既有 SKIP；其後新增的 6 個案例另由下列 focused suite 驗證 |
| 最後 Node focused | `vitest run tests/llm-openrouter.test.ts tests/llm-openrouter-api.test.ts tests/llm-control.test.ts tests/llm-prompts.test.ts tests/llm-managed-startup.test.ts --maxWorkers=2`：28 PASS |
| Python 相關回歸 | `HERMES_PYTHON=… HERMES_TEST_FILE_RETRIES=0 scripts/run_tests.sh -j 2 tests/hermes_agui/test_openrouter_managed.py tests/hermes_agui/test_llm_registry.py tests/hermes_agui/test_managed_llm.py tests/hermes_agui/test_managed_instruction.py`：14 PASS |
| 最後 Python OpenRouter | 以相同 runner 重跑 `test_openrouter_managed.py`（包含最後新增的 Secret read 測試）：3 PASS；合計 15 個不同 Python 案例通過 |
| 前端 headless Chromium | `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium playwright test --config playwright.openrouter.config.ts`：1 PASS；使用真實前端、Mock API |
| Build | `npm run build`：PASS，包含 TypeScript typecheck；保留既有 large-chunk warning |
| Deployment examples | Python registry / policy 解析 PASS，Host 與 Runtime OpenRouter approval 完全相同 |
| Ruff / diff | 變更 Python 檔案 `ruff check` PASS；`git diff --check` PASS |
| Repository checks | `python scripts/check --base origin/main`：原有 no-tmp 六處失敗，另發現本次 credential catch 與 scratch log size 問題；後兩項已修正，`--only health,blob-size --base origin/main` PASS（0 blocking / 0 advisory） |

相同行為 probe 在基準 `94a0fc5` 回覆 `Model is not approved: agent_primary (openrouter/vendor/new-model)`，
目前版本接受同一 deployment-approved provider 與手動模型；此為實際 candidate 行為差異，非 import failure。

原有 no-tmp 六處位於未修改的 `host-config.yaml` 與 `artifacts/graph-memory-v2-part-1/verification/` 歷史記錄。
不為本次功能改寫歷史驗收或主機設定。Python runner 初次受沙箱對 `/var/tmp` 的寫入限制阻擋，
使用同一 runner 在允許該測試目錄寫入的環境重跑後通過，沒有繞過測試 isolation。

Mock 測試涵蓋：admin / anonymous / member / origin 邊界、無效 key 不覆寫、Secret write failure、
response / audit 不含 key、metadata、manual model 與 Python/TS 一致性、endpoint / embedding / other-provider 限制、
JSON routing、streamed tool-call probe、過期 version 拒絕 Publish、金鑰新鮮讀取及原生 Session rotation 保留歷史。

## 尚未驗證

環境沒有 `OPENROUTER_API_KEY`，未執行真實 OpenRouter streaming、tool calling、Graph Parser、有效 key 輪替。
未執行真實 Secret Manager / ADC / IAM、跨 Cloud Run instances、Runtime / Worker 雲端取 key、
真實模型混用與 GCP Publish / Rollback 驗收。本輪沒有可用 disposable PostgreSQL，因此相關既有 DB acceptance
依原 suite 條件跳過；發布版本失效以 Mock store 測試，不能視為真實 PostgreSQL 驗收。
前端測試使用 Mock API，不將其描述為真實 GCP 或 DB E2E。

## GCP 設定與部署

依 `deploy/gcp/README.md` 的 OpenRouter 段落：

1. 建立專用空 Secret；不與其他產品功能共用。空 Secret 不影響既有 Vertex 啟動。
2. 對 Runtime / Host / Worker 各自授予該 Secret 的 `roles/secretmanager.secretAccessor`；
   僅管理 API 的 Runtime 額外授予 `roles/secretmanager.secretVersionAdder`。
3. 若共用 Service Account，這些權限也共用；本次不重構身分架構。
4. 更新 Runtime / Worker 與 Host 的 approved provider 及同一 credentialSecret；沿用既有 GCP extra / ADC。
5. 沿用既有 maintenance drain、consumer fence、image rollout；先部署所有相容 consumer，再啟用 OpenRouter Release。
6. 保留 active release、資料、Embedding index，不 clean bootstrap、不重置 DB、不新增 SQL migration。
7. Providers 儲存 key → Tasks 選 Provider / Model Name → Save Draft → Validate → Publish。
8. 在 staging 使用 synthetic 資料補完前述真實驗收，再按既有流程部署正式環境。

## MVP 取捨

- Secret Manager REST 沿用已安裝的 Google Auth，沒有新增 SDK、credential framework 或 cache。
- 不新增 SQL migration：credential audit 使用既有允許的 `probe` action，reason 明確記錄
  `credential_update openrouter: succeeded/failed`；事件已有 actor 與時間欄位。
- 為保持既有 evaluations immutable，將 Secret version 綁在既有 suite key，而非增加資料表。
- Validate 每次檢查候選中所有 OpenRouter 模型並去重，簡化「新增或變更」追蹤；會產生少量額外 synthetic calls。
- 本次沒有 model catalog、任意 endpoint、per-Bot key、Embedding migration、新服務或 CI/CD 重構。
