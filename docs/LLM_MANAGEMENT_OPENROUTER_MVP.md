# LLM Management — OpenRouter Integration MVP

## 1. 專案目標

Repository：https://github.com/jiangweitaiwan/hermes_agui.git

Branch：`main`

擴充現有 LLM Management，新增 OpenRouter Provider，讓 deployment administrator 可以直接透過前端：

1. 設定及更新 OpenRouter API Key。
2. 為不同 LLM Task 選擇 OpenRouter Provider。
3. 手動輸入 OpenRouter Model Name。
4. 透過既有 Draft、Validate、Publish 流程啟用模型。
5. 無需重新部署，即可更新 API Key 或切換模型。

採用 MVP 原則，優先沿用現有架構、資料結構、Provider Adapter 與管理介面，避免過度設計。

---

## 2. 已確認的架構決策

| 項目 | 設計決策 |
|---|---|
| Provider ID | `openrouter` |
| Provider Driver | 沿用 `openai-compatible` |
| Base URL | 固定 `https://openrouter.ai/api/v1` |
| API Key 管理 | LLM Management → Providers |
| Credential Storage | GCP Secret Manager |
| Credential Scope | Deployment-level，全 Bot 共用 |
| Model Name | 使用者手動輸入 |
| Model Allowlist | 僅對 OpenRouter 放寬 |
| Model Configuration | 沿用既有 Registry |
| Release Management | 沿用 Draft / Validate / Publish |
| Release Pinning | 保留 |
| Credential Rotation | 獨立於 Release |
| Embedding | 維持既有設定 |
| Database Migration | 原則上不需要 |
| Cloud Run Service | 不新增 |
| LLM Proxy / Gateway | 不新增 |

## 3. 目標架構

```text
Frontend
  LLM Management
    ├── Providers
    │     └── OpenRouter API Key
    └── Tasks
          ├── Provider
          └── Model Name
                 │
                 ▼
Runtime LLM Control API
    │
    ├── PostgreSQL
    │     ├── Draft
    │     ├── Release
    │     └── Run Pin
    │
    └── GCP Secret Manager
          └── OpenRouter API Key

Execution
    │
    ├── Hermes Host
    │     └── Native Agent Client
    │
    ├── Runtime
    │     └── OpenAICompatibleClient
    │
    └── Worker
          └── OpenAICompatibleClient
                 │
                 ▼
         OpenRouter API
```

不改變目前 LLM execution 架構，只擴充 Provider 設定與 Credential Resolution。

---

## 4. Part 1 — Provider Registry 與 Model Validation

### 4.1 新增 OpenRouter Provider

主要檔案：

- `examples/copilotkit/server/llm/config.ts`
- `examples/copilotkit/server/llm/control-contract.ts`
- `hermes_agui/core/llm_registry.py`
- `hermes_agui/core/managed_llm.py`
- 既有 deployment registry configuration

使用現有 Provider Schema：

```json
{
  "id": "openrouter",
  "driver": "openai-compatible",
  "baseUrl": "https://openrouter.ai/api/v1",
  "keyEnv": "OPENROUTER_API_KEY",
  "capabilities": [
    "chat",
    "structured_output"
  ]
}
```

不新增 `openrouter` driver。

OpenRouter Provider 必須存在於 deployment-approved providers，且設定由部署端固定。

既有 Registry Schema 如已足夠，不修改其版本及資料結構。

### 4.2 放寬 OpenRouter Model Allowlist

目前 Model 必須存在於 deployment-approved models。

修改 TypeScript 與 Python 的驗證邏輯：

- Vertex AI：維持既有 Model Allowlist。
- 其他 Provider：維持既有 Model Allowlist。
- OpenRouter：允許管理員輸入未預先列入 Allowlist 的 Model ID。

OpenRouter 例外必須同時符合：

- Provider ID 為 `openrouter`。
- Driver 為 `openai-compatible`。
- Base URL 為固定的 OpenRouter 官方 API endpoint。
- Provider 本身已由 deployment policy 核准。
- Model ID 非空白，符合合理長度及識別字格式。
- Task 所需 capability 相符。
- 不屬於 `graph_embedding`。

不得透過此例外放寬其他 Provider 的驗證。

### 4.3 統一 Runtime 與 Host 驗證

同步修改：

```text
TypeScript
  control-contract.ts
    ├── candidate()
    └── verifySnapshot()

Python
  managed_llm.py
    └── validate_snapshot()
```

確保同一份 Release Snapshot 在 Runtime 與 Hermes Host 具有一致的核准結果。

保留既有：

- Release fingerprint。
- Snapshot integrity validation。
- Task contract validation。
- Embedding read-only protection。
- Provider endpoint validation。
- Fallback 限制。

### 4.4 Provider 初始化

OpenRouter Provider 應在部署設定中預先加入。

前端不需要具有新增任意 Provider 的功能。

若既有 Active Release 未包含 OpenRouter Provider，應讓 Draft 可以從 approved providers 引入該固定設定，再透過正常 Publish 流程啟用。

不可要求重建資料庫或清除既有 Release。

---

## 5. Part 2 — OpenRouter Credential Management

### 5.1 Credential Storage

沿用 GCP Secret Manager。

優先確認既有 `openrouter` Secret 是否可以安全沿用。

若既有 Secret 被其他不相關功能共用，則建立一個專用 Secret，例如：

```text
hermes-llm-openrouter-api-key
```

Secret ID 由 deployment configuration 固定，不允許前端指定。

API Key 不得寫入：

- PostgreSQL。
- Model Registry。
- Draft。
- Release Snapshot。
- Release fingerprint。
- Audit Log。
- Runtime log。
- Frontend localStorage。

### 5.2 API Key 更新流程

```text
Administrator
    │
    ▼
PUT Credential API
    │
    ▼
Validate API Key
    │
    ▼
Secret Manager
    └── Add Secret Version
            │
            ▼
      Return Configured
```

更新前先透過 OpenRouter 官方 API 驗證 Key，避免無效 Key 直接覆蓋目前可用的 credential。

驗證成功後才新增 Secret Version。

若驗證或 Secret Manager 寫入失敗，原本有效的 Key 不受影響。

API Key 更新獨立於 Draft / Release，不需要 Publish。

### 5.3 TypeScript Credential Resolver

建議新增：

```text
examples/copilotkit/server/llm/credentials.ts
```

提供最小化 Credential Resolution 功能。

概念介面：

```typescript
interface CredentialResolver {
  resolve(provider: ProviderConfig): Promise<string>;
}
```

行為：

```text
vertex
    → Existing ADC authentication

openrouter + managed mode
    → Secret Manager latest version

Other openai-compatible providers
    → Existing keyEnv authentication
```

不建立通用 Credential Plugin Framework。

MVP 不新增 credential cache，優先確保所有 instance 可以取得更新後的 API Key。

Secret Manager 存取失敗時應回傳安全、明確的 credential error，不得默默切換到其他 API Key。

### 5.4 OpenAICompatibleClient 整合

主要檔案：

```text
server/llm/providers/openai-compatible.ts
server/llm/client.ts
server/llm/control-api.ts
server/llm/playground.ts
```

目前 `OpenAICompatibleClient` 從 `process.env[provider.keyEnv]` 取得 API Key。

修改為支援外部注入 credential 或 Credential Resolver。

保留原本的環境變數機制，以維持 static mode 及其他 Provider 的相容性。

盤點並接通所有 Managed LLM 呼叫端：

- Runtime Graph Memory。
- Worker Graph Memory。
- Synthetic probe。
- Playground。
- 既有 Prompt Regression 呼叫（若有實際 LLM execution）。
- 其他使用 Managed Registry 的 execution path。

所有 OpenRouter 呼叫共用相同的 credential resolution 邏輯。

### 5.5 Python Credential Resolver

建議新增：

```text
hermes_agui/core/llm_credentials.py
```

在 Hermes Host 的 Managed Agent execution 中，從同一個 Secret Manager Secret 取得 API Key。

沿用：

```python
native_settings(
    raw,
    role="agent_primary",
    credentials=None
)
```

不修改 Hermes Native Client 的核心呼叫架構。

使用既有 native settings：

```python
options.update(
    provider="custom",
    api_key=key,
    base_url=provider.baseUrl
)
```

必須檢查 Agent instance、Native Client 的重用及快取機制。

如果 API Key 更新，但 Release ID、Model Name 沒有改變，新的 Agent Run 仍應使用更新後的 Key。

不得因既有 client cache 而永久使用舊 Key。

MVP 允許已開始的 Agent Run 使用原 Key 完成，新 Run 使用最新 Key。

### 5.6 Credential 與 Release 語意

Release pinning 固定：

- Provider。
- Model Name。
- Prompt。
- Task Contract。
- LLM execution parameters。

不固定 API Key 版本。

Rollback 舊 Release 時，仍使用目前有效的 OpenRouter API Key。

---

## 6. Part 3 — LLM Management API

沿用現有 `/api/admin/llm/` API。

### 6.1 API 清單

| Method | Endpoint | 變更 |
|---|---|---|
| GET | `providers` | 擴充 |
| PUT | `providers/openrouter/credential` | 新增 |
| POST | `providers/test` | 擴充 |
| PATCH | `draft` | 擴充既有驗證 |
| POST | `validate` | 擴充 |
| POST | `releases` | 沿用 |
| POST | `rollback` | 沿用 |

### 6.2 更新 Credential

```http
PUT /api/admin/llm/providers/openrouter/credential
```

Request：

```json
{
  "apiKey": "<OPENROUTER_API_KEY>"
}
```

Response：

```json
{
  "providerId": "openrouter",
  "configured": true
}
```

要求：

- 僅 deployment administrator 可操作。
- 沿用現有 authentication、authorization、same-origin 及 rate-limit 機制。
- 限制輸入大小。
- 不回傳完整或部分 API Key。
- API response 使用 `Cache-Control: no-store`。
- 錯誤處理不得包含 credential 或未清理的 upstream response。
- Audit Log 僅記錄操作類型、操作者、Provider、時間及結果。

### 6.3 Provider Metadata

擴充既有 `GET providers` response。

OpenRouter：

```json
{
  "id": "openrouter",
  "driver": "openai-compatible",
  "credentialAvailable": true,
  "modelInputMode": "manual",
  "supportedRoles": [
    "agent_primary",
    "graph_parser",
    "graph_matcher",
    "graph_relations",
    "graph_query",
    "graph_story"
  ]
}
```

Vertex AI：

```json
{
  "id": "vertex",
  "driver": "vertex",
  "modelInputMode": "select"
}
```

保留既有 response 欄位，避免影響其他管理功能。

前端不得再以 `modelsByRole[role].length` 作為判斷 OpenRouter 是否可以被選擇的唯一條件。

### 6.4 Model Validation

沿用現有 Draft validation。

本次增加：

- OpenRouter Credential Availability。
- Model ID 格式驗證。
- Model API 可用性驗證。
- Task 所需 capability 的基本驗證。

對候選 Release 中新增或變更的 OpenRouter Model 執行 bounded synthetic probe。

相同 Model 與 capability 可以共用測試結果，避免每個 Task 重複呼叫。

Publish 時必須確認驗證結果對應目前 Draft，且不存在已失效的 credential validation。

保留既有 Draft revision、candidate hash 及 generation 機制。

不額外建立 Validation Workflow 或 Job Service。

---

## 7. Part 4 — Execution Integration

### 7.1 Hermes Agent

支援 Task：

```text
agent_primary
```

使用現有 Hermes Native Client 呼叫 OpenRouter。

保留：

- Streaming。
- Tool Calling。
- System Prompt。
- Session Management。
- AG-UI Event。
- Bot / Thread Binding。
- Managed Release Pinning。

不修改 Hermes Agent 的工具架構。

透過基本測試確認所選模型可以完成 Streaming 及 Tool Calling。

不得將一般 Chat Completion 成功直接視為 Tool Calling 相容。

### 7.2 Graph Memory

支援 Task：

```text
graph_parser
graph_matcher
graph_relations
graph_query
graph_story
```

沿用現有 `OpenAICompatibleClient.generate()`。

保留既有 JSON output 設定：

```typescript
response_format: {
  type: "json_object"
}
```

對 OpenRouter structured output request 增加：

```typescript
provider: {
  require_parameters: true
}
```

此參數僅適用於 OpenRouter。

保留現有：

- Prompt Registry。
- Parser Schema。
- Matcher Schema。
- Abstractor Schema。
- Query Schema。
- Storyteller Schema。
- Validation Pipeline。
- Retry / Fallback。
- Usage Tracking。

如果 OpenRouter Model 不支援必要的 JSON output，應回傳明確錯誤，不得靜默取消格式要求。

### 7.3 Graph Embedding

本次不開放 OpenRouter Embedding。

`graph_embedding` 維持既有 Provider、Model、Dimension、Version。

不重新計算既有 Embedding。

不修改 Vector Index。

不觸發 Embedding Migration。

---

## 8. Part 5 — Frontend

主要檔案：

```text
examples/copilotkit/frontend/LLMManagement.tsx
```

沿用既有 LLM Management layout，不新增獨立管理頁面。

### 8.1 Providers 分頁

新增 OpenRouter Provider Card。

```text
OpenRouter

Driver: openai-compatible

Base URL:
https://openrouter.ai/api/v1
(Read only)

Credential Status:
Configured / Not Configured

API Key:
[ _________________________ ]

[Save API Key] [Test Connection]
```

功能：

- Password 類型輸入欄位。
- 儲存或更新 API Key。
- 顯示 credential 是否已設定。
- 顯示操作成功或失敗。
- 成功後清除輸入欄位。
- 不讀回已儲存 API Key。
- 不允許修改 Base URL。
- 不允許修改 Secret ID。

更新失敗時，不顯示虛假的成功狀態。

### 8.2 Tasks 分頁

Vertex AI：

```text
Provider: [Vertex AI ▼]
Model:    [Approved Model ▼]
```

OpenRouter：

```text
Provider: [OpenRouter ▼]
Model:    [__________________]
```

使用者可以輸入完整 OpenRouter Model ID。

例如：

```text
anthropic/claude-sonnet-4.5
deepseek/deepseek-v3.2
openai/gpt-5
```

以上僅為 Model ID 格式示例，不建立硬編碼模型清單，實際可用性由 API 驗證。

切換 Provider 時：

- Vertex AI：依既有清單選擇合法模型。
- OpenRouter：顯示文字輸入欄位。
- 清除已失效的 Draft validation。
- 不自動 Publish。
- OpenRouter Key 尚未設定時顯示提示。

保留既有 Timeout、Retries、Max Tokens、Fallback 欄位。

### 8.3 使用者操作流程

```text
Providers
    → Save OpenRouter API Key

Tasks
    → Select Provider
    → Input Model Name
    → Save Draft
    → Validate
    → Publish
```

新工作使用新 Release。

已經 pin 至舊 Release 的工作維持原本模型設定。

---

## 9. Part 6 — GCP Deployment

### 9.1 Secret Manager

部署時預先準備 OpenRouter Credential Secret。

允許 Secret 尚未包含有效 Key，避免未設定 OpenRouter 時影響既有 Vertex AI 系統啟動。

OpenRouter Credential 透過前端設定。

未使用 OpenRouter 的 LLM Task 不應依賴 OpenRouter Secret。

### 9.2 IAM

| Service | Secret 權限 |
|---|---|
| hermes-runtime | Read / Add Version |
| hermes-host | Read |
| hermes-worker | Read |
| 其他執行 LLM 的 Job | 按實際需要授權 |

使用既有 Service Account 架構。

所需權限：

```text
roles/secretmanager.secretAccessor
roles/secretmanager.secretVersionAdder
```

權限限定於指定 Secret。

若目前 Cloud Run Services 共用 Service Account，記錄其權限共用的限制，本次不進行大型身分架構重構。

### 9.3 Deployment Configuration

同步更新 Runtime 與 Host 的 approved provider configuration。

新增必要的 Secret Manager 設定及依賴套件。

注意：

- Runtime 與 Host 必須同時支援新的 OpenRouter Model Allowlist 規則。
- 不得在 Host 尚未支援新規則時發布新的 OpenRouter Release。
- 保留既有 Active Release。
- 不執行 Clean Bootstrap。
- 不重置資料庫。
- 不重建既有 GCP 基礎設施。

### 9.4 部署文件

更新既有 `CODEX_DEPLOYMENT.md`；若該文件尚未建立，則更新目前實際使用的部署文件。

記錄：

- OpenRouter Secret 設定。
- IAM grants。
- Runtime / Host / Worker 部署步驟。
- Managed mode 要求。
- 更新後的基本功能測試。

不新增 CI/CD Workflow、IAM Preflight Framework 或 Recovery Mechanism。

---

## 10. 最小測試範圍

沿用現有測試架構，不建立新的大型 acceptance pipeline。

### 10.1 Credential Tests

- 管理員可以更新 API Key。
- 非管理員無法更新 API Key。
- 無效 Key 不會覆蓋現有 Key。
- API response 不包含 Key。
- Registry、Release、Audit Log 不包含 Key。
- 未設定 OpenRouter Key 不影響 Vertex AI。
- 更新 Key 後，新工作無需重新部署即可使用。

### 10.2 Registry Tests

- 固定 OpenRouter Provider 可以被選擇。
- OpenRouter 接受未列入 approved models 的合法 Model ID。
- 不合法 Provider endpoint 被拒絕。
- Vertex AI Allowlist 維持原本行為。
- TypeScript 與 Python 驗證結果一致。
- Graph Embedding 不允許切換至 OpenRouter。
- 既有 Release Snapshot 仍可正常解析。

### 10.3 Execution Tests

使用 Mock API 完成主要自動化測試。

另外使用一組有效 OpenRouter API Key 完成最小實際測試：

1. Hermes Agent 完成 Streaming Chat。
2. Hermes Agent 完成一次簡單 Tool Calling。
3. Graph Memory Parser 完成 JSON extraction。
4. Runtime 與 Worker 正常取得 Credential。
5. 更新 API Key 後，新 Agent Run 使用更新後的 Key。
6. Vertex AI 與 OpenRouter 可以混合使用。
7. Release Publish / Rollback 正常運作。

真實 API 測試不使用正式 Session、Document 或私人 Graph Memory 資料。

如實作環境沒有有效 API Key，完成 Mock 測試並清楚標記尚未執行的真實 API 測試。

不得將未執行的測試標記為 PASS。

### 10.4 Frontend Tests

- Providers 顯示 OpenRouter。
- API Key 儲存後清除輸入欄位。
- OpenRouter 使用 Model Name 文字輸入框。
- Vertex AI 維持下拉選單。
- Draft / Validate / Publish 流程正常。
- Embedding Management 不受影響。

---

## 11. 預計修改檔案

以下為主要實作範圍，Codex 應依實際 repo 確認相關呼叫端，不需要拘泥於建議檔名。

```text
examples/copilotkit/
├── frontend/
│   └── LLMManagement.tsx
│
├── server/llm/
│   ├── config.ts
│   ├── credentials.ts              # New
│   ├── control-contract.ts
│   ├── control-api.ts
│   ├── control-store.ts            # If necessary
│   ├── client.ts
│   ├── playground.ts
│   └── providers/
│       └── openai-compatible.ts
│
└── tests/
    └── Existing LLM tests

hermes_agui/core/
├── llm_registry.py
├── managed_llm.py
└── llm_credentials.py              # New

deploy/gcp/
└── Existing deployment configuration

docs/
├── LLM_MANAGEMENT_OPENROUTER_MVP.md
└── Existing deployment documentation
```

同步檢查 Native Agent construction、execution cache、managed transport、bootstrap、registry schema，以及 Node.js / Python dependencies。

原則上不增加 SQL Migration；如現有 Audit Log 或設定結構存在不可避免的相容性限制，優先採取最小修改並在實作報告說明。

---

## 12. 實作順序

### Phase 1：Registry

- 新增固定 OpenRouter Provider。
- 放寬 OpenRouter Model Allowlist。
- 同步 TypeScript / Python validation。
- 保持既有 Release 相容性。

### Phase 2：Credential

- Secret Manager Credential Resolver。
- API Key Management API。
- Credential validation。
- 安全錯誤處理與 Audit Log。

### Phase 3：Execution

- OpenAICompatibleClient 整合。
- Hermes Host Native Client 整合。
- Runtime / Worker 整合。
- Playground / Synthetic probe 整合。
- API Key rotation。

### Phase 4：Frontend

- Providers Credential Form。
- Tasks Manual Model Input。
- Validation 與狀態顯示。
- 沿用既有 Publish 操作。

### Phase 5：Tests & Documentation

- 執行既有相關測試。
- 補充必要 Regression Tests。
- 更新部署文件。
- 產出實作報告。

所有 Phase 為同一次 MVP 功能改版，不需要拆成多套獨立系統。

---

## 13. Non-goals

本次明確不實作：

- OpenRouter Model Catalog 同步。
- Model Discovery / Search。
- 自動模型推薦。
- Per-Bot Credential。
- 多組 OpenRouter API Key。
- API Key Pool。
- 費用管理 Dashboard。
- 自動價格比較。
- Provider Routing 管理介面。
- 自訂 Provider Endpoint。
- 通用 Credential Plugin Framework。
- Credential Cache Framework。
- LLM Gateway / Proxy。
- OpenRouter Embedding。
- Graph Memory Prompt / Schema 重構。
- Database Reset。
- 新的 Cloud Run Service。
- CI/CD 重構。

不得為尚未提出的未來需求增加抽象層。

---

## 14. Definition of Done

本次 MVP 完成的標準：

1. 管理員可以在 LLM Management 設定 OpenRouter API Key。
2. API Key 安全儲存於 GCP Secret Manager。
3. 使用者可以為六個非 Embedding Task 指定 OpenRouter Model Name。
4. 不需要修改 deployment-approved models 即可使用新的 OpenRouter Model。
5. Hermes Host、Runtime、Worker 正常使用 OpenRouter。
6. Vertex AI 原本功能不受影響。
7. API Key 更新及 Model 切換不需要重新部署。
8. Draft、Validate、Publish、Rollback、Release Pinning 正常運作。
9. 既有 Graph Memory、Embedding 資料不受影響。
10. 不新增不必要的資料表、服務或管理框架。

---

## 15. Codex 交付要求

完成後建立：

```text
docs/LLM_MANAGEMENT_OPENROUTER_MVP_REPORT.md
```

報告包含：

- 實際修改檔案。
- 最終架構及 Credential Resolution 流程。
- TypeScript / Python 驗證調整。
- Runtime、Host、Worker 整合結果。
- API 變更。
- 前端變更。
- 測試指令及結果。
- 尚未驗證的項目。
- GCP Secret / IAM 設定需求。
- 部署步驟。
- 與原計畫不同的實作決策。

完成實作及測試即可，不自行執行正式環境部署，除非另有明確指示。

**實作總原則：Reuse existing infrastructure. Minimal changes. No overengineering.**