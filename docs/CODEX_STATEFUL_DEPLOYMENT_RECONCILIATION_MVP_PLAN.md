# Hermes AG-UI — Stateful Deployment Reconciliation MVP 實作計畫書

- Repository: https://github.com/jiangweitaiwan/hermes_agui.git
- Target branch: main（實作前確認最新 HEAD）
- 日期：2026-12-21
- 性質：第二階段部署規格重構；交付 Coding Agent / Codex 執行
- 原則：MVP、現有 native GCP 部署路徑、最小差異、Stateful Reconciliation
- 本計畫授權 repository 實作與非生產測試，不代表授權實際 GCP 部署、Secret 變更、資料重置或 embedding cutover。

## 1. 背景及目標

目前已具備 `docs/CODEX_DEPLOYMENT.md`、`deploy/gcp/deployment.state.json`、`scripts/deploy/preflight.sh`、`scripts/deploy/build.sh` 等部署基礎，並由 Codex 直接使用 GCP native commands 部署，GitHub Actions 只負責 application CI。

現有部署文件採 Read Target → Discover → Compare → Plan → Test → Apply → Verify → Report，但第 17 節 Current compatibility and conditional upgrades 持續累積版本特定說明，第 18 節之後又追加 Agentic Graph retrieval and Runtime tools。此情況使部署者需要從歷史規則判斷最新有效的部署契約，且有誤執行舊操作、重複發布 release、套用過時 smoke tests 的風險。

本次目標：**部署不重播版本歷史，而是比較目標 commit 所定義的 Desired State 與即時取得的 Observed State，消除受管理的差異，再驗證結果。**

Codex 在部署 V3 時，不需閱讀 V2 的升級說明；但若 V3 仍需要一項尚未完成的資料轉換，則應由實際狀態觸發對應的 operation。判斷依據是 state predicate，而非版本號或歷史部署報告。

### 1.1 實作前核對

以下為方案設計時查閱的 main 檔案：
- [CODEX_DEPLOYMENT.md](https://github.com/jiangweitaiwan/hermes_agui/blob/main/docs/CODEX_DEPLOYMENT.md)，blob SHA `119c53abcd055e8028e7f174203a5b2fedeaaa2a`。
- [deployment.state.json](https://github.com/jiangweitaiwan/hermes_agui/blob/main/deploy/gcp/deployment.state.json)，blob SHA `0bf9fd5248e820eeade8f3ce1e69bdacbd4dd4e5`。

這是文件基準，不是生產 GCP 狀態或 release commit 證明。實作者須以最新 target commit 的程式、配置 parser、migrations、grants、測試和操作 CLI 核對本計畫，若名稱已有變更，採現行實作而非恢復淘汰功能。檢查相關 AGENTS.md、所有部署規格引用及現有 JSON 讀取者。

## 2. 架構決策及非目標

### 2.1 Source of Truth

| 元件 | 權威資料來源 | 維護政策 |
|---|---|---|
| Deployment protocol | docs/CODEX_DEPLOYMENT.md | 原地更新通用流程，不寫版本歷史 |
| Desired State | deploy/gcp/deployment.state.json + target commit source | 原地更新受管理目標、契約、操作入口 |
| Observed State | 當次 GCP、DB、Vercel 即時查詢 | 每次重新取得；私有暫存非權威 |
| Conditional Operations | docs/deployment/operations/ | 按狀態差異選擇；過時操作移除 |
| Functional Verification | 現行 source tests 與 docs/deployment/smoke/ | 原地更新最新功能契約 |
| Deployment Report | docs/deployments/ | 追加實際結果，絕非部署控制輸入 |
| Historical documentation | Git history | 不需在 main 維護版本說明副本 |

Desired State 不等於上次部署狀態，不得把 production inventory 複製成目標後覆蓋使用者設定。受管理欄位對齊目標；preserve 欄位保留實際設定；未知資源僅回報。

### 2.2 不做的事情

- 不引入 Terraform、Pulumi、Kubernetes、部署 controller、workflow engine、條件 DSL 或新的部署服務。
- 不增加 deployment journal、operation ID、recovery database、GitHub Actions deploy。
- 不重新設計 Graph Memory、Embedding、LLM registry、Host/Runtime contracts 或應用功能。
- 不改變生產 resource sizing、IAM、schedule、queue policy、資料維度、Active Release 或部署授權。
- 不刪除已發布 SQL migrations、修改其 checksum、清除資料或改寫歷史 release。
- 儘量重用既有腳本和 CLI；不為每個 runbook 建立新的自動執行系統。

## 3. 目標檔案結構

```text
docs/
  CODEX_DEPLOYMENT.md
  deployment/
    operations/
      canonical-wiki-repair.md
      runtime-tools-upgrade.md
      embedding-1024-cutover.md
      # 其他僅在 source 核對後確有必要的操作
    smoke/
      graph-memory.md
  deployments/
    <timestamp>.json             # 維持既有歷史報告
deploy/
  gcp/
    deployment.state.json
    ...                         # 保留配置模板、grants、build definitions
  embedding/
    ...
scripts/
  deploy/
    preflight.sh
    build.sh
    ...                         # 僅必要的既有腳本增修
work/
  deployment/
    observed-state.json          # 可選、ignored、redacted、非 repo artifact
    reconciliation-plan.json     # 可選、ignored、本次計畫
```

檔名為預定方案，可依 repo 既有命名慣例小幅調整，但不得另建第二套同職責的規格。

## 4. Part 1 — 歷史規則盤點與 Conditional Operations 拆分

### 4.1 盤點並分類

逐條檢查現有第 17 節，以及第 18 節後追加的 Agentic Retrieval / Runtime Tools。分類表應在實作報告中列出「原位置 → 目前有效性 → 新位置或移除原因」。

| 原始內容 | 預定處置 |
|---|---|
| Self-hosted embedding candidate verification / cutover / rollback | 拆成 embedding-1024-cutover.md（必要時 candidate 驗證作為同一 runbook 的獨立階段） |
| Ingest reliability / Inspector migration 020 | 一般 ledger migration 交由通用流程；只保留最新 Inspector 所需的 contract、grants、維護或 smoke；若仍有非標準必要轉換，獨立 operation |
| Parser / deterministic Matcher compatibility | 依目前 Graph pipeline 與 tests 確認仍有效的規則；淘汰舊管線及其 smoke；不得恢復已刪除 Matcher |
| Canonical Wiki Knowledge | 將 namespace readiness / knowledge-repair / promotion gate 拆為 canonical-wiki-repair.md |
| Agentic Graph Retrieval / Runtime tools | 將 migration/grants、fenced control-upgrade、匹配 Host/Runtime 的特殊配置轉換拆為 runtime-tools-upgrade.md；最新使用行為移至當前 smoke |
| Additional configuration | 通用 preserve、source-derived、immutable policy 留在 protocol 或 state；特殊啟用/遷移獨立 operation；淘汰歷史規則 |

不能只移動段落：須去除與最新 source 不相符的內容，保留有效安全規則、必要命令及可操作的完成條件。沒有充分證據不得刪除尚會影響受支援來源狀態的必要轉換。若無法自現行 source 證明過舊狀態可升級，回報 unsupported / needs review，不能假定已完成。

### 4.2 Runbook 契約

每份 runbook 必須包含：

1. Purpose / target postconditions（要達成何種目標）。
2. Applicability（可查詢的 live predicates，在哪些目標功能啟用時適用）。
3. Skip condition（以實際結果驗證完整達標；不能只看版本號或上次報告）。
4. Read-only probes（命令、資料來源、足以決策的輸出、不輸出 secrets）。
5. Preconditions（依賴、operator authorization、備份、fences、drain、IAM）。
6. Procedure（使用既有 source-defined CLI / native commands；順序、參數、執行者與範圍）。
7. Postconditions / verification（可重複查詢及客觀驗證）。
8. Interruption / failure / rollback（區分未開始、部分完成、已完成、未知；禁止無條件重做）。

每個 predicate 至少能判定 SATISFIED、REQUIRED、BLOCKED 或 UNKNOWN。已有規則的 probe 不應以寫入型 migrator、control publish、repair apply 代替。UNKNOWN/BLOCKED 禁止相關 production mutation 或 promotion；無法排除共同相依性時停止部署。

### 4.3 特殊 operation 保留要點

**Canonical Wiki**：從現行 source 確認 migration 024、canonical-wiki grants、projection-only reader/writer、knowledge-repair CLI 和實際 readiness 判準是否仍有效。若有效，保留逐 namespace dry-run、所有 cursor 完成、適用的零錯誤與 eligible/valid 等 promotion gate；保留 evidence/ACL/merge artifacts，不啟用舊 fallback。如果沒有 eligible data，只需要正確 schema、grants 及 readiness；不是自動重建資料的命令。已符合 readiness 可略過 repair。

**Runtime Tools**：確認現行 source 的 migration 025、runtime-tools grants、signed run-bound catalog、trusted template allowedRuntimeTools、Host endpoint/audience、Host/Runtime task contract、control-upgrade 及 Active Release 相容性。只在不相容狀態且目標要求時進行必要的 release 轉換；不得每次部署都 publish 新 release、改寫舊 release 或切換仍在執行的 pinned calls。不把舊 Host 作為未經驗證的 fallback。

**Embedding 1024**：候選服務與 Active embedding space 必須分離。依現有配置，2048 是現有相容性設定，1024/BGE-M3 是尚未證實上線的候選；此次規格重構不得將候選視為 active，也不執行切換。保留 immutable model/image identity、TEI offline startup、IAM、benchmark、migration 026、實際 schema/index/identity/Active Release、empty vectors/jobs、closed fences、backup 及 rollback 限制。現有 source 的 init-1024 read-only/apply 指令須核對。Candidate 驗證失敗或非空空間不得以清資料、向量 padding 或外部 fallback 通過。已有 1024 向量時不得僅切回舊 release。已完成且 identity/schema/serving 皆吻合，跳過 cutover。

**SQL migrations**：既有 020/024/025/026 等還是 immutable migration 歷史，不因拆文件而刪除。SQL ledger 對齊不必重播歷史 Markdown；schema migration 與 data backfill、config activation、release publish 分開判定。Grants 的有效目標以當前 schema 為準，不重新執行已淘汰表的 grants。

### 4.4 Part 1 完成條件

- 有效特殊操作可獨立執行和驗證；每份具觸發與跳過條件。
- 沒有需先閱讀舊版本部署說明才能使用的隱含前置條件。
- 已淘汰敘述、衝突規則移除且有 inventory 理由。
- 未造成應用功能或部署實際狀態變更。

## 5. Part 2 — 強化 deployment.state.json

### 5.1 設計

重用既有 JSON。保留 environment、images、services、jobs、database、configuration、delivery、frontend 等結構及 preserve 規則。增加或整理三類契約：

- current target compatibility：目標 source 要求的當前相容性條件。
- feature/activation：required、conditional 或 candidate-disabled 等明確啟用狀態；live state 不寫在 desired。
- operations：穩定 operation ID、適用前提、decision probe 摘要、runbook path、必要的 dependency/phase，以及完成條件摘要。

MVP 採靠人與 Codex 可讀的 declarative manifest，不需程式化解析所有 probe 或開發 when expression engine。檔案提供唯一的操作索引；詳細狀態探測和命令放在 runbook，避免兩處反覆複製命令。以下是**示意增量片段**，實作不能直接覆蓋現有完整 JSON。

```json
{
  "schemaVersion": 2,
  "operations": [
    {
      "id": "canonical-wiki-repair",
      "appliesWhen": "Target requires canonical knowledge; any namespace readiness not satisfied",
      "probe": "Inspect schema and grants, then run current knowledge readiness dry-run for all eligible namespaces",
      "phase": "after-schema-before-promotion",
      "runbook": "docs/deployment/operations/canonical-wiki-repair.md",
      "completion": "Target schema and every required namespace readiness satisfied"
    },
    {
      "id": "runtime-tools-upgrade",
      "appliesWhen": "Target requires current Runtime tool contract and live release/config are incompatible",
      "probe": "Compare current signed tool/task contracts, release and trusted configuration",
      "phase": "fenced-before-consumer-promotion",
      "runbook": "docs/deployment/operations/runtime-tools-upgrade.md",
      "completion": "Compatible release, configuration and matched consumers verified"
    },
    {
      "id": "embedding-1024-cutover",
      "appliesWhen": "Explicit target activation approved and observed embedding space differs",
      "probe": "Inspect approved model identity, candidate gate, database-wide schema and vector/job/fence state",
      "phase": "fenced-before-embedding-consumer-promotion",
      "runbook": "docs/deployment/operations/embedding-1024-cutover.md",
      "completion": "Target serving identity, schema, policy and active release match"
    }
  ]
}
```

上例的 schemaVersion 2 僅在確認現有 consumers 已相容或完成必要的小幅同步修改時使用；不因任意 schemaVersion 變更而引進 runtime deployment-state 管理器。

特別規則：
- Embedding candidate 可被定義與驗證，但未經 explicit activation approval，不能在例行 deployment 修正為 active 1024。現有 active 值透過 live discovery 取得；現行 source 對 active 的相容性期望與候選目標各自命名。
- Operation 選擇索引本身須有可操作的 read-only discovery 摘要；先用索引判斷，只有 required 或需釐清 blocker 的條件才載入對應完整 runbook。已知 satisfied 的歷史操作不進 context。
- migrations 清單、build input hash、task contract fingerprint、model manifest 等維持 source-derived，不在 state 重複 hardcode 歷史值。
- 受管理 topology、config required fields、preserved pins 和不受管理 drift 明確區分。未知 extra resources 不刪除。
- 若 desired 不足以判定某項生產變動（例如缺少明確啟用選擇），不可將 live 值擅自改成任意 target；標為 unresolved。
- 當缺少 schema/read permission 時，不把 null、空列表或未查詢結果當成已完成。

### 5.2 最小規格檢查

先盤點 JSON 讀取途徑。優先利用現有測試、Python/Node JSON parser、輕量文件 contract check；不新增依賴或大套 CI：

- JSON 可解析、operation ID 唯一、runbook/必要路徑存在。
- 每個 active operation 有 applicability、probe、phase、completion，並且依賴引用可解析（若使用）。
- 檢查 schemaVersion 與既有 consumers。
- 主文與 state 的引用有效；候選及 active 契約不自相矛盾。
- 不在 state 出現 secret value、DSN 明文、部署 report 路徑作為 control input 或歷史版本升級鏈。
- 不硬編列所有既有資料庫 migration 或假造未知生產值。

## 6. Part 3 — 重構通用 protocol 及當前 smoke

### 6.1 主文目標章節

1. Principles & Scope
2. Source of Truth / State ownership
3. Authentication & authorization
4. Resolve Target / test evidence
5. Discover Observed State
6. Resolve Desired State
7. Compare and Plan
8. Test and build
9. Database migration & standard rollout
10. Conditional operations & dependency ordering
11. Rediscover and verify
12. Failure handling & interruption
13. Deployment reports
14. Fresh Installation
15. Specification maintenance

其中 conditional operations 章只說明如何從目標 state 選擇與執行 runbook，不內嵌版本專屬操作。歷史 topology 說明改為 target state 引用或必須 live probe 的提示。不因精簡內容而移除現有通用必要命令（OIDC、preflight、build、migrators、測試入口、驗證、native rollout）。

### 6.2 Reconciliation protocol

| Step | Codex 必須完成 |
|---|---|
| Resolve target | 確認授權、exact commit、clean tree、test evidence 與 target state/source |
| Discover | 即時 inventory、serving traffic/digests、DB ledger/checksums/schema/grants、Active Release、fences/jobs/queues、config secret refs/pins、Vercel target |
| Compare | 每項 managed target 比對 actual；preserve 欄位不覆寫；未知欄位不假設 |
| Plan | 資源級 actions、必要 operation、dependency/phase、理由、tests、maintenance/authorization、unknowns |
| Test/Build | 依既有 Basic CI、受影響 integration/acceptance；驗證完整 immutable build provenance |
| Apply | 依相依性、必要 fences、migration、conditional operations、匹配 consumer 版本、promotion 等順序 |
| Verify | 再次查詢 observed，檢查 desired 達成、功能 smoke、相關 side effects；未驗證不得標 PASS |
| Report | 依既有格式產生 evidence；下一次 deploy 不讀 report 作 control input |

Observed State 可使用私有、ignored `work/deployment/` 工作檔；是否形成 JSON 由 Codex 決定，MVP 可只保留 redacted inventory 和短計畫。利用現有 preflight，若需要僅增加有限 read-only probe；保留 GCP command 實際輸出中必要且安全的欄位。無需建立常駐 state store。

Plan 應在 production writes 前呈現下列欄位，可用 Markdown 表格或私有 JSON（非新永久 schema）：
- target SHA、各 managed resource observed/desired、BUILD/REUSE/UPDATE/SKIP/MIGRATE/OPERATION/BLOCKED、理由及 evidence。
- operation 的 REQUIRED/SATISFIED/BLOCKED/UNKNOWN 與執行順序。
- 明確說明需額外授權的 IAM/secret/infra、維護及不可逆操作。
- test scope、驗收門檻、未驗證項目。

區分 build resources 與 rollout resources；雙映像 build 不表示每個 service/job 必須 update。基於完整 transitive inputs 檢查 Host 包裝的 Node contract、Runtime embedded frontend assets、registry source provenance；未知 equivalence 必須 build。無相容性證據不得跳過受影響 consumer。

已符合 desired 且健康則 SKIP；除必要的 read-only verification / report 外，不建映像、不更新 revision、不重跑 migration、不 publication、不改 IAM/queue/scheduler、不執行 migration Job。基礎 CI 文件更改是否免測依當前 repo policy，不另外擴充通用 CI。

### 6.3 須保留的通用安全措施

- 未授權不寫 production；常規已授權部署不用每一步重新確認，但超出 scope 的資料轉換、secret / IAM / infra 不得自動執行。
- 使用既有身份、保留 numeric secret version pins、config 與既有資源；不洩露憑證或原始 private evidence。
- 既有 ledger、schema、grants、source SHA256 揭露不一致時停下診斷；不手動偽造 migration history。
- schema 不相容、mixed-worker/task contract 或 side-effect 不確定時採現有 maintenance/fence/drain/pause。no-traffic candidate 不等於 side-effect fence。
- 先取得備份/PITR 及必要 object-generation recovery；維持資料、bot、thread、release pins 與 audit。
- 只恢復本次有證據安全且明確變更的 queue/scheduler/fence；不盲目 resume。
- migration Job 更新 image 不是授權執行該 Job。
- rollback 需驗證舊 code 對當前 schema/config/release/task contract 相容；禁止自動 schema downgrade或 destructive restore；不相容時優先 forward fix。
- 未知或未證實 drift，不自動刪除。

### 6.4 Current smoke

建立當前 Graph Memory smoke 文件，依目標 source 確認：
- isolated namespace 的 Document/Session ingest、當前 Parser/Abstractor/publish/indexing，以及 Inspector 當前 checkpoint/失敗行為。
- 現行 canonical wiki / retrieval / Dreaming / identity / ACL / revoke（僅受影響的契約），使用實際 active embedding space，而非硬編一個候選維度。
- 現行 agentic retrieval：一般 turn 不啟動已淘汰 auto planner/prefetch；/recall 與 graph_memory_search 遵守現行 contracts；原生工具結果重播不重複 search（以當前 source 為準）。
- 禁止把歷史 Matcher LLM、Storyteller 或舊 pipeline 假設直接沿用為 current smoke；核對是否尚存在及其定義。
- Host/Runtime、LLM management、SQL、Frontend、Job 和 authenticated health 的通用檢查維持於 protocol / 現有 tests。
- 不虛構歷史 LLM artifact，不修改 production knowledge；真實 provider/IAM 不以 hermetic mocks 代替。

每次只跑 affected smoke + 相容性必要交叉驗證，無變更不需要為了驗證而新增 production session。對受影響且必要但無法跑的 live 檢查，記為 NOT_COMPLETED，而不是 PASS。

### 6.5 中斷案例

重啟部署時 reread target + desired + rediscover，不根據上次 report 或 journal 自動執行：
- 已有證實相符 digests → REUSE。
- Runtime 已更新且健康、Worker 仍舊 → 按相容性完成 Worker 更新。
- SQL ledger 已記錄且 schema/grants 已對齊 → SKIP migration；若後續 projection 尚未完成則獨立觸發 repair。
- fence 或執行中 operation 來源、owner 不明 → BLOCKED；不可猜測此次曾改動過哪些資源。
- 部分 cutover 或 incompatible mixed state → 依必要 operation read-only probes 診斷；未達 promotion gate 不切換 traffic。

## 7. Part 4 — MVP 驗證與部署情境演練

本次驗證為 repo 文件、靜態契約及非生產 fixture/dry-run；不需要為了測試計畫而進行實際 GCP 部署。用表格/fixture 驗證決策，只有既有程式需要調整時才增加少量有價值的 regression tests，避免再次建立龐大 CI/CD 支援系統。

| ID | 情境 | 驗收結果 |
|---|---|---|
| T01 | No-op：serving digest、traffic、config、ledger 及 operation postconditions 已滿足 | 全部 SKIP；無 production mutation，無歷史 runbook 載入或 apply |
| T02 | 純 Runtime image update，Host/Frontend 完整輸入相容 | 只更新差異資源；Job image update 不執行 Job |
| T03 | Host 的 shared Node contract 有改動 | 不將其誤判成可安全 SKIP；依 source/provenance 取得有效 image |
| T04 | 最新 SQL ledger 尚缺 migration | 檢查 checksum/schema/grants、備份及相容性；僅執行 pending |
| T05 | Ledger 已達標但 canonical readiness 未達標 | 選擇 canonical-wiki-repair；不重播 migration 或舊版升級 |
| T06 | Runtime Tools active contract 不相容 / 已相容兩組 | 前者選擇 fenced upgrade；後者 SKIP，保存 release pins |
| T07 | 2048 active、1024 candidate，未授權 activate | 不切換 active 空間；不將候選視為 required drift |
| T08 | 1024 cutover 已授權，但 vectors/jobs 非空、IAM/benchmark 失敗或 unknown | BLOCKED；不清資料、不 promote |
| T09 | 1024 已完整達到啟用目標 | 跳過 cutover，不 repeat publish/DDL |
| T10 | 跨版本部署：跳過實際已完成的歷史轉換；另有當前目標必要但未完成的轉換 | 只載入必要 operation；不可跳過仍必要的 SQL 或 repair |
| T11 | 中斷：Runtime 已更新、Worker 舊，部分 migration 已完成 | rediscover；符合健康與相容條件才 SKIP；只完成剩餘差異 |
| T12 | Unknown fence/ledger/probe，或 active incompatible execution | BLOCKED；不盲目 resume、移除 fence 或執行破壞性修復 |
| T13 | 目標為文件修改、frontend-only、未知 registry provenance 分別演練 | 依完整 build inputs 分類；文件不做無謂 build；未知來源須 build |
| T14 | live secret pins、未知 resources、使用者原有 pause | preserve/report-only，不因 state 重構修改 |
| T15 | 最新 smoke 已替代舊 Matcher/Planner 等規則；全部 operation path 有效 | main 文件不含互相衝突的舊測試或增量升級說明 |

T01–T15 可用代表性的 state fixtures 或逐一 dry-run decision walkthrough 記錄預期、實際、PASS/FAIL/NOT_RUN。只有真實執行的測試標示 PASS，walkthrough 的結論須標為 design/static verification，不偽造 live smoke。若需要修改 shell script，執行適用的語法檢查與既有測試；若只改規格文件，依現行 CI policy 驗證文件契約即可。

## 8. 長期維護政策（寫入 CODEX_DEPLOYMENT.md）

| Change | 更新對象 |
|---|---|
| 普通應用功能（部署契約不變） | 不必修改部署文件 |
| 一般 additive schema | 新 SQL + 現行 migration/grants/test 規則，不追加歷史說明 |
| 管理 topology/resources/config/secret refs | deployment.state.json + relevant templates |
| 特殊狀態轉換 | 獨立 operation + state reference |
| 現行架構/驗證需求改變 | 更新 current compatibility / smoke，刪除過期內容 |
| 一般部署流程改變 | 更新主 protocol 原段落 |
| 已實際部署 | docs/deployments/ 新報告，保留歷史 |
 
Operation 可在仍支援舊來源升級時保留，即使當前生產已完成；符合完成條件應直接跳過。當功能淘汰、轉換已被通用流程取代，或舊來源狀態明確不再支援，移除 operation 與所有 references，歷史文件從 Git history 查閱。若未知來源尚未完成，不得把移除 operation 當作遷移成功。

每次架構重構應檢查部署契約與 smoke 是否存在已淘汰內容；禁止在主文末尾新增版本特定升級章節。不得維護手動 current.state.json 作為權威資料；不可用最新 deployment report 代替 live discovery。

## 9. 交付物及執行順序

依 Part 1 → Part 2 → Part 3 → Part 4 完成，可分成小型可 review commits。任何階段不得讓最終 main 既缺通用 procedure 又缺必要 runbook；若分階段提交，連結與索引需同步有效。

交付：
1. 新版 docs/CODEX_DEPLOYMENT.md。
2. 更新後的 deploy/gcp/deployment.state.json。
3. 必要且有效的 operations 與現行 smoke 文件。
4. 如必要，小幅調整既有 preflight 或契約檢查（說明理由），不另做 deploy framework。
5. 一份 docs/CODEX_STATEFUL_DEPLOYMENT_RECONCILIATION_MVP_REPORT.md，記載：
   - target commit、變更檔案、Part 1–4 行動及結果；
   - 歷史規則 inventory / relocation / removal reason、新舊契約映射；
   - state 欄位與 operation 觸發條件、已知支援範圍；
   - T01–T15 驗證方法、實際結果、執行過的命令與未執行事項；
   - 仍需使用者確認的 activation 或生產前置條件、限制；
   - 明確聲明此次是否實際部署（預設 NOT_COMPLETED / NOT_ATTEMPTED for live deployment，不產生虛構部署歷史報告）。

## 10. Definition of Done

- [ ] CODEX_DEPLOYMENT.md 是通用、當前有效的 protocol；不再存在第 17 節式的歷史增量章節及尾端追加升級說明。
- [ ] deployment.state.json 是單一 Desired State 入口，無第二份手動 current-state 控制文件。
- [ ] Codex 僅以 target commit + live discovery +必要 operation 選擇部署行動，不需閱讀過往 deployment reports 或歷史版本升級文件。
- [ ] 有效 migration、grants、release pin、backfill、cutover、candidate gating、IAM 及 rollback 安全條件未因文件精簡遺失。
- [ ] candidate 與 active 目標、環境 preserve 規則、UNKNOWN/BLOCKED 清晰且不自相矛盾。
- [ ] 受支援的跳版、No-op、部分中斷與差異更新可依既有 native 操作演練，不新增歷史 recovery framework。
- [ ] 引用、JSON、現行 smoke 與 source 契約通過適用的檢查；報告清楚列出實際執行、靜態驗證、未驗證與限制。
- [ ] 生產資源、資料、Secret、IAM、Active Release 未因本規格重構被擅自改動。

**最終成功標準：Codex 在執行任何受支援版本的部署時，只需知道目標狀態、當前實際狀態及消除兩者差異的必要操作；歷史部署過程不再是部署輸入。**
