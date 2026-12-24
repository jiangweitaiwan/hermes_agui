# Graph Memory V6 Part 2 實作報告

## 範圍

**Part 2 功能實作與隔離驗證完成；完整 release acceptance 仍受既有依賴審計阻擋。**

延續使用者指定的 `codex/graph-memory-v6-part1`，基底
`5e505d31c39b6ce9fd65a200d9df3a3599f3813a`，依計畫書 §4 實作完整 Session Snapshot。
Part 1 的單一 V6 Parser／Assembler／Renderer／atomic publication 保留；沒有新增語意
LLM、全域 Matcher 或 process-local idle timer。本次不執行 GCP 部署或正式資料遷移、不讀寫正式資料、不呼叫
真實 provider，也不發布或改寫 LLM Release。

## 交付內容

- Host 在原有 profile/run fence 成功後，從自己產生的完整可見事件記錄提交 transcript，
  保留 user/assistant 的原始 Message ID／順序。所有完成的可見 assistant 訊息都保存，
  不僅 `final_response`；tool call/result、reasoning、failed/interrupted Run 不納入。
  未知原始時間保持 absent，snapshot capture time 不作為 Event 時間。
- Transcript 獨立於 20-Run replay 查詢與 30 天事件保留期。以 scope + thread 作 logical
  session identity，native tip 可隨 resume/compression 改變。延遲 terminal 仍綁定原 Run
  的 committed profile revision；輸出按 native fence 排序，不按 HTTP flush 完成先後。
- Run 完成不建立 Graph Job。現有 durable reconcile／completion drain 評估 idle admission，
  使用 DB clock 與 bot lock、activity sequence／immutable outbox，restart 不會遺失工作。
  預設閒置 1800 秒、至少 1 completed turn／1 byte；可用 `AGUI_SESSION_IDLE_SECONDS`、
  `AGUI_SESSION_MIN_TURNS`、`AGUI_SESSION_MIN_BYTES` 調整。
- 最小管理接口 `POST /bots/{bot_id}/sessions/{thread_id}/finalize` 使用現有 Bot 認證／thread
  授權。Finalize 忽略 idle／threshold，短 Session 也可 flush；Run 進行中則不 capture。
  未變更不發新版本；並行 finalize 只建一筆 outbox。敏感／過大／缺少歷史均保留 sanitized
  diagnostic，排程不會因最舊的 quarantined／below-threshold session 而餓死其他工作。
- `/internal/graph/completions` 只接受 contractVersion 2，保留 bearer／deployment epoch fence、
  at-least-once delivery 和原有 Tasks。驗證完整 ordered messages、scope、role、唯一 ID、
  canonical content hash、數量與 bytes。Runtime 持久化 Source／Job 後才 ACK。
  `capturedAt` 不參與 hash／dedup；同 snapshot 重送回同 Job。
- 移除 Host per-turn evidence writer 與 Runtime／delegation 的 `RunCompletionObserver`。
  舊 one-turn 測試透過 **tests-only** adapter 建立明確 finalize 的 synthetic snapshots；
  正式程式沒有 per-turn adapter 或 frontend-history writer。
- Snapshot candidate 使用獨立 immutable Source ID；logical snapshot version 與 Source version
  分開。新版 pending／failure 時舊版仍可檢索。Publication 同交易檢查 lease／CAS／版本／
  revoke fence、寫 Graph／Wiki、推進 active head、停用舊 Source 及分享副本、完成 Job 與
  accepted artifact。失敗整筆回滾，舊版繼續有效。
- Source liveness tombstone 與 active pointer 原子同步，所有既有 Graph liveness joins 因此
  排除 superseded 記憶；Wiki source validation／retrieval cache 額外確認 active snapshot。
  Pending source 只供 Compiler／管理檢閱，不能作為有效記憶或分享。Revoke 涵蓋整個 logical
  session 的 active／pending candidates 和副本，後續投遞不能 resurrection。
- Supersede 先 invalidate 舊來源支持的 canonical projections／redirects／vectors，再保留
  其他來源仍有效的 claims 並確定性重建。Repair outbox 與 invalidation 同交易，既有 Graph
  reconcile 重試；generation fence 防止清掉另一個並行 invalidation。修復前 Reader fail closed。
- 既有 Inspector 的 source-admission stage 提供 snapshot version／message count／reason／
  profile revision；既有 Job／Publication／Embedding artifacts 提供後續狀態。Host activity
  ledger 保存 admission 診斷，沒有新增獨立管理系統。

## Schema 與切換

| 新增項目 | 用途 |
| --- | --- |
| Host `010_session_snapshots.sql` | native tip／committed revision、session transcript／activity、immutable outbox snapshot |
| Runtime `028_session_snapshots.sql` | snapshot candidate／active／superseded／revoked、logical heads、fenced repair outbox |
| `session-snapshot-grants.sql` | 新增 Host／Runtime 角色權限；Host image／grant command 同步包入；原 grant files／歷史 migrations 不變 |
| checkpoint `v6-session-snapshot-2` | 舊 checkpoint 不會跨新 admission contract 重用 |

Host 010 會阻擋未排空的 legacy outbox；舊 Job／Release pin 仍須用原本相容 consumer
排空。Part 1 的非空 V5 Graph migration blocker 仍有效，沒有隱含 reset 或猜造歷史。
部署 manifest 指向獨立 Part 2 release note，索引
[Session cutover runbook](deployment/operations/session-snapshot-cutover.md)，包含 Part 1
尚未部署的差異、grant／schema／consumer／scheduler readiness、維護與回滾條件。
通用 `CODEX_DEPLOYMENT.md` 未修改；既有 encoder、provider、secret references 與 schedules 保留。

## 已知邊界

- 舊 thread 若有 completed Run 不在新 transcript ledger 中，會明確 `history_unavailable`，
  既有 Graph 記憶保留。不得把新 suffix 冒充完整 history；需另行驗證完整 native export／
  backfill，不能復原則保留 blocker，使用新的 logical conversation。本次不宣稱舊歷史已回填。
- Canonical ordered messages 上限 256 KiB／4096 messages；原始 Message ID 沿用 V6 的 200
  字元 cap，超限在 Host 診斷。沒有隱式 truncation／分段／紅線刪除。選定真實模型的 context、
  output budget、品質及正式資料容量／延遲仍須在 promotion 前以授權 fixtures 驗證。
- 依賴審計未通過：npm 8 critical／60 high／25 moderate／3 low；Python 的既有
  `opentelemetry-api`／`pillow` advisories 仍存在。未修改 lockfiles 或繞過審計，因此不能宣稱
  完整 release acceptance 全綠。功能驗證與正式部署／依賴發布 gate 分開記錄。

## 實測驗證

測試使用 PM 建立的隔離 `agui-cloud` Python environment、隔離 PostgreSQL 17／pgvector、
SQLite、mock provider 與系統 Chromium。Logs 位於 ignored `work/part2-*`；無正式憑證。

| 驗證 | 實際結果 |
| --- | --- |
| 標準 `scripts/test.sh` 的 Python Host／CI integrity 階段 | 40 files；175 passed，0 failed |
| 相同 Node runner 全套，修復 migration test teardown 後重跑 | 59 files passed；349 passed，9 skipped，0 failed；exit 0 |
| PostgreSQL legacy-prefix migration／replay／dimension | 2 files；5 passed |
| PostgreSQL LLM control acceptance | 2 files；17 passed |
| 最新 Run fence／Snapshot／outbox 針對性回歸 | 3 files；15 passed |
| Snapshot 全套（SQLite + PG，含 chronology／replacement／分享／lease／revoke） | 13 passed |
| TypeScript／production build | 通過；Vite 保留既有大型 chunk warning |
| Host image build-input／CI contract | 8 passed；Host Dockerfile 包入新增 grants |
| Explorer V6 browser | 1 passed |
| Inspector browser | 2 passed |
| LLM Management browser | 4 passed |
| Chat／routing browser | 4 passed |
| Memory Explorer browser | 5 passed |
| Migration checksum gate／manifest references／`git diff --check` | 通過；歷史 migrations／grants 未修改 |
| npm／Python dependency audits | 失敗，見上方限制；未繞過 |

Node 預設全套的 9 skips 中，5 項需獨立 `AGUI_MIGRATION_TEST_DATABASE_URL` 的 PG 測試已另行
實跑通過；剩餘 4 項需要正式 GCS／Vertex live 條件，沒有把未執行的測試算成成功。
最初標準 script 在測試 teardown 的未處理 PostgreSQL FATAL 處停止；沒有把該次 exit 1
算成通過。修正為等待 server-side 連線清空、正常 DROP **隔離測試 DB** 後，完整 Node
及後續 PG acceptance 均重跑 exit 0；Python／build 已由原標準 script 實際通過。
Memory Explorer 的 SVG fixture 以指定 SVG group 的事件驗證選取，避免座標點到遮擋的 toast；
選取、Wiki／Event／Fact Detail、取資料次數與 Focus context 等原有斷言仍保留。

主要命令（變數僅指向隔離環境／local disposable DB）：

```bash
HERMES_PYTHON=... AGUI_LLM_TEST_ADMIN_URL=... HERMES_AGUI_TEST_DB_SOCKET=... scripts/test.sh
# 在 examples/copilotkit，配置 HERMES_PYTHON / AGUI_LLM_TEST_HOST_PYTHON / PG URLs：
npm test -- --maxWorkers=1 --testTimeout=15000
AGUI_MIGRATION_TEST_DATABASE_URL=... npm test -- --maxWorkers=1 tests/migrations.test.ts tests/timeout-dimension.pg.test.ts
npm test -- --config vitest.llm-control.config.ts --reporter=dot
# 各 Playwright 模式獨立啟動，Chromium 路徑明確指定，output 各自隔離：
playwright test --config playwright.graph-v2.config.ts
playwright test --config playwright.ingest-inspector.config.ts
playwright test --config playwright.llm-control.config.ts
MULTI_BOT_TEST=1 playwright test tests/browser/chat.spec.ts tests/browser/graph-routing.spec.ts
GRAPH_MEMORY_TEST=1 playwright test tests/browser/memory-explorer.spec.ts
```

Logs：`work/part2-basic-ci.log`、`work/part2-node-verified.log`、
`work/part2-migration-replay.log`、`work/part2-llm-control-verified.log`、
`work/part2-fence-verified.log`、`work/part2-chronology.log`、
`work/part2-browser-*-final.log`、`work/part2-image-contract.log`、
`work/part2-migration-gate.json`、`work/part2-npm-audit.json`、`work/part2-python-audit.log`。

## 模擬 trace

三個 completed turns、六則原始可見 Messages：production v2.0 的觀察、助理升級建議、
使用者要求 staging 測試、助理整理步驟、使用者明確記錄 2026-12-22 Alice 部署 production
v2.1、助理回覆。Run 完成時 outbox／Graph 不新增，finalize 後一次完整 Snapshot。
Mock Parser 只呼叫一次，實際持久化斷言：

| 記錄 | 數量 |
| --- | ---: |
| Subjects／Wikis | 2／2 |
| Events（舊觀察、staging 討論、部署） | 3 |
| directed Fact／Edge | 1／1 |
| production State（v2.0 與 v2.1） | 2 |
| Event–Subject memberships | 4 |
| 去重 Evidence records | 4 |
| 語意 LLM calls | 1 |

舊 v2.0 時間保持 unknown；部署時間為原文日期的 `2026-12-22T00:00:00.000Z`，
不使用 capture instant。助理建議 evidence attribution 為 `assistant_unverified`，
不生成 staging 已執行 State。重送回同 Job；V2 parser failure 保留 V1，重試成功後
V1 的 Event、Source cache、分享副本均失效。Lease 遺失驗證 head／tombstone／Graph／
accepted artifact 同交易回滾；跨來源 Dreaming merge 後 supersede 仍保留其他來源的 claims。
