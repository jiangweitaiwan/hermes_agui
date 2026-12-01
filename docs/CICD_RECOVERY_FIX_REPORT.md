# CI/CD Recovery MVP 修復報告

日期：2026-12-01。工作區起點：`672739244950`；推送前已 rebase 至最新 `origin/main`（`3d76c854`），亦為附件提供的 image source baseline：`3d76c854b34c5b73dd4b86a28f9c033bb3d49d69`。

本次完成 Source、Workflow 與關鍵測試修復，未觸發正式 GCP 部署、Workflow dispatch 或 Database Reset。

## 修改檔案

- `scripts/ci/clean_rollout.py`：停機冪等性、containment 初始化防護、分類診斷、recovery 目標與 operation 驗證。
- `scripts/ci/reuse_build.py`：recovery 重用原始 build 的相容性驗證。
- `scripts/ci/llm_rollout.py`：recovery 入口使用既有 image reuse 驗證。
- `.github/workflows/llm-images.yml`：recovery 跳過完整 CI / build，保留部署腳本測試並下載原始 manifest。
- `tests/scripts/test_clean_rollout.py`、`tests/scripts/test_reuse_build.py`：相關回歸測試。
- `docs/CICD_RECOVERY_FIX_REPORT.md`：本報告。

## 三項核心修復

1. **Service Stop**：先 Describe，已為 manual / 0 即通過；否則 Update 後重新 Describe，即使 Update 回傳失敗也驗證實際 scaling。Ready=False 不影響 scaling 判定。Describe 失敗或讀回不符仍阻擋。`service_stops` 記錄 service、update 是否執行與成功、最終 scaling、驗證結果與分類錯誤。錯誤只保留固定原因與 exception 類型，不保存原始錯誤訊息。
2. **Containment**：僅在整個 bindings 驗證完成後標記 database credentials ready。Maintenance 早期失敗仍嘗試停服務、暫停 queue / scheduler、取消 job；未完成初始化則跳過 isolate / seal，記錄 `Credentials not initialized` 與 `containment_incomplete=true`，維持 `RECOVERY_REQUIRED`。沒有為 containment 提前 prepare 或 reset，也不撤銷已完成的暫停。isolate / seal 失敗各自記錄固定分類，繼續其他 containment。
3. **Forward Recovery**：`recovery_operation` 自動作為原始 artifact run，允許最新版部署腳本與原始 images。若同時填 source_run_id，必須等於 recovery_operation。沿用 source workflow / main / CI / build 成功證據、ancestor、部署檔案白名單、source 與目前 policy 檢查；應用碼、migration、schema、release contract 差異仍被拒絕。Report 分別保留 `image_source_commit` 與 `deployment_commit`。

原始 manifest digest 與其 image digests、operation、epoch、journal CAS、目標與既有獨立審核政策均保留。Reset 仍在 pause / cancellation / idle jobs、isolate、verify-isolation 及 recovery-check 之後。manual / 0 只證明設定，不宣稱所有 instances 已終止；資料庫隔離驗證仍負責阻擋舊程序寫入。

推送前同步發現 `origin/main` 的 `3d76c854` 暫時停用 IAM denial 檢查。本次已 rebase 至該提交，保留 main 設定，不恢復或修改 IAM denial 檢查；也不需要擴大白名單至 `deployment_security.py`。

## 驗證結果

使用專案 PM 建立隔離 dev / test 環境，透過 `scripts/run_tests.sh` 執行：

```sh
scripts/run_tests.sh tests/scripts/test_reuse_build.py tests/scripts/test_clean_bootstrap.py tests/scripts/test_clean_rollout.py tests/scripts/test_llm_image_rollout.py tests/scripts/test_unified_deployment.py -j 2
```

- 5 個測試檔案，**92 passed，0 failed**。
- 覆蓋 manual / 0、Ready=False、Update 成功與失敗後讀回、Describe 失敗、未初始化 containment、isolate / seal 分類診斷、isolation 未確認禁止 reset、相容 recovery、不相容 image source、manifest digest / target / operation 不一致。
- 在獨立原始 HEAD worktree 執行新增案例，確認舊版無法通過停機與 recovery 相容性案例；修正 fixture 後另確認 early unified containment 在舊版缺少診斷而失敗。
- `scripts/check --base origin/main --only ruff,health` 通過，0 blocking / advisory；`git diff --check` 通過。
- 全庫 `scripts/check --base HEAD`：17 checks 中僅既有 `no-tmp` 失敗，涉及未修改的 host-config、歷史報告與 verification artifacts；未為本次修復擴大修改。
- Workflow YAML 可解析。未執行真實 GitHub Actions / GCP / Cloud SQL 測試。

## 手動 Forward Recovery

先將修復納入 main，再由 GitHub Actions 的 **LLM console CI/CD** 在 main 建立新 run：

```text
deployment_mode: clean-bootstrap
source_run_id: 留空
recovery_operation: 46551794400
confirm_reset: RECOVER 46551794400 copilotkit-agui/hermes
deploy: true
```

Workflow 會下載 operation `46551794400` 的 `llm-release-manifest` artifact。不要重新執行舊 run、手動刪改 journal 或重新 build 相同 images。也可將 source_run_id 填為相同 operation；其他值會拒絕。

## 限制與設定

- 不需要新增 GCP service、database、schema 或變更部署設定格式；沿用既有 WIF、journal、deployment config 與 GitHub environment 審核政策。
- 原始 manifest artifact 必須尚未過期且可讀，原始 journal 必須存在；缺少證據會拒絕 recovery，MVP 未新增替代 artifact 儲存機制。
- 未修復舊 worker image 的 registry；candidate 仍須通過正常 startup / smoke。
- 未宣稱正式 recovery 成功；實際 IAM、Cloud Run 與 database 狀態須由手動 recovery 驗證。若尚未完成 bindings，containment 仍可能 incomplete，但原因可辨識且不會執行未初始化的 database 操作。
