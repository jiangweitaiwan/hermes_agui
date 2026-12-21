# Stateful Deployment Reconciliation MVP 實作報告

## 範圍及版本

- Repository：`jiangweitaiwan/hermes_agui`；實作基準與開始時遠端 main：
  `e65e45631efd8608176f3570fe1cb8c338d2eccd`。
- 驗證對象：上述基準加上包含本報告的提交之 specification tree；未修改應用程式、
  SQL migration/grants、build/preflight、CI workflow、lockfile 或任何生產設定值。
  僅更新一份既有 acceptance test 的過時錯誤契約，並補上拒絕發布不改 Active Release 的行為斷言。
- 依計畫 Part 1 → 2 → 3 → 4 完成 source 核對、規格拆分、索引與 protocol 重構、
  靜態 walkthrough 及非生產驗證。未新增 deployment framework、DSL、journal、
  controller、永久 observed-state 或自動操作執行器。
- **GCP deployment / live smoke / embedding activation：NOT_ATTEMPTED**。
  生產資源、資料、Secret、IAM、Active Release 未操作；沒有建立虛構的
  `docs/deployments/` 歷史紀錄。推送 main 可能觸發既有 Vercel 自動流程；本次未操作
  Vercel，也未驗證其 production rollout。

## 交付檔案與 Part 1–3 結果

| 檔案 | 目的及結果 |
|---|---|
| [CODEX_DEPLOYMENT.md](CODEX_DEPLOYMENT.md) | 15 節通用 protocol；移除歷史 topology inventory、增量章節和互相覆蓋的 smoke；保留 OIDC、preflight/build、測試、migrators、native rollout、fresh install、verification/report 及失敗處理 |
| [deployment.state.json](../deploy/gcp/deployment.state.json) | declarative schema v2；原有環境、image/build mapping、jobs、configuration/secret references、delivery/frontend 保留；加入 feature activation、operation 索引及目前相容性分類 |
| [canonical-wiki-repair.md](deployment/operations/canonical-wiki-repair.md) | migration/schema/grants 與逐 namespace/cursor readiness 分離；只修實際差異，保留 CAS、evidence/ACL/page gates、失敗關閉 |
| [runtime-tools-upgrade.md](deployment/operations/runtime-tools-upgrade.md) | live Active/Draft 的唯讀驗證、trusted config/pins/receipt 前提；只在確定不相容時 fenced upgrade，config-only 不 publish |
| [embedding-1024-cutover.md](deployment/operations/embedding-1024-cutover.md) | candidate 與 activation 分離；完整 offline/IAM/benchmark/empty-space/recovery gates；已完成 target 不重跑 DDL/publish |
| [graph-memory.md](deployment/smoke/graph-memory.md) | 依 source 的 ingest/Inspector/canonical/retrieval/Dreaming/identity/ACL/revoke/native replay；使用實際 active space |
| [deploy/gcp/README.md](../deploy/gcp/README.md) | 導向 protocol + manifest 索引 + current smoke，避免「全部只在主文」的過時說法 |
| `examples/copilotkit/tests/acceptance/openrouter-part2.pg.ts` | 對齊 migration 026 現行保守 job/history guard 訊息，驗證 pending/running 拒絕發布後 release 不變；無應用邏輯修改 |
| [RUNTIME_TOOLS.md](RUNTIME_TOOLS.md) | 修正已移除的尾端章節 anchor，改由 protocol/Desired State index 選擇必要操作 |
| 本報告 | source 差異分類、T01–T15 靜態演練、實際執行與未驗證界線 |

## 歷史規則 inventory 與新舊契約映射

以下「原位置」均指基準提交的 `docs/CODEX_DEPLOYMENT.md`。這是本次實作 evidence，
不是下一次部署的輸入；部署以新 protocol、target manifest/source 與 live discovery 決策。

| 原位置 / 規則 | Source 核對與有效性 | 新位置 / 移除理由 |
|---|---|---|
| §2 歷史 project/resource/service account/schedules inventory、無 broker | 不是 live 證據；environment、mapping、delivery 在 manifest 已有權威 | §2/5/6 與 manifest；移除歷史實際值敘述，保留 schedule/queue/config preserve |
| §3–14 OIDC、permissions、test/preflight/build、migrators、Run/Vercel、failure/fresh install | 既有 native 入口仍有效 | protocol §3–5、8–9、11–14；不刪除必要命令 |
| §15–16 compare/input provenance/selective verification/report | 仍有效；Host 包含 Node contract，Runtime 包含 frontend assets | protocol §5–8、11–13；雙 image build 與 resource rollout 分開 |
| §17 self-hosted embedding candidate/cutover/rollback | `control-cli.ts`、`empty-dimension-init.ts`、migration 026、TEI Dockerfile/manifest/offline-smoke/benchmark 仍有效 | embedding operation；保留 cold/offline、IAM、latency、identity、schema/index、empty jobs/vectors、fences、backup/rollback gates；candidate 不視為 active |
| §17 Inspector migration 020、artifact/call budgets、needs_review、publication/embedding | SQL/`postgres-ingest-queue.ts`、Inspector API 與 reliability tests 仍有效 | 一般 pending SQL/grants 走 protocol §9；current smoke 保留 review、resume/regenerate、獨立 embedding retry、retention、舊 artifact 不偽造 |
| §17 建議 Parser/Matcher/Abstractor 等歷史 output budgets | 不是部署必要目標；current config/provider capability 由 parser/tests 決定 | 移除強制配置建議；保留 immutable release、budget/optional reasoning 驗證規則於 smoke；不改現有 tuning |
| §17 Matcher failure/ambiguous quote 舊 smoke | `graph-ingest-reliability.test.ts` 現行 repeated/normalized identity 接受；subject matcher deterministic、0 LLM attempts | current smoke 替換，不恢復 Matcher provider 或歷史 retry 行為 |
| §17 Parser/deterministic Matcher 雙 current/previous fingerprint | 現行 `deployedTaskContract()` 明確 `compatibleTaskFingerprints: []`，僅 current 可執行 | protocol build/input 與 runtime-tools operation 改為 source-derived single contract；移除舊雙契約敘述 |
| §17 canonical Wiki migration 024/grants、repair/promotion/Undo | `canonical-wiki-repair.ts`、knowledge/renderer、canonical tests 與 grants 有效 | canonical operation；保留逐 batch/namespace dry-run 全 cursor、failed/redirected/deterministic=0、valid=eligible、零 eligible、證據/ACL 與 page revision gates |
| §17 Additional：legacy ledger、event membership | migrators 有 legacy checks；不可推斷歷史 membership | protocol §5/9；保留 owner review、immutable evidence/grants/outbox/ACL，不造 ledger、不重跑歷史 |
| §17 Additional：bootstrap、OpenRouter、source contracts | control CLI/parser、secret/provider policy 有效 | protocol §6/9/14；既有能力邊界、60-second cache、pin preservation；不新增 operation 或自動 IAM |
| §17 Additional：embedding route/provider 變更空間保護 | migration 023 已移除 wiki/edge 舊 vector 表；026 的 guard 僅現有 Event/Wiki Identity 表 | embedding operation 依現行兩表與 jobs 檢查；不重放 retired-table grants，不誤用舊空間清單 |
| §18 maintenance | 仍有效但不應與尾端 upgrade 累積 | protocol §15 原地維護政策與 operation lifecycle |
| 尾端 Agentic retrieval / Runtime tools | signed run-bound catalog、trusted allowedRuntimeTools、Host URL/audience、PG receipts、fenced upgrade、pins 有效 | runtime-tools operation + current smoke；一般 turn 無 planner/prefetch，literal /recall 與 native search 同 pipeline/budget，結果原生 replay |
| 尾端每次都「run control-upgrade」 | `control-cli.ts upgrade` 無 apply **只驗本地 candidate**；真正轉換為 `upgrade ... --apply`，非名為 control-upgrade 的 shell command | 唯讀 `ControlStore.active()`/draft candidate 驗證與純 historical/key migration 判斷先行；只有支持的不相容來源才 apply；相容 release 永不例行 publish |
| 舊 Query/Storyteller smoke | Storyteller 在目前 retrieval 仍存在；不是已淘汰 ingest Matcher LLM | current smoke 明確保留 Query Parser/deterministic expansion/Storyteller；只移除退休 auto planner 假設 |
| 計畫要求辨識不明舊來源 | migration 023 明確拒絕舊 vectors/compiler generations/state/self-loop 資料；未證明非破壞性轉換 | manifest unsupportedSources + protocol §9：BLOCKED / needs review；SQL 提到 reset 不能當自動授權，不刪資料解除 guard |

Immutable migrations（含 020/024/025/026）、既有 grant bytes、歷史 releases/prompts/pins
均未修改。Migration ledger 對齊與 readiness repair/config/release activation 各自判斷。

## Manifest 欄位、讀取者及支援範圍

`git grep` 全部 tracked references（排除本計畫／歷史報告以辨別真正讀取者）顯示目前
`deployment.state.json` 只有文件/AGENTS 引用，無 shell/Python/Node runtime parser。
因此 v1 → v2 只影響人/Codex declarative input；不需要同步 runtime manager。未檢查 repo
外部的私有 consumers；如有外部 reader 必須額外審查。未新增 probe expression engine。

- `compatibility.embeddingBaseline.dimension=2048` 取代含糊的 `embeddingDimension`：
  source compatibility expectation，不是 production observed state。
- `selfHostedEmbedding` 移除重複 modelRevision/特定 migration filename/liveState 描述；
  immutable identity 由 manifest/build source 推導，必要 SQL 由 ledger/source 推導。
- `features` 明確區分 canonical/runtime tools required、Dreaming/OpenRouter conditional、
  self-hosted candidate-disabled；`services.hermes-embedding.activation` 與之對齊。
- `operations` 為唯一索引；每項都有穩定 id、appliesWhen、read-only probe 摘要、phase、
  dependencies、runbook、completion；features 的 operation 引用均可解析。
- `dependencies: []` 不表示任意執行順序：無無條件 operation 相依；schema/grants、release
  verifier、fences/drain 等實際前提仍由 phase/runbook/protocol 排序。組合差異須明確計畫；
  shared dependency 不明即停止。相容 managed release 可能是 canonical CLI probe 的先決條件。
- `SATISFIED` 才 skip；`REQUIRED` 載入必要 runbook；`BLOCKED/UNKNOWN` 禁止相依寫入或
  promotion。缺權限/null/漏 namespace 或 cursor 不視為空資料或達標。
- 受支援範圍：已證明 ledger/schema/grants 的目前單管線來源；upgrade reader 接受且完整性
  正確、key conversion 無衝突的歷史 release；1024 僅明確授權且通過所有 gates 的空間。
  其他 legacy data、corruption、非空 conversion、未知 fence owner 均需審查，不提供 workaround。

## Part 4：T01–T15 決策 walkthrough

方法：逐項以代表性文字情境套用 manifest probe/completion 與 protocol/runbook gates，
檢視允許 actions 與禁止 side effects。以下全部是 **design/static verification**，
非自動 reconciliation engine、GCP dry-run、SQL cutover 或 live smoke；未偽造 fixture
執行結果。每列「符合」表示人工逐項核對規格確實導向預期決策。

| ID | 代表性 observed/desired 情境 | 實際靜態決策 / 結果 | 規格依據 |
|---|---|---|---|
| T01 | digest/traffic/config/ledger 與所有 postconditions 完整吻合 | SATISFIED，全 SKIP；只 read-only verify/report，不載歷史 runbook、不 build/apply | protocol §1/7/10；符合（static） |
| T02 | 只 Runtime inputs/digest 不同，Host/embedded frontend compatibility 已證明 | 僅不同 Runtime/Worker/Job template UPDATE；Job 不 execution | protocol §7–9、executeOnImageUpdate=false；符合（static） |
| T03 | Host 打包的 shared Node contract 改變 | Host 也列 affected；完整 provenance/input 不等不能 SKIP，BUILD/REUSE 需證據 | protocol §8；符合（static） |
| T04 | ledger 有已知連續前綴，最新 migration pending | integrity、guard/schema/grants、backup/compatibility/fence 後僅 pending；未知 checksum 不 apply | protocol §5/9；符合（static） |
| T05 | ledger 已完成，某 namespace valid<eligible | canonical REQUIRED，pending SQL 為零不重跑；repair 後全 cursor dry-run 才 promote | canonical operation；符合（static） |
| T06 | supported historical release 不相容 vs 已相容 | 前者驗證 integrity/draft/drain 後 fenced upgrade；後者 SKIP publish，僅必要 config/schema fix，pins 保留 | runtime-tools operation；符合（static） |
| T07 | active 2048、candidate 1024，無 activation approval | candidate-disabled，不當 required drift，不切換、不建立 candidate infra/IAM | manifest features/compatibility；符合（static） |
| T08 | approved new cutover，但任一 vectors/jobs 非空、IAM/benchmark fail 或 unknown | BLOCKED/UNKNOWN，無清資料、DDL/publish/promotion；待獨立授權處理 | embedding gates；符合（static） |
| T09 | 明確 target 1024 已完整 serving/identity/schema/policy/release/readiness 吻合 | 先 completed branch → SATISFIED，即使有新向量也不重跑 init/DDL/publish | embedding skip；符合（static） |
| T10 | 跳版：部分已完成，但目前還缺 SQL/repair | 依 live 差異僅 pending SQL 與 REQUIRED repair；不讀/重播歷史步驟；不明舊資料 BLOCKED | protocol §9/10；符合（static） |
| T11 | Runtime 已健康更新、Worker 仍舊、部分 SQL 已記錄 | rediscover，證明 compatible 才 SKIP Runtime/已完成 SQL；只完成 Worker/剩餘差異 | protocol §12；符合（static） |
| T12 | fence owner/ledger/probe unknown，或 incompatible execution active | BLOCKED/UNKNOWN，停止相依或全部部署；不盲 resume/open，不刪資料 | protocol §5/7/12；符合（static） |
| T13 | docs-only、frontend-only、unknown registry provenance 三組 | docs 非 inputs 不 build；frontend 視 Runtime embedded compatibility；unknown provenance BUILD | protocol §4/7/8；符合（static） |
| T14 | live numeric secret pins、unknown resources、原已 paused | preserve/report-only；無 secret/pause/resource 改動，不能盲 resume | manifest policies/config/delivery、protocol §2/12；符合（static） |
| T15 | current pipeline 替代舊 Matcher/auto planner，operation refs 均有效 | 單 current contract、deterministic Matcher、保留現行 Storyteller；全部 path/link 檢查通過 | smoke/source review + static check；符合（static） |

## 執行的驗證與限制

本節將實際 command 結果與上述靜態情境分開。scratch、依賴與原始測試輸出均在 ignored
`work/deployment/`、`work/test-env` 等，不是第二份 state authority 或正式部署 evidence。

實際 setup / inspection commands：

```bash
git fetch origin main
git rev-parse origin/main
git grep -n 'deployment.state.json'
python3 -m json.tool deploy/gcp/deployment.state.json
python3 -m scripts.ci.migration_gate
bash -n scripts/deploy/preflight.sh scripts/deploy/build.sh
git diff --check
```

透過 `pm.build_env` 建置隔離 Python，使用 lockfile 安裝 Node（第一次 npm 因 home cache
不可寫失敗，指定 ignored `work/npm-cache` 後 `npm ci --ignore-scripts --no-audit --no-fund`
成功；未變更依賴）。本地 Docker 啟動與 CI 相同 digest 的 `pgvector/pgvector:pg17`，
只綁定 `127.0.0.1:55432`。資料/socket 在 ignored work；Python fixture 嚴格要求
`/tmp/` 或 `/var/run/` socket 路徑，因此使用 `/tmp/hermes-reconciliation-pg-socket` 指向
該本地測試 socket，並實際連線 `SELECT 1` 成功。首輪使用 work 路徑遭 fixture 拒絕，
停止該測試 process tree 後修正環境重跑；未修改／跳過測試來通過。

```bash
export HERMES_HOME="$PWD/work/test-home" HERMES_RUNTIME_DIR="$PWD/work/test-tools"
python3 -m pm.build_env --source . --out "$PWD/work/test-env" \
  --extra agui --extra agui-cloud --group dev --group test
(cd examples/copilotkit && npm ci --ignore-scripts --no-audit --no-fund \
  --cache "$PWD/../../work/npm-cache")
HERMES_PYTHON="$PWD/work/test-env/bin/python" \
AGUI_LLM_TEST_ADMIN_URL=postgres://hermes@127.0.0.1:55432/postgres \
HERMES_AGUI_TEST_DB_SOCKET=/tmp/hermes-reconciliation-pg-socket \
CI_EVIDENCE_DIR="$PWD/work/deployment/basic-ci-verified" bash scripts/test.sh
```

一次性 stdlib 靜態檢查（`python3 work/deployment/check-spec.py`，不新增 permanent CI
framework）：解析 JSON；比對基準確保 7 個主要 sections、其他 service/database 原有
欄位保留；operation id 唯一、必要欄位、dependency resolve/cycle、feature references；
16 個 source/runbook/config 路徑、20 個 Markdown links；candidate-disabled 與 baseline/target
維度區別；排除 credential URL/report control path；15 個 shell examples 以 `bash -n`
檢查。read-only release probe 的 JavaScript 另經 `node --check --input-type=module`。

| 驗證 | 實際結果 |
|---|---|
| JSON / operation metadata / paths / dependency references / preservation / activation consistency | PASS（static） |
| Markdown links / shell examples / release-probe JS syntax / `git diff --check` | PASS（static） |
| migration integrity gate | PASS；未執行生產 DDL，不代表 live ledger/schema 相容 |
| 既有 preflight/build shell syntax | PASS；未修改或執行其 GCP operations |
| Python gate（`scripts/run_tests.sh`，經 Basic CI） | 39 files、166 passed、0 failed；integration 篩選／既有 skip 不視為 live PASS |
| TypeScript typecheck + Vite build | PASS；build 既有 large chunk warning 不是 production rollout 證據 |
| Node 一般 suite | 54 files passed、4 files skipped；279 tests passed、9 skipped；skipped 不視為 PASS |
| PostgreSQL control acceptance 初次 | FAIL：`openrouter-part2.pg.ts` 期待舊 pending/running 訊息，實際為 migration 026 的保守 job/history blocker |
| 更新既有 acceptance 後重跑兩個 PG acceptance files | PASS：17/17；同時驗證 pending/running 拒絕發布後 Active Release 不變；沒有更改 guard 或繞過應用失敗 |

最終再執行完整 `bash scripts/test.sh`：**PASS，exit 0**。最終 tree 的 Python 39 files /
166 passed、Node 54 files passed / 4 files skipped（279 passed / 9 skipped）、PG control
acceptance 2 files / 17 passed；typecheck/Vite build、migrations/source task contract gate
亦通過。最終輸出保留於 ignored `work/deployment/basic-ci-verified.log`；沒有把初次失敗
或 skipped cases 改記成通過。

PG acceptance 重新執行命令（使用同一 disposable PG／隔離 interpreter）：

`npm test -- --config vitest.llm-control.config.ts --reporter=dot`

一般 suite 的 9 個 skip 來自 `timeout-dimension.pg.test.ts`、`llm-validation-cloud.test.ts`、
`llm-embedding-durable.test.ts`、`migrations.test.ts` 與 `llm-vertex-flow.test.ts` 的既有
環境 gate；未把這些案例或真實 provider/IAM 當成通過。本次未執行完整 browser/dependency
audit acceptance、真實 GCP/IAM/provider smoke、TEI cold/offline benchmark、備份恢復演練、
production SQL/data repair、release publish 或 embedding activation，均為 NOT_RUN / NOT_ATTEMPTED。

本次文件被 Docker ignore 排除，Desired State/測試亦不在目前 production Dockerfile COPY
inputs；沒有改動應用 build inputs，因此未進行 Cloud Build/image rollout。本地 Vite build
僅用於 Basic CI。沒有必要調整既有 preflight 或增加永久部署 contract checker；一次性
靜態檢查已足以驗證本次 declarative references，且未形成新執行框架。

## 生產前仍需確認的條件

- 本次 main push 不等於 GCP deployment 授權。實際部署仍需 exact target + live discovery、
  read-only plan、必要授權、backup/PITR/object generation、schema/grants 和功能 gates。
- 1024 candidate infrastructure/IAM 與 active cutover 分別需明確 scope/approval；2048 baseline
  不得擅自改為候選。已有 vectors/jobs、draft conflict、unknown fence 或不符 IAM/benchmark
  不可清除資料後強行通過；已完整啟用則跳過 initializer。
- 不相容的歷史 source data、unknown migration/ledger/checksum、未支持的 release shape/
  prompt key 需 owner review；不得宣稱可從任意舊版本無損升級。
- 先前人工 pause、numeric secret pins、Bot/thread/session/release/evidence/ACL/audit 與未知
  resources 保留；只恢復本次明確變更且證明安全的 controls。
- 新規格的生產適用性仍待真正 live verification；本報告的 static walkthrough 不替代該證據。
