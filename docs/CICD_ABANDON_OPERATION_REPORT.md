# CI/CD Abandon Operation 實作報告

## 狀態與範圍

Repository：`jiangweitaiwan/hermes_agui`。實作基礎：`3a587a5d48c56678708fc801d25d149b442391b9`。本地分支：`codex/abandon-operation`。

**目前為 fail-closed 的受阻實作，不能用於實際放棄 operation `46551794400`。** 已實作唯讀診斷、Journal/CAS 狀態移交、共用執行互斥、Recovery 拒絕及新 Clean Bootstrap 的 handoff 接點。現有程式沒有符合需求的即時唯讀 DB containment 驗證介面；production `database_containment()` 固定回傳 UNKNOWN，因此 Dry Run 顯示 blocker，Apply 不會更新舊 operation 或 global deployment state。Apply 會短暫寫入及釋放 execution mutex。沒有可跳過 DB 檢查的 CLI flag 或環境變數。

Codex 未連線 Production GCP、未讀取 production Journal/Secret、未執行 Abandon、未 dispatch workflow。因此不能判定此 operation 的實際 eligibility，也不能把 repository 測試 fixture 當成 production inventory。

## 1. 實際修改檔案

| 檔案 | 變更 |
| --- | --- |
| `scripts/ci/abandon_operation.py` | 新增管理 CLI、唯讀報告、確認字串、eligibility、intent/結果/CAS/read-back |
| `scripts/ci/abandon_checks.py` | 新增唯讀 Cloud Run、Queue、Scheduler、GitHub、generation metadata 觀察及明確 DB blocker |
| `scripts/ci/deployment_mutex.py` | 新增不逾時搶鎖的 GCS execution mutex |
| `scripts/ci/maintenance_handoff.py` | 新增來源驗證、containment 重驗、lease 接管及有限欄位繼承 |
| `scripts/ci/clean_bootstrap.py` | 抽出既有 pre-destructive history allowlist；Recovery 拒絕 Abandon intent/結果 |
| `scripts/ci/clean_rollout.py` | Recovery 拒絕、handoff 接點、經驗證 maintenance scaling、舊 accounts/credentials 聯集 |
| `scripts/ci/deployment_state.py` | 保留退休 accounts 聯集；finish 成功路徑清除 handoff |
| `scripts/ci/unified_rollout.py` | 沿用已接管的 state、拒絕 Rolling handoff、提交退休 accounts |
| `scripts/ci/llm_rollout.py` | 部署與 Recovery 入口在建構 rollout 之前取得執行鎖，持有至結束 |
| `.github/workflows/llm-images.yml` | Image reuse 的既有測試步驟加入新測試檔，沒有新增或修改 workflow inputs |
| `tests/scripts/test_abandon_operation.py` | 新增記憶體 generation-CAS 與觀察器測試 |
| `tests/scripts/test_clean_rollout.py` | 原有 early-failure fixture 替換新增的 handoff preflight 接點 |
| `docs/CICD_ABANDON_OPERATION_REPORT.md` | 本報告 |

已檢查 `generation_credentials.py`；沿用其 operation ID 衍生 SA、generation secrets、新 credentials、preparation delta/read-back、Runtime Config numeric pin 及既有 Volume normalization，無需修改該檔。沒有新增 Python dependency、Runtime/Image build/Secret payload/schema 修改或資源回收框架。

## 2. Abandon eligibility

條件採交集，任一 UNKNOWN 或失敗均拒絕：

- Config 通過既有 `parse()`；config hash 與來源 Journal 相同；operation/project/instance/database 一致，region 由 config hash 及 instance connection name 驗證。
- 完整 pending lease 包含指定 operation、原始 source release、config hash；不得奪取其他 operation。已完成 Abandon 的重跑只接受相同 handoff 且 pending 為空。
- mode 是 clean-bootstrap，result 為 RECOVERY_REQUIRED / FAILED_SAFE，或已完成 Abandon 的冪等重跑。FAILED_SAFE 仍必須有完整 maintenance/original state，第一版不支援資料不完整的早期失敗。
- 不得已有相同 epoch 的 active commit；不得有成功部署 phase、reset intent/commit、destructive boundary、reset command、candidate/revision/traffic 歷史。
- phase_history 非空且含 CREDENTIAL_RESOURCES_READY；全部 phases/DB operations 必須在既有 pre-reset allowlist。不能只看 reset commit 是否缺少。Abandon 額外檢查目前 phase、操作 status 及必要欄位完整性。
- 原始 Queue/Scheduler 狀態、原始 accounts、舊 credential inventory 完整，不得已有其他 handoff 或 journal_incomplete。
- execution mutex 未被其他執行者持有。Apply 自己取得的 nonce 不構成自我阻擋。
- GitHub Actions 全部分頁中不得有非 completed run。採保守的 repository-wide 阻擋，會包含排隊、等待審批及無關 CI；查詢失敗也拒絕。
- 已知服務 manual scaling=0；Cloud Run generation 已觀察到；所有已知 Jobs executions 已終止，取消尚未完成也拒絕；區域內無 unfinished Cloud Run operation；未知 SQL consumer 拒絕。
- 指定 Queue/Scheduler 都是 PAUSED。
- 即時 DB containment、舊操作/locks/reset markers、舊角色寫入權限及 sessions、未受控 writer 必須可驗證。**目前這項固定 UNKNOWN，阻止所有 production Apply 與 handoff 接管。**

Dry Run 的 `NO_RECORDED_INTENT_OR_ATTEMPT` 僅表示 Journal allowlist 通過，不宣稱 DB 從未被 reset。Token、Secret payload、DB DSN、完整 Cloud Run env 不進報告；inventory 僅列名稱/版本/角色等 metadata。無法讀取時使用 UNKNOWN 與例外類型。

## 3. Journal / lease 寫入順序

1. Apply 確認字串完全相符後，以 generation-CAS 取得 `deployment-journal/execution-lock.json`。
2. 在鎖內重新讀取 global state、來源 Journal，重做全部檢查。
3. 保留來源所有欄位，寫入 `abandonment` intent 及 ABANDON_INTENT phase/history。
4. 寫入 result/phase ABANDONED、UTC timestamp、非秘密 containment/inventory snapshot。保留原始 history。
5. 對原讀取 generation 的 `active.json` 執行 CAS：保留 active，pending 清空，新增最小 `maintenance_handoff: {operation: "46551794400"}`。不複製整份 Journal。
6. 讀回兩個物件確認結果，最後 CAS 將 execution mutex holder 清空。

**以上第 3–6 步只有全部檢查通過才可執行；目前 DB blocker 使其無法在 production 達成。** 記憶體測試替身可驗證這段狀態機，不代表已完成 production 安全驗證。

## 4. 併發與中斷

Global pending 只代表 operation 所有權，無法排除相同 operation 的兩次 Recovery。新增 execution mutex 使用獨立隨機 nonce，加上 GCS create-only/CAS，從 rollout 建構前持有至 run 結束，涵蓋 Recovery Journal 讀取、後續 save 及 cloud 操作。Abandon 也使用同一把鎖；正常部署、Recovery、Abandon 彼此互斥。

同一指令遇一般例外後可重跑：ABANDON_INTENT 保留 pending，阻擋 Recovery；已 ABANDONED 但未移交 global state 時可繼續 CAS；已完全移交則讀回確認。CAS 失敗直接停止，不能覆寫另一 operation。狀態寫入採 Journal 原有 generation precondition，沒有跨物件 transaction。

**強制終止限制：** SIGKILL、機器消失或鎖釋放失敗可能留下 holder。第一版不自動判定 Cloud Shell 執行者是否仍存活，也不以逾時搶鎖；此時直接重跑會拒絕。必須由管理者先獨立確認原持有者與所有舊執行都已停止，再以 generation/holder 核對的 CAS 人工修復鎖。本次未新增自動解鎖工具。這是未完成的自動中斷復原條件，不能宣稱任意 crash 都能無人介入重跑。

**舊版本限制：** 既有 workflow 使用 GitHub concurrency group，但已啟動的舊程式不知道新增 mutex。正式使用前必須先合併此程式到 main，確認舊版本執行及排隊 rerun 都已停止，且不再執行不遵循 mutex 的舊程式。GitHub idle 查詢只提供當下診斷，不能替舊版本建立互斥；不能只靠確認字串或 active.json CAS。

## 5. Maintenance handoff

新 Clean Bootstrap 先讀 handoff reference，確認來源 ABANDONED、hash/target/原始狀態完整；重新驗證 Cloud 與 DB containment。取得新 pending lease 時保留 handoff reference，之後寫入新的 MAINTENANCE_HANDOFF_INTENT Journal。

只繼承 original_queues、original_schedulers、舊 credential inventory、原始及 generation accounts；若獨立 credential Journal 有完整且匹配的 receipt，將其 roles/versions 轉成「舊 credential inventory」，不把它當成新 operation 的 credential receipt。獨立 receipt 不完整或讀取不明確直接拒絕，避免遺漏部分發出的角色。

原始 Queue/Scheduler 狀態在 inventory 前繼承，不會把目前暫停狀態當作正常狀態。只有通過接管檢查才允許 maintenance manual scaling；新 operation 的 baseline 使用經現有 preflight/config 驗證的目前 normalized template hash，沒有採用來源 historical witness。

新 operation 的 intent/epoch、generation SA、DB credentials、Runtime Config numeric version 都走正常新操作流程。舊 approved hashes、reset intent、receipt、Runtime Config pin/correction history 不複製。preparation credentials 透過原有 `update_preparation()` delta/read-back 替換；若目前 Job args、Owner Secret、identity 等未通過既有 inventory/config 驗證，仍拒絕，不放寬檢查。

失敗時不移除 handoff；原始狀態也存在新 Journal。Recovery 使用新 operation 的 Journal。第二次失敗不能覆蓋先前 handoff，需走該新 operation 的既有 Recovery；本次不擴充連續多次 Abandon 的鏈式替換。成功時 commit 仍保留 handoff，待服務 smoke、DB resume、Queue/Scheduler 恢復及 DEPLOYED Journal 完成後，由 finish CAS 清除。Rolling Upgrade 明確拒絕 handoff。

## 6. 測試與限制

使用專案 `scripts/run_tests.sh`，測試 interpreter 透過 PM `build_env --group dev --group test` 建立；測試不需要 production GCP 權限。測試替身是唯一可使 DB containment 通過的地方，production 沒有 bypass。

涵蓋 Dry Run 無寫入、確認字串/config/lease/target 拒絕、成功部署拒絕、reset intent/未知歷史/candidate/traffic 拒絕、活動 run/Job/DB UNKNOWN 拒絕、去除秘密錯誤文字、Recovery/Abandon 互斥、intent 與結果中斷重跑、CAS 衝突不覆蓋、來源 inventory 繼承、獨立 Generation、成功清除及失敗保留 handoff、maintenance scaling、Rolling 拒絕，以及唯讀 Cloud 觀察器不做 update/cancel/delete。

最終相關回歸測試：**10 files，277 passed，0 failed，3 skipped**；其中新增管理測試 **38 passed**。使用的檔案為 test_abandon_operation、test_clean_bootstrap、test_recovery_artifact、test_unified_deployment、test_clean_rollout、test_preparation_recovery、test_old_credential_override、test_legacy_host_grant、test_reuse_build、test_llm_image_rollout。

完整 `scripts/check --base 3a587a5d48c56678708fc801d25d149b442391b9`：17 checks 中 **16 通過，既有 no-tmp 檢查失敗**。失敗來自未修改的 host-config.yaml、兩份既有部署報告及歷史 verification artifacts；本次沒有更動這些檔案。Ruff、code health（0 blocking / 0 advisory）、profile archive boundary 等其餘檢查通過。`git diff --check` 及 CLI `--help` 通過。

沒有實際驗證 production DB、IAM、Journal 或操作 `46551794400`。

## 7. Cloud Shell 操作準備

以下為交付後供管理者執行的指令，Codex 未執行。先將交付 patch 套用於指定 base 或將變更合併 main；production 使用必須滿足上節的舊執行者隔離條件。不要用原 HEAD 或未包含 mutex 的部署程式執行新的 Recovery。

```bash
# 在 Cloud Shell 的工作目錄操作；repository 尚未存在時才 clone。
git clone https://github.com/jiangweitaiwan/hermes_agui.git
cd hermes_agui
git fetch origin 3a587a5d48c56678708fc801d25d149b442391b9
git switch -c admin/abandon-operation 3a587a5d48c56678708fc801d25d149b442391b9
# 將隨報告交付的 patch 放在目前目錄後：
git apply --check cicd-abandon-operation.patch
git apply cicd-abandon-operation.patch
command -v python3 gcloud gh
# 沿用既有 gcloud 登入，不輸出 access token。
gcloud auth list --filter=status:ACTIVE --format='value(account)'
# GitHub Actions 查詢需要 gh 的 repository Actions 讀取權限。
gh auth status
# 若尚未登入，由管理者執行 gh auth login。
# 使用與舊 operation 相同的原始 config；以下僅適用於 repo variable 仍是該 config。
umask 077
gh variable get DEPLOYMENT_CONFIG --repo jiangweitaiwan/hermes_agui > deployment-config.json
```

若 DEPLOYMENT_CONFIG variable 已變更，改使用管理者保存的原 config 檔；不要修改 config hash 或舊 Journal 來使檢查通過。必要讀取權限包括 GCS Journal、Run resources/executions/operations、Queues、Schedulers、SA/Secrets metadata 及 GitHub Actions；Apply 另需 Journal/mutex CAS 寫入權限。工具不查詢 Secret payload。

## 8. Operation 46551794400：Dry Run、Apply、新 Clean Bootstrap

```bash
python3 -m scripts.ci.abandon_operation \
  --config ./deployment-config.json \
  --operation 46551794400
```

目前預期 exit code 2，database.verified=false 且 blockers 含 DB containment UNKNOWN。Cloud/GitHub 權限不足或其他不安全狀態會另列 blocker。**應停在此診斷，不執行後續 Apply 或新 deployment；不要移除 DB blocker。**

以下只記錄將來所有必要條件均能安全驗證、所有 blockers 已解決時的完整呼叫形式，不是目前可成功執行的操作：

```bash
python3 -m scripts.ci.abandon_operation \
  --config ./deployment-config.json \
  --operation 46551794400 \
  --apply \
  --confirm "ABANDON 46551794400 copilotkit-agui/hermes"
```

未來成功移交且變更已在 main 後，使用既有 workflow inputs 建立**新的** Clean Bootstrap。應選用已通過 `validate_reuse` 的 build run；不能假定 `46551794400` 的 artifact 仍存在且合格：

```bash
# 設為管理者實際驗證過、有可用 manifest/images 的 build run ID。
read -r -p 'Verified build run ID: ' VERIFIED_BUILD_RUN_ID
# 僅在 DB blocker 已有安全實作、Apply 確認成功、main 含本變更後執行。
gh workflow run llm-images.yml \
  --repo jiangweitaiwan/hermes_agui \
  --ref main \
  -f deployment_mode=clean-bootstrap \
  -f source_run_id="$VERIFIED_BUILD_RUN_ID" \
  -f recovery_operation= \
  -f old_credential_version_override= \
  -f confirm_reset='RESET copilotkit-agui/hermes' \
  -f deploy=true

gh run list --repo jiangweitaiwan/hermes_agui --workflow llm-images.yml --limit 5
```

沿用 AUTO_DEPLOY_ENABLED、main tip、independent approval、image integrity、offline gates、policy/reuse 及新 operation 的既有安全檢查。不新增 workflow inputs。不可帶舊 recovery_operation 或 credential override；新 run ID 會形成新 generation。

## 9. 舊資源 inventory 與回收

工具僅列舊 generation SA metadata、generation label 的 Secrets、預期及 Journal 記錄的 generation roles、原始 accounts/credential names/numeric versions。PostgreSQL roles 的 live 存在與權限明確標示未驗證。實際 inventory 要由管理者執行 Dry Run 取得，本報告沒有 production 數據。

保留舊 operation/credential Journal、Generation SA、generation Secrets/versions、PostgreSQL roles。Abandon 不刪除資源、不 Reset、不恢復舊服務、不自動授權或撤銷 DB 權限。舊身分是否仍具寫入權限必須由即時 DB 驗證證實；目前 UNKNOWN，不能宣稱安全隔離已成立。

待新 operation 真正成功後，管理者另行檢查服務、Jobs、所有歷史 Revisions、IAM grants、DB sessions/ownership/dependencies 及 Secret versions 引用，再決定回收。退休 accounts 保留於新 active manifest，舊 roles/credentials 保留於新/舊 Journals。此次沒有通用 GC 或刪除命令。

## 10. Build Image 與尚未解決的 blockers

本次只改部署 Python/測試/文件，不需重新 Build Image；可使用經正常 reuse 檢查通過的既有 immutable images。若為解決 DB blocker 而另行新增容器中的診斷 command，必須另外評估 runtime 範圍、唯讀性及是否需要 image rebuild，不能將那項尚未實作的能力算入此次完成範圍。

尚未解決：

1. **必要 DB 唯讀驗證介面缺失。** 既有 `verify-isolation` / `recovery-check` 由 preparation Job 執行，會啟動 execution；`seal`/`isolate` 本身有寫入。不能用於預設不得修改 GCP 的 Dry Run，也不能用歷史 PASS 或沒有 reset commit 證明現在沒有 writer/reset。需要另行設計可驗證現況、權限、sessions、locks、reset markers 的唯讀途徑；本次依需求列 blocker，不擴充 Runtime 或繞過它。
2. **強制中止殘留 mutex 的自動安全重入尚未解決。** 正常例外重跑已測試；任意 process loss 需人工確認與 CAS 修復，沒有自動搶鎖。
3. **舊版本執行者不遵循新 mutex。** 必須更新 main 並確認舊 run/操作者停止，才能把互斥保證套用到所有執行路徑。
4. Base 中 `CleanRollout.secret_denied()`、`require_iam_denied()` 已有 temporary return，會略過既有有效 IAM/Secret 邊界驗證。本次沒有新增或擴大 bypass，也未擅自修改既有部署政策；正式執行新的 Clean Bootstrap 前仍需管理者處理這個既有安全缺口。不能以這些 skipped checks 宣稱新 credentials 已獨立隔離。

結論是保留明確阻擋的可檢閱變更與測試，並非已具備可放棄本次 production operation 的完整能力。
