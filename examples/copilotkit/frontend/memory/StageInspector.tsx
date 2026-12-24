import { useState } from "react";
import type { StageArtifact } from "../api/ingest";

export interface Correction {
  path: string;
  startOffset: number;
  endOffset: number;
}

export function StageInspector({
  artifact,
  onCorrections,
}: {
  artifact: StageArtifact;
  onCorrections: (c: Correction[]) => void;
}) {
  const [tab, setTab] = useState("Validation");
  const [selected, setSelected] = useState<Record<string, Correction>>({});
  const [copyStatus, setCopyStatus] = useState("");
  const usage = artifact.metadata?.usage;
  const deterministic = ["source_admission", "graph_assembly", "wiki_renderer", "wiki_merge", "publication"].includes(artifact.stage);

  return (
    <section aria-label="Stage Inspector" className="panel">
      <div className="panel-header">
        <h4>
          {artifact.stage} · Attempt {artifact.attempt}
        </h4>
        <div className="meta-row">
          {artifact.releaseId && (
            <span>
              Release <code>{artifact.releaseId}</code>
            </span>
          )}
          {artifact.metadata?.model && (
            <code>
              {artifact.metadata.provider ? `${artifact.metadata.provider}/` : ""}
              {artifact.metadata.model}
            </code>
          )}
        </div>
      </div>

      <div role="tablist" className="tab-bar">
        {["Validation", "Raw Output", "Normalized JSON", "Token Usage", "Metadata"].map(name => (
          <button role="tab" aria-selected={tab === name} key={name} onClick={() => setTab(name)}>
            {name}
          </button>
        ))}
      </div>

      {tab === "Validation" && (
        <>
          {artifact.validation?.message && (
            <div className="error-card">
              <div className="error-card-head">
                <span className="badge badge-danger">{artifact.validation.code ?? artifact.errorCode ?? "ERROR"}</span>
                {artifact.validation.category && (
                  <span className="badge badge-warn">{artifact.validation.category}</span>
                )}
              </div>
              <p className="error-card-msg">{artifact.validation.message}</p>
            </div>
          )}
          {artifact.status === "accepted" && artifact.validation?.diagnostics?.some(d => d.disposition !== "exact") && <p className="badge badge-warn">Accepted with warnings</p>}
          {artifact.validation?.diagnostics && <p>Evidence: {artifact.validation.diagnostics.filter(d => (d.category === "evidence" || !artifact.validation?.diagnostics?.some(x=>x.category === "evidence")) && d.disposition === "exact").length} exact / {artifact.validation.diagnostics.filter(d => (d.category === "evidence" || !artifact.validation?.diagnostics?.some(x=>x.category === "evidence")) && d.disposition === "normalized").length} repaired / {artifact.validation.diagnostics.filter(d => (d.category === "evidence" || !artifact.validation?.diagnostics?.some(x=>x.category === "evidence")) && d.disposition === "excluded").length} excluded</p>}
          <pre>{JSON.stringify(artifact.validation ?? "Unavailable", null, 2)}</pre>
          {artifact.validation?.issues.map((issue, i) => {
            const positions = issue.details?.candidatePositions;
            const quote = issue.details?.quote;
            return Array.isArray(positions) && typeof quote === "string" && issue.path ? (
              <label key={i}>
                Resolve Evidence · {issue.path}
                <select
                  value={selected[issue.path]?.startOffset ?? ""}
                  onChange={e => {
                    const next = { ...selected };
                    if (e.target.value === "") delete next[issue.path!];
                    else {
                      const startOffset = Number(e.target.value);
                      next[issue.path!] = { path: issue.path!, startOffset, endOffset: startOffset + quote.length };
                    }
                    setSelected(next);
                    onCorrections(Object.values(next));
                  }}
                >
                  <option value="">Choose source span</option>
                  {positions.map(position => (
                    <option key={position} value={position}>
                      {position}–{position + quote.length}
                    </option>
                  ))}
                </select>
              </label>
            ) : null;
          })}
        </>
      )}

      {tab === "Raw Output" && (
        <>
          <div className="toolbar">
            <button
              className="btn-subtle"
              disabled={artifact.rawOutput === null}
              onClick={() =>
                void navigator.clipboard
                  .writeText(artifact.rawOutput ?? "")
                  .then(() => setCopyStatus("Copied"))
                  .catch(() => setCopyStatus("Copy unavailable; select the output below."))
              }
            >
              Copy Raw Output
            </button>
            <span role="status">{copyStatus}</span>
          </div>
          <pre style={{ whiteSpace: "pre-wrap", maxHeight: 500, overflow: "auto" }}>
            {artifact.rawOutput ?? "Unavailable"}
          </pre>
        </>
      )}

      {tab === "Normalized JSON" && <pre>{JSON.stringify(artifact.normalizedOutput ?? "Unavailable", null, 2)}</pre>}

      {tab === "Token Usage" &&
        (deterministic ? (
          <p>Not applicable · deterministic stage</p>
        ) : (
          <dl className="kv-grid">
            {(["inputTokens", "outputTokens", "reasoningTokens", "visibleOutputTokens", "totalTokens"] as const).map(
              key => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>{usage?.[key] ?? "Unknown"}</dd>
                </div>
              ),
            )}
            <div>
              <dt>Max Output Tokens</dt>
              <dd>{artifact.metadata?.requestedMaxTokens ?? "Unknown"}</dd>
            </div>
          </dl>
        ))}

      {tab === "Metadata" && (
        <pre>{JSON.stringify({ ...artifact, rawOutput: undefined, normalizedOutput: undefined, checkpoint: undefined }, null, 2)}</pre>
      )}

      {artifact.errorCode === "OUTPUT_TRUNCATED" && (
        <p className="semantic-cue">調整 LLM Management 的 Token / Reasoning 配置後 Regenerate。此輸出不會自動重跑。</p>
      )}
    </section>
  );
}
