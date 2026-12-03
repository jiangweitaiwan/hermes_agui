# Database preparation template drift recovery

此修復只對 deployment config 指定的 database preparation Job 生效。其他資源仍使用原本的 drift 檢查。

## 驗證與接續

`UNIFIED_PREFLIGHT` 遇到此 Job 的舊 hash 不符時，會驗證原 operation/epoch/target/config、pending lease，以及 GCS credential receipt。從原 Journal 的 pinned old inventory 與 receipt，透過 `mount_new()` 共用的 options 生成邏輯重建合法 credential delta。

相容路徑會重建舊版的 env 插入順序，並要求**完整 legacy hash** 命中原 Journal 核准的歷史 hash。可驗證 pre-mount、mount_old、mount_new 或先前核准的 normalized hash；只嘗試至多六個原始 env 的排列，以及 Journal 中已釘選的舊 admin Secret。此界限以外維持 Blocked，不做任意跨版本推測。

Service Account、兩個 Owner Secrets、Secret names/versions、command/args、Cloud SQL、VPC 及其餘執行設定皆保留在驗證中。環境變數順序是此次新增的唯一正規化項目；沿用既有系統 metadata 規則。Image digest 必須屬於已驗證的 current/recovery/original release manifest，且 update read-back 會完整比較 image。

成功才透過既有 operation Journal CAS 保存 normalized hash 與其歷史 hash 證據。CAS 失敗即停止。完整 receipt 可接續 credentials mount，不再建立 generation 或執行 credential generation Job；保留 broker 驗證。Journal 已記錄完成且 intent 相同的 reset 不會再次執行；API 成功但尚未記錄完成的 reset，仍依既有資料庫 marker 機制驗證。

`update_preparation()` 在 API 更新前保存 legacy 與 normalized expected hash，更新後 read-back 使用相同 canonical representation 完整比對。失敗的 `preparation_readback` 只記欄位路徑及 hash，不記 env 值。

## Operation 46551794400：deploy-only

先將修復合併至 main。使用新的 workflow dispatch，不使用原 run 的 Re-run jobs：

```sh
gh workflow run llm-images.yml \
  --repo jiangweitaiwan/hermes_agui \
  --ref main \
  -f deployment_mode=clean-bootstrap \
  -f recovery_operation=46551794400 \
  -f confirm_reset='RECOVER 46551794400 copilotkit-agui/hermes' \
  -f deploy=true
```

`source_run_id` 留空時沿用 Journal 的 effective source run。若先前已換用經驗證 artifact，仍由既有 resolver 選擇；需要明確換用 artifact 時才填入已驗證的 source run ID，遵循現有 destructive-history 限制。`old_credential_version_override` 留空，不以覆寫 credentials 解決 template drift。現有部署啟用、approval 與 artifact policy gates 必須通過。

本次已把 `unified_rollout.py` 納入既有 deploy-script reuse 白名單，並將新測試加入 deploy-only 的腳本驗證步驟。未變更 build/gate producers、workflow inputs 或 Runtime/Host Image。

## 證據不足時

檢查最新的：

- `deployment-journal/clean/46551794400.json`：完整 intent、config_hash、approved_template_hashes、old_credential_inventory。
- `deployment-journal/credentials/46551794400.json`：六個 roles/versions、operation、configHash；必須與已記錄 receipt 一致。
- deployment config 指定 prefix 下的 `active.json`：pending 必須精確對應原 operation、原 source 與 config hash。
- 現行 Job describe：只在受控環境檢查，避免將明文 env 輸出至公用日誌。

原 run 的 `llm-deploy-report` artifact（15442872417）是較早的 MAINTENANCE 失敗快照，沒有 old inventory 或 receipt，不能替代最新的 GCS Journal，也不能用來證明目前 Job 可接受。本次環境無 GCP CLI/部署憑證，因此尚未完成此 operation 的雲端驗收。

若報告 `no trusted historical template/hash witness`，最小人工修復是從受信任的歷史 Job 匯出或可重建的部署證據取得原 template，先確認其 legacy hash 命中**現有** Journal 核准值，再將**只有 database preparation Job** 還原至該已驗證設定，接著重新 dispatch 同一 operation。保留原 epoch、generation、Journal 與 credential receipt。若找不到可驗證的歷史 template，應保持 Blocked 並補齊歷史證據；不得把目前 observed hash 加入白名單、刪除 Journal 或重建 operation。

## 本次驗證

透過 `scripts/run_tests.sh` 執行 preparation recovery、unified deployment、clean rollout、LLM image rollout、reuse build、clean bootstrap、recovery artifact 與 old credential override 八個檔案，整合遠端 main 最新修復後共 191 tests 通過。因環境的測試暫存目錄唯讀，僅執行期間將 runner 暫存位置移至 workspace，執行後已還原 runner。

全 repo `scripts/check` 的 17 項檢查中，僅既有 `no-tmp` 失敗：`host-config.yaml`、兩個舊 CICD 報告與 graph-memory verification artifacts 的八處 literal path。本次未修改這些檔案；ruff、code health 等其餘檢查通過。這些本地驗證不代表 GCP operation 已通過 preflight 或已部署。
