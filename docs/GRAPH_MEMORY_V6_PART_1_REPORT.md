# Graph Memory V6 Part 1 實作報告

## 範圍與狀態

**Part 1 實作與 §3.11 功能驗收完成；完整發布 acceptance 仍受依賴安全審計阻擋。**

依 `GRAPH_MEMORY_V6_SESSION_EVENT_INGEST_MVP_PLAN.md` §3 實作，基於使用者指定的
`f201e7a05c9b643d02e3e7a4a1ee0256dd89821e`。初始工作目錄乾淨，沒有回退其他改動。
先前只有 Message Boundary 基礎便停止，是執行缺漏；本次補上完整 V6 活躍路徑及驗收。
Part 2 的完整 Session Snapshot admission、閒置排程及跨 Snapshot replacement 尚未開始。
本次沒有部署、查詢正式資料庫、呼叫真實模型或發布 LLM Release。

## 已交付

- 現有 completed-turn adapter 保存 Host Message ID、role、可選 timestamp、原文及 UTF-16
  boundary；不補造歷史 ID／時間。原始 Source 與舊 completion redelivery 保持 immutable。
- 唯一活躍 Parser 改為 schema 6 的 `evidence/events/wikis`。Session Evidence 必須指定
  Message ID；只在該 Message 中 exact 或保守 normalized matching，拒絕歧義、跨角色、
  數值／程式碼改寫及 renderer label 引用。Attribution 由 Message role 決定。
- 全域 refs、participants、parents、Fact endpoints、時間 anchors 及 State/Event 時間
  先驗證，再排除無證據的 optional claims。必要 Event／Wiki／Fact 引文不合法則整次拒絕。
  未知發生時間保持未知，不使用 ingest 時間補值。
- 單一 Parser 後接 deterministic Graph Assembler、Wiki Renderer、atomic publication。
  Event Summary／participants／Facts 是權威資料，只有明確 directed Facts 產生 Edges。
  State 直接參照 Event，沒有 narrativeRef；單 Subject observation、zero-edge、static Wiki、
  empty result 均有測試。不引入同步 matcher、rewriter 或第二個語意模型。
- Lease、CAS、review/correction、checkpoint、retry、release/job pins、embedding outbox
  沿用原有工作機制；Renderer 每次重試重新讀取 CAS 狀態。重送不重複發布。
- Retrieve／Explorer／Storyteller citations／Dreaming／revoke 使用相同正規化記錄。
  Event Summary 只有全部 Evidence 均可讀且原文／版本／ACL 驗證成功才可呈現；缺少任一
  支持時整個 Event fail closed。Event Summary embedding 不拼接 Fact text。
- UI stages 為 `source_admission → parser → graph_assembly → wiki_renderer → publication
  → embedding`；raw／normalized artifacts 與組裝 counts 可檢閱。Explorer 顯示原始引文、
  Message ID、role attribution、offset。LLM Management 不再提供 Abstractor task。

## Schema、遷移及 legacy 移除

PostgreSQL 新增 migration `027_graph_memory_v6.sql`，先前 migrations 不變。
SQLite 與 PostgreSQL 共用 `v6-storage-schema.ts` 的儲存契約：

| 記錄 | 職責 |
| --- | --- |
| `graph_evidence` | 一份原始引文、Source/version、Message ID、position、hash |
| `graph_event_evidence` | Event 所需 Evidence refs |
| `graph_events` | Summary、participants、權威 Facts 與各自 Evidence refs |
| `graph_event_subjects` | 純 Event/Subject membership index |
| `graph_fact_edges` | 可由 Event Facts 重建的 directed projections，unique event/fact |
| `graph_attribute_claims` / `graph_state_claims` | claims 及 Evidence refs，沒有重存引文 |
| `graph_claim_evidence` | claim 引用 Evidence 的 join index |

`graph_fact_evidence`、`graph_event_fact_evidence`、subject claim evidence 及
`graph_event_memberships` 為 read hydration views；舊 DTO 的 evidence／narrative/time
由查詢組裝，並非另一份權威儲存。舊 Edge DTO 可讀欄位仍存在於相容讀取邊界，
V6 Fact 與持久化 projection 已移除舊 state-slot／relation-enum 欄位。

已移除活躍 V5 Parser/schema、Relation Abstractor/validator、`graph_relations` role、
`ingest-abstractor` task 及舊 Edge Evidence writer。歷史 artifacts/releases 仍唯讀保存，
舊 `wiki_merge` label 只作歷史顯示映射。Manager upgrade 建立新 candidate，
不修改 published release 或默默改寫 Job pin；仍被 fallback 引用的 retired route 會阻止升級。

**遷移不會自動轉換有內容的 V5 Graph。** 若發現既有 V5 subjects/events/evidence/claims
或未完成 jobs，SQLite／PostgreSQL 都會阻止不安全升級並保留資料；隔離測試驗證 rollback。
只有空舊 Graph 且無未完成工作時才轉換 schema，保留 Sources、completed Jobs 及歷史。
這符合 §3.11「既有資料或禁止不安全變更」驗收，不能解讀為正式資料已無損轉換。
有資料的部署須另備受審核的 conversion/re-ingest、備份與 provenance 核對方案。

部署 manifest、六份 registry/config 範例、Host task contract、獨立 release note、
[V6 migration runbook](deployment/operations/graph-v6-migration.md) 及 grants 已同步。
正式切換須先 live discovery，對齊 Host/Runtime/Worker/frontend 及新的 task contract；
既有 embedding/provider/secret 設定不因本次變更重設。

## 模擬 trace

`graph-v6-pipeline.test.ts` 使用兩則可見 Message、兩段原始 Evidence，第一段宣告
Alice 為 FeatureHub 維護者，第二段記錄部署 v2.1。Parser 回傳帶 refs 的明確 Fact 及 State。
第二段故意省略 Markdown `**`，resolver 成功還原原文及 offset。

| 輸出 | 實際斷言數量 |
| --- | ---: |
| Subjects | 2 |
| Wikis | 2 |
| Events | 1 |
| Edges / Facts | 1 / 1 |
| States | 1 |
| Attributes | 1 |
| Memberships | 2 |
| Evidence records | 2 |
| 語意 LLM calls | 1（只有 ingest-parser） |

測試亦核對 physical tables、normalized stage counts、directed retrieve、重送及 revoke。
三位參與者只產生指定的一條 Fact，不產生 clique。混合 user/assistant 支持維持保守
`assistant_unverified`，不把助理建議升格為使用者確認。

## 實測驗證

驗證使用 PM 建立的隔離 Python environment、系統 Chromium、disposable 本機 pgvector
PostgreSQL 17，沒有正式憑證或真實 provider。測試 logs 保存在 ignored `work/v6-*`。

主要命令（環境變數指向上述隔離環境與 disposable DB）：

```bash
HERMES_PYTHON=... HERMES_AGUI_TEST_DB_SOCKET=... scripts/run_tests.sh tests/hermes_agui tests/scripts/test_cicd_integrity.py -m 'not integration' -j 2
npm test --prefix examples/copilotkit -- --maxWorkers=1 --testTimeout=15000 --reporter=dot
npm test --prefix examples/copilotkit -- --config vitest.llm-control.config.ts --maxWorkers=1 --reporter=dot
npm run build --prefix examples/copilotkit
# 下列 Playwright 命令在 examples/copilotkit 執行，Chromium executable 明確指定
playwright test --config playwright.llm-control.config.ts
playwright test --config playwright.graph-v2.config.ts
playwright test --config playwright.ingest-inspector.config.ts
MULTI_BOT_TEST=1 playwright test tests/browser/chat.spec.ts tests/browser/graph-routing.spec.ts
GRAPH_MEMORY_TEST=1 playwright test tests/browser/memory-explorer.spec.ts
```

| 驗證 | 實際結果 |
| --- | --- |
| Node 全套（SQLite + 本機 PostgreSQL，含歷史 migration／Host completion chain） | 60 files passed；340 passed、4 skipped、0 failed |
| Python Host／CI integrity | 39 files；167 passed、0 failed |
| PostgreSQL LLM control acceptance | 2 files；17 passed |
| LLM Management browser | 4 passed |
| Graph Explorer V6 browser | 1 passed |
| Ingest Inspector browser | 2 passed |
| Chat／Graph routing browser | 4 passed |
| Memory Explorer browser | 5 passed |
| TypeScript／production build | 通過；Vite 提示既有的大型 chunk warning |
| Migration checksum gate | PASS，歷史 migrations 未修改 |
| Host／Runtime task contract 一致性 | 通過 |
| Dependency audits | 未通過，詳見限制 |

Node 的 4 個 skips 是未設定正式 GCS／Vertex live-smoke 條件，沒有把未執行
的真實服務測試計為通過。計畫書要求的 PostgreSQL／SQLite 合成回歸已實際執行。
主要 logs：`work/v6-full-verified.log`、`work/v6-python-final.log`、
`work/v6-llm-control.log`、`work/v6-browser-control-final.log`、
`work/v6-browser-graph.log`、`work/v6-browser-inspector.log`、
`work/v6-browser-chat-routing-final.log`、`work/v6-build-verified.log`。

Memory Explorer 最終 log：`work/v6-browser-memory-done.log`，5 passed（29.1s）。
覆蓋 native publication／來源引用／撤銷、Wiki/Event focus、Evidence 分頁及 API 失敗隔離。
SVG 平行邊互動測試對指定 SVG group 發送 click，避免座標命中另一條重疊曲線；
驗證重點仍為選取、詳情及 Focus context 的實際 UI 行為。

額外回歸涵蓋 Message boundaries／quote normalization、Document、temporal filtering、
多跳 retrieval、Event embedding、canonical CAS races、lease loss、retry、release pins、
ACL/revoke、Dreaming merge/revoke、Explorer、Inspector、LLM prompt editor 與 playground。
測試用 legacy fixture adapter 只改寫測試輸入，沒有加入正式 legacy conversion path。

## 限制與部署前待辦

- 依賴安全審計未通過：npm 回報 8 critical、60 high、25 moderate、3 low；Python 回報
  `opentelemetry-api 1.45.1`（GHSA-mf5v-w3w3-f6cg）及 `pillow 13.0.0`
  （GHSA-rr9w-vmjp-9cg9）。本次沒有改動 dependency manifests／lockfiles；未繞過審計，
  也沒有擴大範圍自動升級整套依賴。完整 release acceptance 不能宣稱全綠。
- 真實模型輸出品質、正式資料容量／延遲、正式資料 migration 與部署尚未驗證。
- 非空 V5 Graph 或 incompatible unfinished Jobs 是明確部署 blocker；不能 reset、
  猜造 Evidence、取消工作後聲稱已自動 requeue，或使用不相容舊 binary 讀取 V6。
- Part 1 維持 per-turn delivery；Part 2 才改完整 Session Snapshot 與 admission/replacement。
  本次依要求停在 Part 1。
