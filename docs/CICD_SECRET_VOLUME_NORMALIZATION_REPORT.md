# CI/CD Secret Volume Normalization 修正報告

Base commit：`2e823bf76cf81221c806af9e39e77a275c93f338`。

## 修改範圍

- `scripts/ci/secret_volumes.py`：新增 `normalize_secret_volumes` 與限縮的 `legacy_volume_witness`。
- `scripts/ci/llm_rollout.py`：`config_value`、`config_hash` 共用 Volume 正規化；`approved_config` 保留完整舊 hash 的精確比對。
- `scripts/ci/generation_credentials.py`：`legacy_preparation_witness` 保留舊 hash 演算法；`recover_preparation` 驗證 Runtime Config pin、歷史完整 hash，沿用既有 Journal CAS。
- `tests/scripts/test_preparation_recovery.py`：新增 Volume、read-back 與 Recovery regression tests，並擴充 unified preflight 案例。

## Normalization 規則

在副本上建立唯一 Volume name → definition 對應，收集所有 Container 的掛載引用。Secret Volume 以引用圖（Container index 與 mount path）建立穩定名稱，同步替換 VolumeMount name。排除無任何 Container 引用的 Secret Volume，依名稱排序 Volume 陣列。其他 Volume 即使未掛載亦保留。

保留完整 Secret definition 與 VolumeMount 設定，包括 Secret name、version、items、file path、mode、mount path、subPath、readOnly；不移除未知設定。所有 Container 都參與引用圖，因此其他 Container 仍掛載的舊 Volume 不會被忽略。重複名稱、失效引用、重複或重疊 mount path、正規名稱衝突、Secret 與其他來源混用的 Volume definition 均阻擋。

Preparation read-back 經 `preparation_resource_differences` 使用相同正規化且包含 Image。一般 config hash 沿用既有 Image 獨立驗證政策，沒有改變既有 metadata、env 或其他欄位的比較政策。`hermes-database-prepare`、`hermes-runtime`、`hermes-worker` 的共用 config 比較都會套用本修正。

不呼叫 GCP 清理或改名 API；正常部署既有的 Job update 行為不變。

## 既有 Journal 相容性

舊 hash 不直接轉成目前線上 hash。先嘗試原有完整 hash witness；若存在一致的 Runtime Config pin，再從殘留未掛載 Secret Volume 取得歷史名稱，在記憶體內重建單次改名之前的配置。候選必須與實際配置有完全相同的正規化語意，再用原演算法比對已核准的完整歷史 hash（包含既有 env 順序相容處理）。

對 operation `46551794400`，測試模擬 `runtime-config-zej-duq` version 1 殘留、`runtime-config-dur-nox` version 8 掛載 `/etc/hermes`，透過更新前名稱／更新後 version 8 的預期完整 hash 驗證，而非信任目前 Template 本身。保留 operation、version 8 pin 與 credential receipt。

成功後沿用 `save()` 的 Journal generation precondition CAS 記錄 normalized hash 與 historical witness；CAS 成功後才更新記憶體中的 recovery record。歷史名稱缺失、完整 hash 無法重建、pin 不符或其他 drift，皆 fail closed，輸出既有 `no trusted historical template/hash witness` 或更具體的 pin 診斷。沒有手動 hash override，也不需要刪除 Journal。

此相容處理刻意限於可證明的 Preparation Recovery；其他資源的舊 Journal 只有完整舊 hash 精確吻合或既有 normalized hash 核准時才通過。

## 驗證

使用 Python 3.14.9 與專案規定的 `scripts/run_tests.sh`，執行以下 12 個部署相關測試檔：

`test_preparation_recovery.py`、`test_unified_deployment.py`、`test_llm_image_rollout.py`、`test_clean_rollout.py`、`test_clean_bootstrap.py`、`test_recovery_artifact.py`、`test_reuse_build.py`、`test_old_credential_override.py`、`test_legacy_host_grant.py`、`test_cicd_integrity.py`、`test_llm_release_manifest.py`、`test_event_queues.py`。

- 最終結果：**262 passed、0 failed、3 skipped**（12 files），其中 Preparation Recovery 測試檔為 48 passed。
- base 的 `llm_rollout.py` 上執行新增 read-back regression，確實以 `Preparation binding update read-back mismatch` 失敗；修正後通過。
- 涵蓋 Secret 改名、未掛載舊 Volume、Volume 順序、version/name/path/file/mode/subPath/readOnly 差異、失效引用、重複與不明確關係、sidecar 引用、非 Secret 定義、Service Account、Image、command、完整舊 Journal witness、pin、不足證據與其他 drift、CAS 及 unified preflight。
- `scripts/check --base 2e823bf76cf81221c806af9e39e77a275c93f338`：**16 checks 通過，僅 `no-tmp` 失敗**；code health 為 0 blocking、0 advisory。既有 `no-tmp` 違規位於未修改的 `host-config.yaml`、歷史報告與 artifacts；未以擴大修改範圍來繞過。
- `git diff --check` 通過。未執行整個 repository 測試全集或需要 disposable PostgreSQL／Node build 的完整 offline CI，因此不宣稱所有 CI 已通過。

所有雲端呼叫均由測試替身隔離；沒有讀取實際 operation Journal 或執行 production recovery，因此線上 read-back 與 reset-preflight 成功仍須由下一次正式 Recovery 確認。

## Image 與下一次 Recovery

無須重新 Build Image：修改的是 checkout 的部署 Python scripts，既有 deploy-only workflow 會測試並執行目前 scripts，可沿用原核准 artifact 的 immutable Image。

1. 將修正合併到 `main`，先讓 CI 通過。
2. 在 `LLM console CI/CD` workflow 選 `main`，沿用既有輸入：
   - `deployment_mode`: `clean-bootstrap`
   - `recovery_operation`: `46551794400`
   - `confirm_reset`: `RECOVER 46551794400 copilotkit-agui/hermes`
   - `deploy`: `true`
   - `source_run_id`: 沿用該 operation 已核准的 build artifact；若留空，沿用既有 Recovery artifact resolver，不指定未核准的新 artifact。
   - 其他既有 override 授權依該 operation 原設定，不新增任何參數。
3. 檢查報告中的 historical witness／normalized hash、Runtime Config version 8、Preparation read-back，接續既有 credential receipt 流程進入 reset-preflight。
4. 若無可信歷史 hash witness，停止並調查經驗證的歷史 Template 證據；不新增 observed hash、不刪 Journal、不手動清理 Volume。

本次未修改 DEPLOYMENT_CONFIG、IAM、Generation Service Account、DB Credentials、Runtime Config Secret 內容、應用 Image 或 workflow inputs，亦未執行線上部署。
