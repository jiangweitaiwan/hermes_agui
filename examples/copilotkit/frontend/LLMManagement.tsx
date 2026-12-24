import { MAX_MODEL_TIMEOUT_MS, MAX_OUTPUT_TOKENS } from "../server/llm/generation-limits";
import { PipelineBudgets } from "./PipelineBudgets";
import { LLMPrompts } from "./LLMPrompts";
import { LLMEmbedding } from "./LLMEmbedding";
import { formatTimestamp } from "./memory/ingest-format";
import { useCallback, useEffect, useState } from "react";

type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";
const OPENROUTER_REASONING_EFFORTS: ReasoningEffort[] = ["none", "minimal", "low", "medium", "high"];

interface Model {
  alias: string;
  provider: string;
  model: string;
  timeoutMs: number;
  retries: number;
  maxTokens: number;
  reasoning?: { effort?: ReasoningEffort; maxTokens?: number };
  fallback: string[];
  dimension?: number;
  version?: string;
}
interface ReleaseModel {
  alias: string;
  provider: string;
  model: string;
  timeoutMs?: number;
  maxTokens?: number;
  fallback?: string[];
}
interface Registry {
  version: number;
  providers: unknown[];
  models: Model[];
}
interface Draft {
  config: Registry;
  revision: number;
  generation: number;
  release_id: string;
}
interface Provider {
  audience?: string;
  modelRevision?: string;
  inferenceRevision?: string;
  baseUrl?: string;
  modelInputMode?: "manual" | "select";
  supportedRoles?: string[];
  id: string;
  driver: string;
  models: string[];
  modelsByRole: Record<string, string[]>;
  credentialAvailable: boolean | null;
}
interface Release {
  release_id: string;
  release_fingerprint: string;
  created_by: string;
  created_at: string;
  reason: string;
  models?: ReleaseModel[];
}
interface Validation {
  promptDiff?: unknown;
  regression?: unknown;
  candidateHash: string;
  revision: number;
  generation: number;
  diff: Model[];
  issues: string[];
}
interface Audit {
  request_id: string;
  action: string;
  actor: string;
  created_at: string;
  old_release: string | null;
  new_release: string | null;
}

export async function llmApi(path: string, method = "GET", body?: unknown, signal?: AbortSignal) {
  const response = await fetch(`/api/admin/llm/${path}`, {
    method,
    signal,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    if (response.status === 409) throw new Error("設定已由其他管理員更新，請重新載入草稿。");
    if (response.status === 401 || response.status === 403) throw new Error("需要 deployment administrator 權限。");
    if (response.status === 422) {
      const data = await response.json();
      throw new Error(data.error ?? "草稿驗證失敗。");
    }
    throw new Error(`操作未完成 (${response.status})`);
  }
  return response.json();
}
const api = llmApi;
const group = (role: string) =>
  role === "agent_primary"
    ? "Agent"
    : role === "graph_embedding"
      ? "Embedding"
      : ["graph_query", "graph_story"].includes(role)
        ? "Retrieval"
        : "Ingest";

function EmptyDraft({ busy, hasDraft, error }: { busy: boolean; hasDraft: boolean; error: string }) {
  return !busy && !hasDraft && !error ? (
    <p className="panel">Managed active release 尚未就緒；請檢查 Runtime 初始化、schema/grants 與部署順序。</p>
  ) : null;
}

const activationText = (mode?: string) =>
  mode === "managed"
    ? "新工作將使用此版本；既有工作保持原 pin。"
    : "目前為 static；發布僅更新控制面，工作仍使用啟動設定，需啟用 managed 才生效。";

function ModelSummaryGrid({ models }: { models?: ReleaseModel[] }) {
  if (!models?.length) return null;
  return (
    <div className="release-models">
      {models.map(m => (
        <div key={m.alias} className="release-model-item">
          <span className="release-model-alias">{m.alias}</span>
          <span className="release-model-value">
            {m.provider} / {m.model}
          </span>
        </div>
      ))}
    </div>
  );
}

export function LLMManagement() {
  const [tab, setTab] = useState("Tasks");
  const [draft, setDraft] = useState<Draft>();
  const [providers, setProviders] = useState<Provider[]>([]);
  const [releases, setReleases] = useState<Release[]>([]);
  const [active, setActive] = useState<{
    mode: string;
    roles: string[];
    pipelineBudgets?: { compilerTimeoutMs: number; ingestEmbeddingDeadlineMs: number; retrieveEmbeddingDeadlineMs: number };
    embedding?: { editable: boolean; reason: string | null };
    active: { release_id: string; release_fingerprint: string; snapshot: { tasks: unknown; llm?: { models?: Model[] } } };
  }>();
  const [validation, setValidation] = useState<Validation>();
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmation, setConfirmation] = useState<{ action: "publish" | "rollback"; target?: string }>();
  const [apiKey, setApiKey] = useState("");
  const [next, setNext] = useState<string | null>(null);
  const [events, setEvents] = useState<Audit[]>([]);

  const load = useCallback(async () => {
    setBusy(true);
    setError("");
    setValidation(undefined);
    try {
      const [d, p, h, a] = await Promise.all([api("draft"), api("providers"), api("releases"), api("tasks")]);
      setDraft(d);
      setProviders(p);
      setReleases(h.releases);
      setNext(h.next);
      setEvents(h.events);
      setActive(a);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function perform(run: () => Promise<void>) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await run();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function change(alias: string, patch: Partial<Model>) {
    if (!draft) return;
    setValidation(undefined);
    setDraft({
      ...draft,
      config: {
        ...draft.config,
        models: draft.config.models.map(model => (model.alias === alias ? { ...model, ...patch } : model)),
      },
    });
  }

  const activeModels = active?.active.snapshot.llm?.models?.filter(m => !active.roles.length || active.roles.includes(m.alias));

  return (
    <section aria-label="LLM Management" className="llm-page">
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>LLM Management</h2>
            <div className="meta-row">
              <span className={`badge badge-${active?.mode === "managed" ? "ok" : "neutral"}`}>
                {active?.mode ?? "loading"}
              </span>
              <span>
                Active：<strong>{active?.active.release_id ?? "—"}</strong>
              </span>
              {active?.active.release_fingerprint && (
                <code className="mono-truncate" title={active.active.release_fingerprint}>
                  {active.active.release_fingerprint}
                </code>
              )}
            </div>
          </div>
          <button className="btn-subtle" disabled={busy} onClick={() => void load()}>
            重新載入
          </button>
        </div>
        <ModelSummaryGrid models={activeModels} />
      </div>

      <nav aria-label="LLM tabs" className="tab-bar">
        {["Tasks", "Providers", "Prompts", "Schemas", "Playground", "Embedding Migration", "Releases"].map(name => (
          <button key={name} onClick={() => setTab(name)} aria-current={tab === name ? "page" : undefined}>
            {name}
          </button>
        ))}
      </nav>

      {busy && <p role="status" className="status-banner">處理中…</p>}
      {error && <p role="alert">{error}</p>}
      {status && <p role="status" className="status-banner">{status}</p>}

      <EmptyDraft busy={busy} hasDraft={!!draft} error={error} />
      <PipelineBudgets visible={tab === "Tasks"} budgets={active?.pipelineBudgets} />

      {tab === "Tasks" && draft && (
        <>
          <div className="meta-row" style={{ marginBottom: 14 }}>
            <span>草稿 revision {draft.revision}</span>
            <span>·</span>
            <span>Active generation {draft.generation}</span>
          </div>

          {["Agent", "Ingest", "Retrieval", "Embedding"].map(name => (
            <fieldset key={name} disabled={busy}>
              <legend>{name}</legend>
              <div className="llm-model-grid">
                {draft.config.models
                  .filter(model => active?.roles.includes(model.alias) && group(model.alias) === name)
                  .map(model => {
                    const currentProvider = providers.find(p => p.id === model.provider);
                    const effortOptions: ReasoningEffort[] =
                      model.alias === "agent_primary" || model.alias === "graph_embedding"
                        ? []
                        : model.provider === "openrouter"
                          ? OPENROUTER_REASONING_EFFORTS
                          : currentProvider?.driver === "vertex" && /gemini-2\.5-flash/.test(model.model)
                            ? ["none"]
                            : [];
                    return (
                    <fieldset key={model.alias} className="llm-model-card">
                      <legend>
                        {model.alias}
                        {model.alias === "graph_matcher" ? " (Inactive / Deprecated)" : ""}
                      </legend>
                      <label>
                        Provider
                        <select
                          disabled={name === "Embedding" && !active?.embedding?.editable}
                          value={model.provider}
                          onChange={e => {
                            const provider = providers.find(p => p.id === e.target.value)!;
                            change(model.alias, {
                              provider: provider.id,
                              model: provider.modelInputMode === "manual" ? "" : provider.modelsByRole[model.alias][0],
                              reasoning: undefined,
                            });
                          }}
                        >
                          {providers
                            .filter(
                              p =>
                                p.modelsByRole[model.alias]?.length ||
                                (p.modelInputMode === "manual" && p.supportedRoles?.includes(model.alias)),
                            )
                            .map(p => (
                              <option key={p.id}>{p.id}</option>
                            ))}
                        </select>
                      </label>

                      {currentProvider?.modelInputMode === "manual" ? (
                        <>
                          <label>
                            Model Name
                            <input
                              disabled={name === "Embedding" && !active?.embedding?.editable}
                              value={model.model}
                              maxLength={200}
                              placeholder="vendor/model"
                              onChange={e => change(model.alias, { model: e.target.value })}
                            />
                          </label>
                          {!currentProvider?.credentialAvailable && (
                            <p className="semantic-cue">請先至 Providers 設定 OpenRouter API Key。</p>
                          )}
                        </>
                      ) : (
                        <label>
                          Model
                          <select
                            disabled={name === "Embedding" && !active?.embedding?.editable}
                            value={model.model}
                            onChange={e => {
                              const nextModel = e.target.value;
                              const nextOptions: ReasoningEffort[] =
                                model.alias === "agent_primary" || model.alias === "graph_embedding"
                                  ? []
                                  : model.provider === "openrouter"
                                    ? OPENROUTER_REASONING_EFFORTS
                                    : currentProvider?.driver === "vertex" && /gemini-2\.5-flash/.test(nextModel)
                                      ? ["none"]
                                      : [];
                              const keepReasoning = model.reasoning?.effort ? nextOptions.includes(model.reasoning.effort) : true;
                              change(model.alias, keepReasoning ? { model: nextModel } : { model: nextModel, reasoning: undefined });
                            }}
                          >
                            {(currentProvider?.modelsByRole[model.alias] ?? []).map(m => (
                              <option key={m}>{m}</option>
                            ))}
                          </select>
                        </label>
                      )}

                      <div className="llm-model-row">
                        {(["timeoutMs", "retries", "maxTokens"] as const).map(key => (
                          <label key={key}>
                            {key === "maxTokens" ? "Max Output Tokens" : key}
                            <input
                              type="number"
                              min={key === "retries" ? 0 : 1}
                              max={
                                key === "maxTokens"
                                  ? MAX_OUTPUT_TOKENS
                                  : key === "timeoutMs"
                                    ? MAX_MODEL_TIMEOUT_MS
                                    : 2
                              }
                              value={model[key]}
                              onChange={e => change(model.alias, { [key]: Number(e.target.value) })}
                            />
                          </label>
                        ))}
                      </div>

                      {effortOptions.length > 0 && (
                        <label>
                          Reasoning Effort
                          <select
                            value={
                              model.reasoning?.effort ??
                              (model.reasoning?.maxTokens !== undefined ? "__custom_budget__" : "")
                            }
                            onChange={e => {
                              const val = e.target.value;
                              if (!val) change(model.alias, { reasoning: undefined });
                              else if (val !== "__custom_budget__")
                                change(model.alias, { reasoning: { effort: val as ReasoningEffort } });
                            }}
                          >
                            <option value="">Provider Default</option>
                            {model.reasoning?.maxTokens !== undefined && (
                              <option value="__custom_budget__">{`Custom token budget (${model.reasoning.maxTokens})`}</option>
                            )}
                            {effortOptions.map(effort => (
                              <option key={effort} value={effort}>
                                {effort}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}

                      <label>
                        Fallback（逗號分隔 alias）
                        <input
                          value={model.fallback.join(",")}
                          disabled={name === "Agent" || name === "Embedding"}
                          onChange={e =>
                            change(model.alias, {
                              fallback: e.target.value
                                .split(",")
                                .map(s => s.trim())
                                .filter(Boolean),
                            })
                          }
                        />
                      </label>

                      {name === "Embedding" && (
                        <div className="meta-row">
                          <span>Dim {model.dimension}</span>
                          <span>v{model.version}</span>
                          <span>
                            {active?.embedding?.editable
                              ? "Editable"
                              : `Locked — ${active?.embedding?.reason ?? "安全狀態未知"}`}
                          </span>
                        </div>
                      )}
                    </fieldset>
                    );
                  })}
              </div>
            </fieldset>
          ))}

          <div className="action-bar">
            <button
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  const result = await api("draft", "PATCH", { expectedRevision: draft.revision, config: draft.config });
                  setDraft({ ...draft, revision: result.revision });
                  setValidation(undefined);
                  setStatus("草稿已儲存，尚未發布。");
                })
              }
            >
              儲存草稿
            </button>
            <button
              className="btn-primary"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  setValidation(await api("validate", "POST", {}));
                })
              }
            >
              驗證已儲存草稿
            </button>
          </div>

          {validation && (
            <div className="panel" style={{ marginTop: 16 }}>
              <div className="panel-header">
                <h3>Active → Candidate diff</h3>
                <span className={`badge badge-${validation.issues.length ? "danger" : "ok"}`}>
                  {validation.issues.length ? validation.issues.join(" / ") : "驗證通過"}
                </span>
              </div>
              <pre>{JSON.stringify(validation.diff, null, 2)}</pre>
              {!!validation.promptDiff && (
                <details>
                  <summary>Prompt diff &amp; regression</summary>
                  <pre>{JSON.stringify(validation.promptDiff, null, 2)}</pre>
                  <pre>{JSON.stringify(validation.regression, null, 2)}</pre>
                </details>
              )}
              <div className="action-bar">
                <button
                  className="btn-primary"
                  disabled={busy || validation.issues.length > 0}
                  onClick={() => setConfirmation({ action: "publish" })}
                >
                  發布
                </button>
                <code className="mono-truncate" title={validation.candidateHash}>
                  {validation.candidateHash}
                </code>
              </div>
            </div>
          )}

          <details className="raw-data-panel">
            <summary>唯讀 code contracts</summary>
            <pre>{JSON.stringify(active?.active.snapshot.tasks, null, 2)}</pre>
          </details>
        </>
      )}

      {["Prompts", "Schemas", "Playground"].includes(tab) && (
        <LLMPrompts
          tab={tab}
          onSaved={async () => {
            setDraft(await api("draft"));
            setValidation(undefined);
          }}
        />
      )}

      {tab === "Embedding Migration" && <LLMEmbedding />}

      {tab === "Providers" && (
        <>
          {providers.map(provider => (
            <article key={provider.id} className="panel">
              <div className="panel-header">
                <div>
                  <h3>{provider.id}</h3>
                  <div className="meta-row">
                    <span>{provider.driver}</span>
                    <span>
                      Credential：
                      {provider.credentialAvailable === null
                        ? provider.driver === "self-hosted"
                          ? "Cloud Run IAM（無 API key）"
                          : "ADC（需真實驗收）"
                        : provider.credentialAvailable
                          ? "已掛載"
                          : "尚未掛載"}
                    </span>
                  </div>
                </div>
                <button
                  disabled={busy || !draft}
                  onClick={() =>
                    void perform(async () => {
                      const result = await api("providers/test", "POST", {
                        providerId: provider.id,
                        draftRevision: draft!.revision,
                      });
                      setStatus(
                        `${provider.id}: ${result.status}, ${result.latencyMs} ms${result.error ? ` · ${result.error}` : ""}`,
                      );
                    })
                  }
                >
                  Synthetic probe
                </button>
              </div>

              {provider.driver === "self-hosted" && (
                <dl className="kv-grid">
                  <div>
                    <dt>Endpoint</dt>
                    <dd>{provider.baseUrl}</dd>
                  </div>
                  <div>
                    <dt>Audience</dt>
                    <dd>{provider.audience}</dd>
                  </div>
                  <div>
                    <dt>Model revision</dt>
                    <dd>{provider.modelRevision}</dd>
                  </div>
                  <div>
                    <dt>Dimension</dt>
                    <dd>1024</dd>
                  </div>
                </dl>
              )}

              {provider.id === "openrouter" && (
                <div className="toolbar">
                  <label>
                    OpenRouter API Key
                    <input
                      type="password"
                      autoComplete="off"
                      maxLength={4096}
                      value={apiKey}
                      onChange={e => setApiKey(e.target.value)}
                    />
                  </label>
                  <button
                    className="btn-primary"
                    disabled={busy || !apiKey || active?.mode !== "managed"}
                    onClick={() =>
                      void perform(async () => {
                        await api("providers/openrouter/credential", "PUT", { apiKey });
                        setApiKey("");
                        setValidation(undefined);
                        setProviders(await api("providers"));
                        setStatus("OpenRouter API Key 已儲存；新工作使用最新金鑰。");
                      })
                    }
                  >
                    Save API Key
                  </button>
                </div>
              )}

              {!!provider.models.length && (
                <div className="meta-row">
                  <span>{[...new Set(provider.models)].join(", ")}</span>
                </div>
              )}
            </article>
          ))}
        </>
      )}

      {tab === "Releases" && (
        <>
          {!releases.length && <p className="panel">沒有 release。</p>}
          {releases.map(release => {
            const isActive = release.release_id === active?.active.release_id;
            return (
              <article key={release.release_id} className={`release-card${isActive ? " is-active" : ""}`}>
                <div className="release-card-head">
                  <div className="meta-row">
                    <h3>{release.release_id}</h3>
                    {isActive && <span className="badge badge-ok">ACTIVE</span>}
                  </div>
                  <button
                    disabled={busy}
                    onClick={() => setConfirmation({ action: "rollback", target: release.release_id })}
                  >
                    回滾至此版本
                  </button>
                </div>
                <div className="meta-row">
                  <span>{release.created_by}</span>
                  <span>·</span>
                  <time title={release.created_at}>{formatTimestamp(release.created_at)}</time>
                  <span>·</span>
                  <span>{release.reason}</span>
                  <code className="mono-truncate" title={release.release_fingerprint}>
                    {release.release_fingerprint}
                  </code>
                </div>
                <ModelSummaryGrid models={release.models} />
              </article>
            );
          })}

          {next && (
            <div className="action-bar">
              <button
                className="btn-subtle"
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    const history = await api(`releases?before=${encodeURIComponent(next)}`);
                    setReleases([...releases, ...history.releases]);
                    setNext(history.next);
                  })
                }
              >
                載入更多
              </button>
            </div>
          )}

          {!!events.length && (
            <div style={{ marginTop: 24 }}>
              <h3>管理 Audit</h3>
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Action</th>
                      <th>Actor</th>
                      <th>Transition</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {events.map(event => (
                      <tr key={event.request_id}>
                        <td>
                          <span className="badge badge-neutral">{event.action}</span>
                        </td>
                        <td>{event.actor}</td>
                        <td>
                          <code>{event.old_release ?? "—"}</code> → <code>{event.new_release ?? "—"}</code>
                        </td>
                        <td>
                          <time title={event.created_at}>{formatTimestamp(event.created_at)}</time>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {confirmation && (
        <div role="dialog" aria-modal="true" aria-label="確認 release 操作">
          <h3>
            確認 {confirmation.action} {confirmation.target ?? validation?.candidateHash.slice(0, 12)}
          </h3>
          <p>{activationText(active?.mode)}</p>
          <div className="toolbar">
            <label style={{ flex: 1 }}>
              原因
              <input value={reason} onChange={e => setReason(e.target.value)} />
            </label>
          </div>
          <div className="action-bar">
            <button
              className="btn-primary"
              disabled={busy || !reason.trim()}
              onClick={() =>
                void perform(async () => {
                  if (confirmation.action === "publish") {
                    await api("releases", "POST", {
                      expectedGeneration: validation!.generation,
                      draftRevision: validation!.revision,
                      candidateHash: validation!.candidateHash,
                      reason,
                    });
                  } else {
                    await api("rollback", "POST", {
                      target: confirmation.target,
                      expectedGeneration: draft!.generation,
                      reason,
                    });
                  }
                  setConfirmation(undefined);
                  setReason("");
                  await load();
                  setStatus("後端已確認操作成功。");
                })
              }
            >
              確認
            </button>
            <button className="btn-subtle" onClick={() => setConfirmation(undefined)}>
              取消
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
