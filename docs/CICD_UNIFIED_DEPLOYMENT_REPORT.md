# CI/CD 統一部署實作報告

日期：2026-11-29（Asia/Taipei）。盤點基準 HEAD：`e9c855860286`，前一實作 `0fc2f6d68190`。本次未部署 GCP、未建立 staging、未修改 production Secrets/IAM、未觸發 workflow、未啟用 auto deploy。

## 盤點結果與範圍

既有 `CleanRollout` 已具備精確 confirmation、獨立 review evidence、main HEAD gate、immutable images、固定 allowlist、跨 schema dependency closure、DB session isolation、epoch、GCS create-only/CAS journal、reset marker、forward recovery、closed admission 與 smoke。`DatabaseRollout` 已具備 database-aware migration/check/release、active drain、queue/scheduler 管理與失敗 containment。

原 clean 必須手工 provision `_clean` LOGIN、SA、Secrets、新舊 DSN mounts 與 bindings hash；`assertCleanGeneration` 明確拒絕另一個已完成 epoch。rolling 沒有 durable active credential bindings；resume 原先一律啟用 queues/schedulers。這些是本次改造的具體入口，沒有修改 Graph Memory、Agent、LLM 業務規則或 frontend。

## 已完成的 source 功能

| 功能 | 實作與限制 |
|---|---|
| 單一 desired config | `deployment_config.py` 與 `deployment.config.example.json`；schemaVersion、target、5 applications、2 preparation jobs、6 logical capabilities、owner/non-DB refs、inventory、journal、reset/epoch/rotation policy；禁止明文憑證、latest 與 owner-as-app |
| 衝突拒絕 | 舊 `CLEAN_*` 手工來源與新配置同時出現即拒絕；原環境座標與 config 不一致也拒絕；不以名稱 suffix 決定模式 |
| Active manifest 與 global lease | `deployment_state.py`；GCS generation CAS、pending operation/release/config intent、不自動偷鎖；active 分別保存 release SHA、images、config hash、bindings hash、numeric versions、LOGIN、epoch 與歷代 retired identities |
| Rolling continuity | 共用 config/inventory/lease/read-back/commit；比對 active identities/versions，拒絕漂移；不讀 latest、不輪替、不 reset、不改 epoch；既有 ledger/schema/release gates 保留 |
| CI 管理 generation | `generation_credentials.py`；根據原 run ID 建立當代 SA、Secret；碰撞拒絕、recovery 必須有對應 intent；自動 mounts old/new refs 與 control-admin binding、推導非 DB env Secret accessor；支援指定獨立 task OIDC identity 的 scoped actAs；更新前先 journal 預期 template hash，更新後驗證 |
| Preparation credential lifecycle | `deployment-credentials.ts`；先隔離舊 LOGIN/session，再產生密碼與新 generation LOGIN；六組既有 capability 固定、schema owner 不輪替；逐角色 intent/receipt CAS，不把 DSN/password 帶回 CI/artifacts |
| 崩潰 reconciliation | DB write 後 Secret write 失敗，保留隔離及 intent；版本寫成功但 receipt 丟失，只驗證當代 Secret 與新登入再補 receipt；未知狀態停止 |
| 最小 DB 委派 | 一次性 `install-deployment-credentials.ts` 安裝兩個固定 SECURITY DEFINER functions；PUBLIC 無 EXECUTE、Preparation 不需通用 CREATEROLE；拒絕 owner/admin/unknown alias/未註冊 generation |
| 特權 IAM broker | `identity-broker.ts`；Deploy 無 project IAM administration；獨立 broker 只接受指定 caller 的 Google ID token、operation 與 derived policy hash，只新增固定且 resource-conditioned SQL/queue bindings，保留 etag/CAS/read-back；不提供任意 policy API |
| 防止 broker 變成旁路 | mutation 前驗證 Deploy/舊 identities 不能修改或 impersonate broker，Deploy project.setIamPolicy 必須 DENIED；broker account 必須與 Deploy、Preparation、Applications 分離；policy 由同一 desired config 產出，不手動同步第二份 inventory |
| 舊 workload 隔離 | 舊及歷代 retired SA 對新 credential Secret 的實際 access 必須 403/PERMISSION_DENIED；mint token 失敗不能算證據；檢查 owner denial、SA impersonation/actAs、Secret/project IAM、service/job update/run、journal mutation；未知 IAM 結果停止 |
| 保留安全 reset | 四個 schema allowlist、跨 schema/extension dependency checks、database OID、migration ledgers、reset marker、epoch、completion/graph fences、release 與 smoke 均沿用；historical tag/manual scaling 原有拒絕 gate 保留 |
| 按原狀 resume | 保存 queue/scheduler 原始狀態；原先 PAUSED 的資源不被啟用；containment、read-back 與 DB admission seal 保留 |
| Setup/check | 通用 validate、derived broker-policy、只讀 inventory/check；顯示 legacy/unprovisioned、clean deployed、rolling active、recovery pending 或 partial/error；舊 setup/provision scripts 為 deprecated wrapper，舊 provisioning CLI 不再建立 clean credentials |
| Workflow | push 預設 rolling、explicit clean dispatch、deploy/AUTO_DEPLOY_ENABLED/reviewer/prevent-self-review/original-run recovery 語義保留；只有 deploy job 載入配置並進入 lifecycle；build-only 不觸及 DB/Secret/IAM |

隔離策略採 **自動 generation SA + generation credential Secrets + generation LOGIN**。固定的是六組邏輯 capability 與靜態名稱 policy；當代 LOGIN 繼承 capability。這不是操作者維護的 clean 專用配置。共用 SA 的舊 revision 可直接呼叫 Secret API，所以沒有以 version pinning、traffic=0 或 scaling=0 取代 IAM 邊界。舊 Secrets、SA、LOGIN 不自動刪除。

## 修改入口

- Workflow／部署：`.github/workflows/llm-images.yml`、`scripts/ci/deploy_llm_cloud_run.sh`、`llm_rollout.py`、`database_rollout.py`、`clean_rollout.py`、`event_queues.py`、`llm_offline_ci.sh`。
- 新共用模組：`deployment_config.py`、`deployment_state.py`、`deployment_security.py`、`unified_rollout.py`、`generation_credentials.py`、`deployment_check.py`。
- Preparation／broker：`examples/copilotkit/server/storage/{deployment-credentials,install-deployment-credentials,identity-broker}.ts`、`clean-operations.ts`、`deployment-cli.ts`、deprecated `provision-clean.ts` CLI。
- Setup：`deploy/gcp/deployment.config.example.json`、`setup-unified-deployment.sh`、既有兩個 clean wrappers 與 `setup-database-aware-jobs.sh` 的 identity separation。
- 測試：`tests/scripts/test_unified_deployment.py`、`tests/acceptance/clean-bootstrap.pg.ts`、`tests/{identity-broker,deployment-credentials}.test.ts`（後三者位於 `examples/copilotkit`）。

## 測試結果

採一次整合驗收階段。發現問題後只重跑受修改或環境問題影響的檢查；未重跑多套相同全量 suite。

| 檢查 | 結果與證據範圍 |
|---|---|
| Python deployment regression | **7 files / 80 tests 通過**（按最終各檔案結果去重）；新增 config/lease/active continuity、collision、owner refs、broker fail-before-mutation、preparation intent-before-update、paused restoration 等 behavior contracts。最終新模組單檔為 16 tests |
| TypeScript regression | **7 files / 32 tests 通過**（按最終各檔案結果去重）；registry 缺 interpreter 的環境錯誤修正後通過；broker/credential 最後針對性 5 tests 通過 |
| 真 PostgreSQL 17 | pinned `postgres:17@sha256:b60e90042aa6b8dbecd58e224b3e36114dbf8ad754465264c2476ad58a86e45c`；2 files / 16 tests 初輪全通過；SQL authority drift guard 修改後，受影響的 generation case 再驗證通過 |
| PostgreSQL scope | 非目標 schema/extension/database OID 保留；ledger/migration drift 拒絕；reset replay 不再 DROP；rolling 保留新資料；consumer lock/seal；真舊 LOGIN/session 拒絕；兩代新 LOGIN 繼承固定 grants，舊代 NOLOGIN、Application 無 credential function EXECUTE、Preparation 無 CREATEROLE |
| GCP fake | IAM/credential APIs 以 fake/mock 驗證 fail-before-mutation、CAS、isolation-before-rotation、DB success/Secret failure recovery、receipt 重用與不含密碼；**不等同真 GCP 隔離證明** |
| Production build | `npm run build` 通過（TypeScript + Vite）；既有 bundle chunk size warning，不影響成功 |
| 靜態檢查 | Python compileall、shell syntax、workflow YAML parse、git diff --check 通過；新 code-health 與 UTF-8 footgun 已修正 |
| Repository-wide check | `scripts/check --base HEAD` 發現既有 `no-tmp` gate 失敗：`host-config.yaml`、歷史 automation/clean report 與 graph-memory verification artifacts。未修改這些無關檔案或放寬 gate；最終 17 checks 中其餘 16 checks 通過，新程式問題已修正並針對性重驗 |

命令（從 repository root）：

```sh
HERMES_PYTHON="$TEST_PYTHON" HERMES_TEST_FILE_RETRIES=0 scripts/run_tests.sh \
  tests/scripts/test_unified_deployment.py tests/scripts/test_event_queues.py \
  tests/scripts/test_clean_bootstrap.py tests/scripts/test_clean_rollout.py \
  tests/scripts/test_llm_image_rollout.py tests/scripts/test_llm_release_manifest.py \
  tests/scripts/test_cicd_integrity.py -j 2
npm --prefix examples/copilotkit run build
HERMES_PYTHON="$TEST_PYTHON" npm --prefix examples/copilotkit test -- \
  tests/identity-broker.test.ts tests/deployment-credentials.test.ts \
  tests/clean-credentials.test.ts tests/runtime.test.ts tests/cloud.test.ts \
  tests/llm-registry.test.ts tests/llm-managed-startup.test.ts --maxWorkers=2
AGUI_LLM_TEST_ADMIN_URL="$DISPOSABLE_LOCAL_PG_URL" AGUI_LLM_TEST_HOST_PYTHON="$TEST_PYTHON" \
  npm --prefix examples/copilotkit test -- --config vitest.database-deployment.config.ts
"$TEST_PYTHON" scripts/check --base HEAD
```

環境修正紀錄：本機 `/var/tmp` 為唯讀，所以用 `work/` wrapper 呼叫原 `scripts/run_tests.sh`／原 parallel runner，僅將 runner scratch root 改為 checkout 外可寫路徑，保留 credential/network/home/live-system guards。第一次把 scratch 放在 checkout 內使 temporary git fixture 被保護機制拒絕；改至 checkout 外後該檔通過，沒有停用 guard。第一次 JS registry test 未設定 `HERMES_PYTHON`，補上既有 test interpreter 後該檔通過。PG generation 測試初用固定 operation ID，在同一 disposable cluster 重驗時正確觸發「未註冊 role 碰撞」；改用每次唯一測試 ID，保留 production collision gate。

## 新版參數與淘汰參數

| 參數 | 狀態 |
|---|---|
| `DEPLOYMENT_CONFIG` | 新的唯一部署 manifest；GitHub variable 為 JSON，本機 CLI 可為路徑 |
| `identity.brokerService/brokerUrl/brokerAccount` | 獨立 broker inventory；其 pinned policy 透過通用 setup 的 `broker-policy` 從 config 產生 |
| `identity.prefix/grants`、`roles.*.adoptedLogin/secret` | 靜態 generation policy；初次採用實際角色與 Secret base，無須逐代改版本 |
| `DEPLOYMENT_PREPARATION_DB_OWNER`、`AGUI_PROVISION_DATABASE_URL` | 僅一次性 SQL function 安裝；安裝後移除臨時管理 DSN/mount/access，不進 CI |
| `DEPLOYMENT_IDENTITY_POLICY` | 只屬獨立 broker 的 pinned policy 檔案路徑；非另一份手工 desired config |
| `DEPLOYMENT_CREDENTIAL_REQUEST`、`DEPLOYMENT_CLEAN_CONFIG` | CI 內部產生，不是 GitHub 人工 variables；不含 password/DSN |
| `deployment_mode/deploy/confirm_reset/recovery_operation` | 保留 workflow inputs；main push 永遠 rolling |
| `AUTO_DEPLOY_ENABLED`、WIF/build/image/smoke/deploy coordinates | 保留原有語義；deployment target 有衝突則拒絕 |
| `LLM_COMPLETION_CONFIG`、`LLM_DRAIN_SECONDS`、producer/Scheduler verification flags | 保留既有 activation/drain/操作安全契約 |
| `LLM_CLEAN_SQL_INSTANCE`、`LLM_CLEAN_APPLICATION_BINDINGS` | 從 workflow 移除；不再要求操作者維護 |
| `CLEAN_BOOTSTRAP_CONFIG` 與 clean provision JSON/hash、`CLEAN_PROVISION_CONFIG` | 淘汰人工流程；新 config loader 拒絕同時的舊手工來源，Preparation config 改由 CI 產生 |
| `CLEAN_PREPARATION_SA/CLEAN_APPLICATION_SA/CLEAN_SECURITY_ADMIN_SECRET` | 不再需要 clean 專用資源配置；通用 Preparation 與 generation policy 取代 |
| `LLM_CLOUD_TASK_QUEUES/LLM_SCHEDULER_JOBS` | workflow 不再讀取；改由 config inventory 提供；CLI 若同時帶矛盾舊 coordinates 即拒絕 |
| `GCP_PREPARATION_SERVICE_ACCOUNT` | 一次性 job setup 現在必填且須與 Deploy 不同 |
| `CLEAN_RECOVERY_OPERATION`、approval/intent/journal 內部欄位 | 保留內部 compatibility protocol；不代表第二套正式資源配置 |

舊 JSON 範例與舊報告保留為歷史資料，不是新版 workflow 的配置來源。不得把範例中手工 `_clean` bindings 再送入新版部署。

## 驗收矩陣與尚未完成項目

| 計畫案例 | 本次證據 | 尚待操作者驗證 |
|---|---|---|
| Build-only／auto deploy 關閉 | workflow 原 gate 保留，lifecycle 僅 deploy job 進入 | 真 Actions 設定/權限與 skipped deploy |
| Rolling same／incremental／incompatible | 真 PG ledger/schema/release/data tests；既有 rollout containment tests | 真 Cloud Run read-back/smoke |
| Confirmation/reviewer/target/stale main | 既有 authorization、release、journal tests 通過 | GitHub environment required reviewer/prevent self-review 實際設定 |
| 首次 clean 與再次 clean | 真 PG reset/隔離/兩代 LOGIN + active state clean→rolling→clean contracts | 真 workflow 全路徑、當代 SA/Secret 自動建立與 IAM propagation |
| 舊身分、tag、Job、Secret latest/API | 既有 tag gate保留；程式保留實際 403 proof、token/authority/journal denial | 舊 revisions/jobs/歷代 SA 的真 API 負向測試；不得把 mocks 當完成 |
| 缺 IAM／未知 inventory | config與broker failure-before-mutation tests；SQL unknown alias拒絕 | 真 inherited IAM/Policy Troubleshooter DENIED、未知 consumer 全量 inventory |
| DB/Secret 中斷 | credential fake failpoint/reconciliation + SQL isolation | Secret write 成功但回應遺失、GCS 回應遺失、IAM propagation 的真雲端 failpoint |
| Reset 後 recovery／重複 recovery | 既有 fake state-machine、PG markers/fence tests | GCP 原 run artifact/recovery dispatch，包含 partial candidate/admission 狀態 |
| 原先 paused 資源 | queue behavior contract與共用原狀保存/resume code | 真 Scheduler/Tasks 狀態與延遲舊 epoch task |
| 並行/CAS/main變動 | GCS generation request tests、global lease CAS tests、stale main 原 gate | 真多 execution/外部管理者並行變動 |
| 非目標 schema/extension/GCS | PG sentinel/extension/OID 通過；不含 GCS deletion | 真 GCS object inventory 前後比對 |

**完成界線：source/workflow/scripts/tests/docs 已實作並進行本機驗收；production 接受度尚未宣告完成。** 本次沒有 GCP access，真 Cloud Run、Secret Manager、IAM conditional Cloud SQL/Tasks permissions、broker 保護、backup 可用性與完整 clean→rolling→clean 雲端端到端驗收仍待執行。尤其 Cloud SQL conditional resource-name 語義與 IAM Troubleshooter 的現場可判定性，必須在核准的維護窗口證實；若無法證實，就維持 fail closed，不能改授廣泛 IAM 或跳過 isolation。全 repository `no-tmp` gate 的既有失敗也仍待另案處理。

目前只讀 check 依 templates、Secret refs 與 durable manifest 分類，不讀 owner DSN、不在 production 執行 SQL；實際 DB role/owner/function 完整性仍由受控 Preparation 階段確認。已有 active manifest 時，desired config hash 變更會拒絕，需要另行審查的採用／配置遷移流程；本次沒有提供任意改寫 active manifest 的 bypass。rolling maintenance 失敗的全自動 recovery 也未新增，維持原有人工 forward-recovery 限制；global pending lease 不會自動被清除。這些限制不能用手工覆寫 journal 來規避。

操作、一次性設定、最小 IAM、失敗診斷及負向驗收步驟見 [CICD_UNIFIED_DEPLOYMENT_GUIDE.md](CICD_UNIFIED_DEPLOYMENT_GUIDE.md)。
