# Deploy-only 實作報告

基準：`67fd564191567d00ffeb6654167644e1ea455b9a`。

## 修改檔案

- `.github/workflows/llm-images.yml`：新增 `source_run_id`；CI/Build 在重用時 skipped；Deploy 明確區分正常成功與重用 skipped，拒絕來源與 recovery 同時設定；保留 deploy、main、AUTO_DEPLOY_ENABLED、environment、WIF、concurrency 限制。重用時在授權雲端前執行部署測試。
- `scripts/ci/reuse_build.py`：驗證數字 Run ID、同 repo/workflow/main、最新 attempt 的 CI/Build 成功、未過期 artifact、Manifest commit；檢查祖先關係與明確檔案白名單；分別驗證原始與目前 checkout 的 policy。
- `scripts/ci/llm_rollout.py`：重用模式改驗證來源身分與差異；main tip 比對部署 commit；JSON 保留原 commit 語意並新增四個指定欄位。
- `tests/scripts/test_reuse_build.py`：來源部署失敗仍可重用、CI/Build 失敗拒絕、來源身分、建置輸入拒絕、真實 Git commit 差異、互斥輸入及過期 main 測試。
- `docs/CICD_UNIFIED_DEPLOYMENT_GUIDE.md`：新增操作方式與限制。
- `docs/CICD_DEPLOY_ONLY_REPORT.md`：本報告。

## 白名單核對

Cloud Build 以 `git archive HEAD` 上傳整個 tracked source；原始 archive checksum 繼續代表原始 build，不改成部署 commit。`Dockerfile.agui` 只複製 `scripts/bundles/payload.py`，沒有複製 `scripts/ci`、`tests/scripts` 或 `docs`。Runtime Docker build context 為 `examples/copilotkit`。

因此允許此 workflow、明確列出的部署入口/授權/rollout/config 腳本、`tests/scripts/` Python 測試與 `docs/` Markdown。沒有允許整個 `scripts/ci`：`source_identity.py`、`llm_release_manifest.py`、`llm_offline_ci.sh`、`rollout_policy.py`、migration gate 等會影響建置與證據有效性的工具必須重新 Full Pipeline。所有未列出的檔案也拒絕。Rename 使用 `--no-renames` 檢查兩端路徑。

原 Manifest 不改寫。來源 policy 在獨立 Git worktree 重算，再以目前 checkout 重算；兩者均必須符合原證據，因此沒有忽略 policy mismatch。

## 驗證

透過專案指定的 `scripts/run_tests.sh` 執行：

```bash
HERMES_PYTHON=/workspace/work/deploy-test-env/bin/python scripts/run_tests.sh \
  tests/scripts/test_reuse_build.py tests/scripts/test_clean_bootstrap.py \
  tests/scripts/test_clean_rollout.py tests/scripts/test_llm_image_rollout.py \
  tests/scripts/test_unified_deployment.py -j 2
```

結果：5 個檔案，77 tests passed，0 failed。測試環境透過 `pm.build_env --group dev --group test` 建立。
`ruff`、code health 與 `git diff --check` 通過。完整 `python scripts/check --base 67fd564191567d00ffeb6654167644e1ea455b9a` 執行 17 項檢查，僅既有 `no-tmp` 違規失敗（`host-config.yaml`、歷史報告與 verification artifacts，共 8 處）；本次未修改這些檔案，其餘 16 項通過。測試 runner 固定使用 `/var/tmp`，本機以該目錄額外寫入權限執行。

## 操作

GitHub Actions 選 `LLM console CI/CD` → Run workflow → Branch `main`。
設定 `source_run_id=123456789`、`deploy=true`。
Rolling Upgrade 使用 `deployment_mode=rolling-upgrade`。
Clean Bootstrap 使用 `deployment_mode=clean-bootstrap`、`confirm_reset=RESET copilotkit-agui/hermes`。
兩者的 `recovery_operation` 均留空；來源 Run 的 CI 與 Build 必須成功，Deploy 可以失敗。

來源 artifact 過期、非祖先、應用程式/Migration/建置輸入變更或 policy 不一致時，改跑 Full Pipeline。
既有 reviewer、RESET/RECOVER、attempt、lease、journal、IAM、DB preparation、smoke、traffic、active manifest 與 recovery 邏輯未修改。Journal operation 仍為本次 Run ID。

## 尚未驗證

未實際觸發 GitHub Actions、下載真實跨 Run artifact、驗證線上 reviewer/WIF/IAM，亦未執行真實 GCP 部署、Clean Bootstrap、PostgreSQL integration 或 Node/Image build。本次測試不宣稱 production 部署成功。

指定基準的 `llm-images.yml` 僅啟用 `workflow_dispatch`，沒有 push trigger；本次保留現況，未額外開啟 main push 自動部署。正常流程需 CI 與 Build 均成功才進 Deploy；重用流程只接受兩者均 skipped。
