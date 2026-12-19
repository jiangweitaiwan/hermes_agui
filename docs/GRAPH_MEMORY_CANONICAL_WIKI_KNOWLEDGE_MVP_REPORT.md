# Canonical Wiki Knowledge MVP 實作與驗證報告

## 交付版本與範圍

- Base：`f28da91adaa9223211f0158d005c6fdb6a888c75`。
- 實作 commit：`8e5331259768f41092aed427065ec22d6cc6e78b`。
- 分支：`codex/graph-canonical-wiki`；本報告以後續文件 commit 交付。
- Runtime migration：`024_canonical_wiki_knowledge.sql`；新增 grant：`deploy/gcp/canonical-wiki-grants.sql`。歷史 SQL／grant／已發布 LLM contract 未改寫。
- 完成 Ingest 初始化、Dreaming 原子整合、Source Update/Revoke/Undo 一致性、單一 Retrieve 知識集合、Explorer projection 驗證、bounded backfill/repair、Graph-only reset/count 及部署交接。
- 未執行 GCP 部署、production backfill、production reset、live provider 呼叫或現有使用者資料清除。測試資料庫、來源及 reset 均為本次建立的隔離 fixture。

## 分階段結果與模組

| Part | 實作 | 驗證 |
|---|---|---|
| 1：契約／Ingest | `canonical-wiki-knowledge.ts`：嚴格 schema、穩定 digest、完整 evidence snapshot、builder、SQLite/PG 共用 statements、reader；`compiler.ts`／`graph-store.ts`／`graph-types.ts`：publication payload 與同交易 projection 寫入；`wiki-renderer.ts`：同 projection 渲染及 revision 標記 | Dreaming 關閉即可讀；identity-only／attributes／states；quote/hash/version；publication callback 與失去 lease 的 rollback；fresh/upgrade schema |
| 2：Dreaming／mutation | `dreaming-worker.ts`／`dreaming-rewriter.ts`／`dreaming-merger.ts`：完整 cluster、state-aware pre-LLM fingerprint、exact-dedup refs 展開、來源支持的 names/aliases、namespace/root lock + CAS、同交易 winner projection/page、redirect、decision、loser 失效；`canonical-wiki-repair.ts`／source/ingest adapters：先失效、再 deterministic repair，移除倖存來源的 LLM reingest | 語意合併 3 claims → 2 attributes；states 完整保留；state-only/revoke race；dry-run；晚期 merge callback rollback；三次 merge、loser cluster 還原、Undo、source version 更新 |
| 3：Retrieve／Explorer | `memory-net.ts`／`event-expander.ts`：只使用 `subjectKnowledge`；`storyteller.ts`／`context-builder.ts`／`retrieval-orchestrator.ts`：共同 revision、完整來源依賴、原標題與預算；`browser*.ts`／Wiki adapters：redirect root 與 canonical rendering 驗證；playground／fake provider／fixtures 同版更新 | Event IDs、分數、depth/BFS 路徑、threshold inclusive、zero-edge、無 event、as-of／scope／uncertain、signed Context、撤銷後 revalidation；Explorer Chromium 測試 |
| 4：升級／清理 | migration 024、SQLite schema、`storage/graph-reset.ts`、既有 Ingest CLI `knowledge-repair`、architecture／deployment runbook／desired compatibility 更新 | PG prefix 0/1/10 migration 重跑；已有資料的 023→024＋backfill＋readiness；SQLite upgrade；PG/SQLite reset projection 清單與 raw source 保留 |

新增行為測試集中在 `examples/copilotkit/tests/canonical-wiki-knowledge.test.ts`，共 18 項（SQLite 8、PostgreSQL 8、exact-dedup 1、SQLite schema upgrade/reset 1）。既有 Graph／Runtime／source／provenance fixtures 亦已遷移新 Net／constructor 契約。測試只使用真實儲存 adapter 與 mock LLM／encoder，沒有另造 Graph 實作。

## Before / After Memory Net 與 Context

以下是驗收 fixture 的可讀示意；`wiki:*`、`attr:*`、`src:*` 為 opaque refs 的示例名稱，實際由 namespace-safe digest 產生。S1/S2 表示兩份獨立授權來源。

Before：

```json
{
  "wikiSections": [{"text":"merged Markdown background"}],
  "wikiAttributes": [
    {"attributeId":"A01","text":"Event-driven architecture","sources":["S1"]},
    {"attributeId":"A02","text":"Feature Flag management","sources":["S1"]},
    {"attributeId":"A03","text":"Responsible for feature flags","sources":["S2"]}
  ],
  "wikiStates": ["ST01/v2.1","ST02/v2.0"]
}
```

After：

```json
{
  "subjectKnowledge": [{
    "ref":"wiki:opaque",
    "subjectId":"W01",
    "subjectName":"FeatureHub",
    "aliases":["FH"],
    "revision":"projection digest",
    "evidenceFingerprint":"live cluster/source/state digest",
    "summary":"A feature flag platform.",
    "attributes":[
      {"ref":"attr:background","text":"Manages Feature Flags","claimRefs":["A02","A03"],"evidenceRefs":["src:S1","src:S2"]},
      {"ref":"attr:design","text":"Event-driven architecture","claimRefs":["A01"],"evidenceRefs":["src:S1"]}
    ],
    "states":["ST02/v2.0/latest","ST01/v2.1/history"]
  }]
}
```

無 event 的 Context 示例：

```text
[Graph Memory — Subject Attributes]
FeatureHub: Manages Feature Flags
FeatureHub: Event-driven architecture
FeatureHub: Feature Flag platform; A feature flag platform.
Sources: attr:background, attr:design, wiki:opaque

[Graph Memory — Subject States]
FeatureHub / deployed_version:
  2026-12-17 v2.0 (latest known)
FeatureHub / deployed_version:
  2026-12-15 v2.1 (history)
```

`attr:background` 的 record 保留 S1、S2 全部 provenance，原始 A01/A02/A03 與 ST01/ST02 不變；有 Event 時仍增加既有 `[Graph Memory — Event Story]`。Storyteller 背景與 Assembler 使用同一 projection revision，無 Event 不呼叫 Storyteller。查詢 as-of 12/16 不含 12/17 的 v2.0。

Revoke S2 後不保留只有部分 refs 的合成句或舊 summary；重建 S1 的原始有效 claims，State 最新回到 v2.1。Undo 在兩來源有效時恢復各自獨立 projection；三次 merge 的測試亦確認 loser 原有 cluster 可復原。

## 實際 backfill / readiness 證據

隔離 PG 16 + pgvector 執行已有資料升級 probe：先套用 001–023、寫入舊格式 Wiki／原始 Evidence，再套用 024。升級前的非空計數：

```json
{"graph_sources":1,"graph_subjects":1,"graph_subject_attribute_evidence":1,"graph_subject_state_evidence":1}
```

Apply 結果：

```json
{"scanned":1,"eligible":1,"valid":0,"rebuilt":1,"deterministic":1,"failed":0,"redirectedProjections":0,"redirectedPages":0,"next":null,"failures":[]}
```

再次 dry-run：

```json
{"scanned":1,"eligible":1,"valid":1,"rebuilt":0,"deterministic":0,"failed":0,"redirectedProjections":0,"redirectedPages":0,"next":null,"failures":[]}
```

升級/backfill 前後四個原始表計數相同。之後只對該 disposable DB 測試 Graph-only reset，刪除 projection 1 筆、保留 raw source 1 筆。SQLite 升級／reset 另有自動測試。

Production 尚未盤點或 backfill：本次只獲實作與 push 授權。正式 cutover 必須依 `docs/CODEX_DEPLOYMENT.md` 停止 writers/readers、套用 migration/grant、按 namespace 遍歷 cursor，再確認 `failed=0`、`redirectedProjections=0`、`redirectedPages=0`、`valid=eligible`、`deterministic=0`。未達 gate 保持 maintenance，禁止舊路徑 fallback。

## 驗證命令與結果

命令中的 DB/Python 環境變數指向本次 disposable 資源，未使用 production DSN。PM 以隔離 `HERMES_HOME`／`HERMES_RUNTIME_DIR` 建立 Python，未用 raw pip/uv 修改環境。

| 命令／檢查 | 結果 |
|---|---|
| `npm ci --ignore-scripts --no-audit --no-fund`（cache 位於 ignored work） | 成功 |
| `npm test -- --maxWorkers=1 --testTimeout=15000`，啟用 PG 與 PM-built Python | **251 passed / 0 failed / 10 skipped**，55 files；包含 18 項 canonical 專測 |
| `npm run build` | TypeScript no-emit 與 Vite production build 成功；僅既有 chunk size 提示 |
| `npm test -- --run tests/migrations.test.ts tests/timeout-dimension.pg.test.ts --maxWorkers=1 --testTimeout=15000`，另啟用 migration DB | 4 passed / 1 failed；失敗已在 base commit 獨立 worktree 重現，見下 |
| `npm test -- --config vitest.llm-control.config.ts --reporter=dot`，隔離 PG | 17 passed / 0 failed；以乾淨 local fixture roles 及測試用 Host reader 連線配置執行 |
| `GRAPH_MEMORY_TEST=1 … playwright test tests/browser/memory-explorer.spec.ts --grep 'real scoped Wiki API'`，headless Chromium | 1 passed；safe Markdown、scope、dashboard、provenance、Bot isolation |
| 既有 `server/storage/migrate-cli.ts`，新資料庫 001→024 與重跑 | 成功；legacy prefix 0/1/10 migration 自動測試也通過 |
| 已有資料 023→024 upgrade/backfill/reset probe | 成功，計數見上 |
| `python -m scripts.ci.migration_gate`，PM-built Python | PASS；歷史 migrations/grants 未修改 |
| `git diff --check` | 通過 |

完整套件的 10 個 skip 包含另以專用變數執行的 5 個 migration/dimension 測試；其餘為需 real GCS 或 live provider 配置的測試。本次未使用 live GCS／Vertex／OpenRouter。未執行整個 Python application suite、全站 browser suite 或 `scripts/acceptance.sh`；此變更未修改 Python application 或前端 UI，已執行相關跨語言、PG、Graph、build 與 Explorer 檢查。沒有單獨 lint npm script。

### 已確認的既有額外測試失敗

`tests/timeout-dimension.pg.test.ts` 的 `empty initialization publishes 2048 identity and keeps timeout-only changes compatible` 失敗：`Apply the 2048 vector migration before identity initialization`。在乾淨 `f28da91` worktree 執行相同檔案亦為 **1 passed / 1 failed**。原因是既有 `empty-dimension-init.ts` 要求 event/wiki identity 兩欄都是 `public.vector(2048)`，但既有 migration 022 的 Wiki identity `vector` 欄位是 JSONB；兩個相關檔案及既有 migration 在本次均未修改。這項既有初始化工具問題需另行修正；本次保留原向量契約，沒有以跳過 assertion 或改寫歷史 SQL 將其變綠。

## 清理清單與設計界限

- 刪除 Retrieve 的 `attachWikiSections`、`attachV5WikiKnowledge`、Markdown section token matching／identity fallback 與 raw attribute/state Net 拼裝。
- 刪除平行 Net 欄位 `wikiSections`／`wikiAttributes`／`wikiStates` 與不再使用的 Section/Attribute value types；保留共用 `V4WikiState` temporal view。
- EventExpander constructor 移除不再需要的 Markdown `WikiRetriever` 依賴，所有使用方同版遷移。
- Storyteller `wikiRefs` 改驗證 opaque canonical knowledge refs；原 output task/schema、Event fallback 與 Context v2 外部契約保留。
- Source revoke 不再 enqueue 倖存來源重新跑 Parser；使用同一 projection maintenance writer。
- Evidence reader、State resolver、canonical redirect store、原始 evidence tables、舊 audit artifacts 與 Wiki 歷史保留。Wiki formatting helper 可供 renderer／fixture 使用，不是 Retrieve fallback。

明確採用的保守選擇：

1. **Mutation 的兩段提交**：先在既有 source/undo mutation 交易原子失效 projection/page，再立即 deterministic repair；object staging／原文及 ACL 驗證不放入 PG SQL lock。短暫無知識與 repair 失敗均 fail closed，輸出 count-only diagnostic，使用同一 CLI 重試。沒有新增背景 job 或 runtime 模式。
2. **無法證明的歷史整合結果不重用**：舊 artifact 沒有本版完整 current evidence fingerprint；回填以有效 Evidence 建立，`deterministic` 回報數量，可能暫時失去語意去重／summary。沒有舊 Markdown 匯入或額外 LLM rewrite。
3. **ACL 保守省略整份 projection**：任何必要來源不可讀就不回傳整份不可拆知識，避免保留部分依賴的合成文本；跨 bot record grouping 保持既有拒絕規則。
4. **上限不裁切證據**：snapshot 最多 20 sources／256KiB、最多 4096 aliases/claims/states/member IDs；Rewriter 64KiB。超出 writer budget 拒絕；Net 上限省略整個 item 並記錄 reason。沒有刪引用以湊預算。
5. **Undo 的相依順序**：新 decisions 保存 loser 的前一版 flat redirects。若較晚 merge 已取代某舊 decision 的 ownership，要求先 Undo 相依 merge；不猜測 split。歷史缺少 undo snapshot 的複合 cluster 亦明確拒絕不安全還原。
6. **穩定性**：fingerprint 包含 namespace、member set、source/version/hash、identity/alias、全部 attributes／states 的內容與時間。State 的記錄寫入時間 `recordedAt` 不影響內容 fingerprint，以避免同 publication 重試產生假變更；State 的實際時間、scope、certainty、status 與 evidence 都參與比對。

後續建議：在正式維護窗執行全 namespace backfill/promotion gate；另案修正既有 empty embedding initialization 的 schema 偵測，並按需要執行 live cloud acceptance。不得以這些後續工作為理由提前宣告 GCP 已部署。
