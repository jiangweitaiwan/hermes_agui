# CI/CD Clean Bootstrap Recovery 修復計畫

建議檔名：`docs/CICD_RECOVERY_FIX_PLAN.md`

## 1. 專案背景

- Repository：https://github.com/jiangweitaiwan/hermes_agui.git
- Baseline Commit：`3d76c854b34c5b73dd4b86a28f9c033bb3d49d69`
- GCP Project：`copilotkit-agui`
- Region：`asia-east1`
- Recovery Operation：`46551794400`
- Deployment Mode：`clean-bootstrap`

目前 CI/CD 已通過所有 CI 測試、Image Build、Unified Preflight，但在 Maintenance 階段失敗。

```text
result: RECOVERY_REQUIRED
stage: MAINTENANCE
reason: Service stop not confirmed: hermes-worker
containment_incomplete: true
```

本次任務的目標是修復現有部署流程，完成 Forward Recovery，而非重新設計 CI/CD。

## 2. 已確認的問題

### 2.1 Service Stop 不具備冪等性

目前 `scripts/ci/clean_rollout.py` 的 `stop_services()` 對所有 Service 無條件執行：

```bash
gcloud run services update SERVICE --scaling=0
```

若指令回傳失敗，直接將 Service 判定為停止失敗，未進一步確認實際 Scaling 設定。

經人工檢查，目前三個 Service 均已達到：

| Service | Scaling Mode | Manual Instance Count | Ready |
|---|---|---:|---|
| hermes-host | manual | 0 | True |
| hermes-runtime | manual | 0 | True |
| hermes-worker | manual | 0 | False |

Worker 的既有 Revision `hermes-worker-00016-kn5` 因舊版 LLM Registry 驗證失敗，無法正常啟動：

```text
ControlError: Invalid registry configuration
Container called exit(1)
Default STARTUP TCP probe failed
```

因此，即使 Scaling 已設定為 0，Cloud Run Update 仍可能因既有 Revision 不健康而回傳失敗。

### 2.2 Containment 使用尚未初始化的 Credentials

Unified Clean Bootstrap 的執行順序中，`stop_services()` 早於：

```python
self.generation.prepare()
self.bindings()
```

但當 `stop_services()` 失敗時，`contain()` 仍會嘗試執行：

```python
self.database('isolate')
self.database('seal')
```

而 `database()` 依賴：

```python
self.credential_envs
self.bindings_hash
```

上述屬性可能尚未初始化。

這是目前 `containment_incomplete` 的可能原因，實作前應透過測試確認。

### 2.3 Recovery 與部署腳本更新的相容性

目前 Forward Recovery 要求使用原始 Release Manifest。

修復 CI/CD 腳本後會產生新 commit，但 Recovery 仍需使用原始 Operation 的 Image、Manifest、Epoch 與 Journal。

現有 Workflow 也不支援同時指定 `source_run_id` 和 `recovery_operation` 的 deploy-only Recovery。

應修復此限制，避免單純修改部署腳本就必須重新 Build Image。

## 3. 實作任務

### Task 1：修復 stop_services()

修改檔案：

`scripts/ci/clean_rollout.py`

將 Service Stop 改成以目標狀態為基礎的冪等操作。

執行邏輯：

1. 先 Describe Service。
2. 若已為 `manual / 0`，不重複執行 Update。
3. 若尚未達到目標，執行 `--scaling=0`。
4. 即使 Update 回傳失敗，仍重新 Describe Service。
5. 根據實際讀回的 Scaling 設定判定結果。
6. 若無法讀取狀態，或未達到目標設定，維持部署阻擋。

參考實作：

```python
def stop_services(self):
    failures = []

    def is_scaled_to_zero(name):
        current = self.cloud.call(
            'services', 'describe', name
        )
        annotations = current.get(
            'metadata', {}
        ).get('annotations', {})

        return (
            annotations.get(
                'run.googleapis.com/scalingMode'
            ) == 'manual'
            and str(annotations.get(
                'run.googleapis.com/manualInstanceCount'
            )) == '0'
        )

    for name in SERVICES:
        try:
            if not is_scaled_to_zero(name):
                try:
                    self.cloud.call(
                        'services', 'update', name,
                        '--scaling=0'
                    )
                except Exception:
                    # Record sanitized update failure.
                    # Verify the resulting state below.
                    pass

            require(
                is_scaled_to_zero(name),
                'Service scaling read-back failed'
            )

        except Exception:
            failures.append(name)

    require(
        not failures,
        'Service stop not confirmed: '
        + ', '.join(failures)
    )
```

以上為參考邏輯，應依現有 Cloud API wrapper、Exception 類型及診斷機制調整。

注意：

- 不得因舊 Revision 的 Ready=False 就直接判定 Scaling 失敗。
- 不得無條件忽略 Update 錯誤。
- Scaling 為 0 不代表所有 Instance 已經終止。
- 必須保留或確認既有 drain、Job cancellation、Database isolation 等驗證，確保舊執行程序不能在 Database Reset 期間寫入資料庫。

### Task 2：修復 Containment 初始化問題

修改 `contain()` 及相關初始化流程。

要求：

- Containment 必須能處理 Maintenance 各階段的失敗。
- 不得假設 `generation.prepare()` 或 `bindings()` 已執行。
- 在 Credentials 尚未初始化時，不得直接呼叫依賴這些 Credentials 的 Database 操作。
- 若已有安全且冪等的初始化或恢復方法，優先重用。
- 若無法安全執行 Database isolate / seal，明確記錄原因，維持 `RECOVERY_REQUIRED`。
- 不得為了完成 Containment 而提前執行 Database Reset。
- 已完成的 Service Stop、Queue Pause、Scheduler Pause 不應被自動撤銷。

不需要建立新的 Containment Framework。

### Task 3：修復 Forward Recovery 相容性

涉及檔案：

- `.github/workflows/llm-images.yml`
- `scripts/ci/clean_bootstrap.py`
- `scripts/ci/clean_rollout.py`
- 既有 Image Reuse 與 Manifest 驗證相關程式

目標：

允許使用最新版部署腳本，對原始失敗 Operation 執行 Forward Recovery，而不必重新 Build Image。

Recovery 應區分：

- Deployment Script Commit：目前執行部署腳本的 commit。
- Image Source Commit：原始 Release Manifest 所記錄的 commit。

重用既有 Image Reuse 相容性驗證，確認兩個 commit 之間的差異僅涉及允許的部署腳本、Workflow、測試或文件。

必須保留：

- 原始 Manifest Digest 驗證。
- 原始 Image Digest 驗證。
- 原始 Operation ID。
- 原始 Epoch。
- 原始 Deployment Journal。
- Recovery Target 驗證。
- Database Reset 的既有安全條件。
- 既有獨立審核機制。

若 Image 相關應用程式碼、Migration、Schema 或 Release Contract 已變更，不得直接視為相容。

Recovery Workflow 應能直接從原始失敗 Run 下載 Release Manifest，跳過不必要的 CI / Image Build，但仍執行必要的部署腳本測試及相容性驗證。

不得要求使用者手動修改或刪除 Deployment Journal。

### Task 4：改善錯誤診斷

目前多處 `except Exception` 會隱藏底層錯誤。

針對本次涉及的 Service Stop 和 Containment，增加經過 sanitization 的診斷資訊。

Report 至少應能區分：

- Cloud Run Update failed。
- Service Describe failed。
- Scaling read-back mismatch。
- Credentials not initialized。
- Database isolate failed。
- Database seal failed。

Service Stop Report 應記錄：

- Service Name。
- Update 是否執行。
- Update 是否成功。
- 最終 Scaling Mode。
- 最終 Manual Instance Count。
- 驗證結果。
- Sanitized Error Reason。

不得將 Secret、Token、Database URL 或其他 Credentials 寫入 Report。

不需要重新設計整個 Logging System。

## 4. 本次不實作的範圍

- 不修復舊 Worker Image 的 LLM Registry。
- 不修改 LLM Management Console。
- 不修改 Host / Runtime 業務邏輯。
- 不修改 Graph Memory。
- 不新增 GCP Service。
- 不新增資料庫或 Schema。
- 不重構整個 CI/CD。
- 不恢復目前暫時停用的 IAM denial 檢查。
- 不取消其他必要的部署安全驗證。
- 不自動恢復舊版服務流量。

舊 Worker 將在 Candidate Rollout 階段由新版 Image 取代；新版 Worker 仍必須通過正常的 Startup 與 Smoke Test。

## 5. 測試要求

只新增或調整與本次修復直接相關的關鍵測試。

| Test Case | Expected Result |
|---|---|
| Service 已為 manual / 0 | 不執行 Update |
| Service 已為 manual / 0，但 Ready=False | Scaling 驗證通過 |
| Update 成功且 Scaling 為 0 | 通過 |
| Update 失敗但讀回 Scaling 為 0 | 通過 Scaling 驗證，保留診斷 |
| Update 失敗且 Scaling 不為 0 | 阻擋部署 |
| Describe 失敗 | 阻擋部署 |
| bindings 尚未初始化時觸發 Containment | 不發生未初始化屬性錯誤 |
| Database isolation 未確認 | 不允許 Database Reset |
| 新版部署腳本搭配原始 Manifest Recovery | 相容時允許 |
| Recovery Manifest Digest 不一致 | 拒絕 Recovery |
| Image Source 不相容 | 拒絕 Recovery |

不需要新增真實 GCP Staging 環境，也不需要重新實作所有既有整合測試。

## 6. 預期 Recovery 操作

完成實作後，使用者應可在 GitHub Actions 建立新的 Workflow Run。

```text
deployment_mode: clean-bootstrap
source_run_id: 留空
recovery_operation: 46551794400
confirm_reset: RECOVER 46551794400 copilotkit-agui/hermes
deploy: true
```

Recovery 應自動使用原始 Operation 對應的 Release Manifest。

預期流程：

```text
Load Original Journal
        ↓
Verify Original Manifest
        ↓
Verify Deployment Script Compatibility
        ↓
Unified Preflight
        ↓
Maintenance Recovery
        ↓
Verify Services Scaled to Zero
        ↓
Pause Producers / Drain Executions
        ↓
Generation Preparation
        ↓
Database Isolation
        ↓
Verify Isolation / Recovery Check
        ↓
Database Reset
        ↓
Migration
        ↓
Candidate Rollout
        ↓
Smoke Test
        ↓
Commit Deployment
```

成功後由既有流程恢復正常服務 Scaling、Traffic、Queue 及 Scheduler 狀態。

## 7. 驗收標準

- 原始 `Service stop not confirmed: hermes-worker` 不再因舊 Revision 不健康而阻塞 Scaling 驗證。
- Maintenance 失敗時不再因未初始化 Credentials 產生額外錯誤。
- Database Reset 前仍能確認舊執行程序及資料庫寫入已隔離。
- 可以使用修復後的部署腳本繼續原始 Recovery Operation。
- 不需要重新 Build 相同的 Host / Runtime Image。
- 不需要手動刪除 Journal 或重建 Operation。
- 既有 CI 關鍵測試通過。
- Recovery 失敗時能從 Report 判斷具體原因。

## 8. 交付要求

Codex 完成以下交付：

1. 修改必要的 Source Code。
2. 修改必要的 GitHub Actions Workflow。
3. 新增關鍵回歸測試。
4. 執行相關測試。
5. 撰寫 `docs/CICD_RECOVERY_FIX_REPORT.md`。

Report 應包含：

- 修改檔案清單。
- 三項核心問題的修復方式。
- 測試結果。
- Recovery Workflow 的實際操作參數。
- 尚未解決的問題。
- 是否需要額外 GCP 設定。

本次只完成 Source Code、Workflow 與測試修復。不要自行觸發正式 GCP 部署或 Database Reset，由使用者手動啟動 Forward Recovery。

遵循最小修改原則，避免過度設計。