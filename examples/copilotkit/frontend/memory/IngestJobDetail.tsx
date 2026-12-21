import { useEffect, useState } from "react";
import { ingest, type StageArtifact } from "../api/ingest";
import { formatDuration, parseIngestError, statusTone } from "./ingest-format";
import { StageTimeline } from "./StageTimeline";
import { StageInspector, type Correction } from "./StageInspector";

interface Detail {
  job: {
    id: string;
    state: string;
    version: number;
    title: string;
    source: string;
    attempt: number;
    error: string | null;
    embeddingStatus?: string;
  };
  stages: StageArtifact[];
}

export function IngestJobDetail({
  bot,
  id,
  visibility,
  onBack,
}: {
  bot: string;
  id: string;
  visibility: string;
  onBack: () => void;
}) {
  const [detail, setDetail] = useState<Detail>();
  const [focus, setFocus] = useState<StageArtifact>();
  const [artifact, setArtifact] = useState<StageArtifact>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [corrections, setCorrections] = useState<Correction[]>([]);
  const [source, setSource] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const value = await ingest<Detail>(bot, `/${id}`, visibility, controller.signal);
        if (controller.signal.aborted) return;
        setDetail(value);
        if (
          ["pending", "running"].includes(value.job.state) ||
          ["pending", "running"].includes(value.job.embeddingStatus ?? "") ||
          value.stages.some(s => s.status === "running")
        ) {
          timer = setTimeout(() => void load(), 5000);
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setDetail(undefined);
          setArtifact(undefined);
          setSource(undefined);
          setError((e as Error).message);
        }
      }
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [bot, id, visibility, refresh]);

  useEffect(() => {
    setArtifact(undefined);
    setCorrections([]);
    if (!focus) return;
    const c = new AbortController();
    void ingest<StageArtifact>(bot, `/${id}/artifacts/${focus.id}`, visibility, c.signal)
      .then(setArtifact)
      .catch(e => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [focus, refresh, bot, id, visibility]);

  async function action(name: string) {
    if (!detail) return;
    setBusy(true);
    setError("");
    try {
      await ingest(bot, `/${id}/${name}`, visibility, undefined, {
        expectedSourceVersion: detail.job.version,
        artifactId: artifact?.id,
        stage: artifact?.stage,
        corrections: name === "revalidate" ? corrections : undefined,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setRefresh(n => n + 1);
    }
  }

  const actionable =
    artifact &&
    ["failed", "needs_review"].includes(artifact.status) &&
    ["failed", "needs_review", "cancelled"].includes(detail?.job.state ?? "");

  const parsedError = parseIngestError(detail?.job.error);
  const latestWithModel = detail?.stages.slice().reverse().find(s => s.metadata?.model);
  const latestReleaseId = detail?.stages.slice().reverse().find(s => s.releaseId)?.releaseId;
  const latestStageDuration =
    latestWithModel?.finishedAt && latestWithModel.startedAt
      ? Date.parse(latestWithModel.finishedAt) - Date.parse(latestWithModel.startedAt)
      : undefined;

  return (
    <section aria-label="Ingest Job Detail">
      <div className="toolbar">
        <button className="btn-subtle" onClick={onBack}>
          Back to jobs
        </button>
        {detail && (
          <button
            className="btn-subtle"
            disabled={busy}
            onClick={() =>
              void ingest<{ content: string }>(bot, `/${id}/source`, visibility)
                .then(value => setSource(value.content))
                .catch(e => setError(e.message))
            }
          >
            View Source
          </button>
        )}
      </div>

      {error && <p role="alert">{error}</p>}

      {detail && (
        <>
          <div className="panel">
            <div className="panel-header">
              <div>
                <h3>{detail.job.title}</h3>
                <div className="meta-row">
                  <span className={`badge badge-${statusTone(detail.job.state)}`}>{detail.job.state}</span>
                  <span>v{detail.job.version}</span>
                  <span>Attempt {detail.job.attempt}</span>
                  <code title={id}>{id.slice(0, 8)}</code>
                  {latestReleaseId && (
                    <span>
                      Release <code title={latestReleaseId}>{latestReleaseId}</code>
                    </span>
                  )}
                  {latestWithModel?.metadata?.model && (
                    <span>
                      Model{" "}
                      <code>
                        {latestWithModel.metadata.provider ? `${latestWithModel.metadata.provider}/` : ""}
                        {latestWithModel.metadata.model}
                      </code>
                    </span>
                  )}
                  {latestStageDuration !== undefined && <span>{formatDuration(latestStageDuration)}</span>}
                </div>
              </div>
            </div>

            {parsedError && (
              <div className="error-card" role="alert">
                <div className="error-card-head">
                  <span className="badge badge-danger">{parsedError.code}</span>
                  {parsedError.reason && <span className="badge badge-warn">{parsedError.reason}</span>}
                  {parsedError.stage && <code>{parsedError.stage}</code>}
                </div>
                <p className="error-card-msg">{parsedError.message}</p>
                {parsedError.raw && (
                  <details>
                    <summary>Raw error JSON</summary>
                    <pre>{parsedError.raw}</pre>
                  </details>
                )}
              </div>
            )}

            {source && <pre style={{ whiteSpace: "pre-wrap", maxHeight: 300, overflow: "auto" }}>{source}</pre>}
          </div>

          {!detail.stages.length ? (
            <p className="panel">Stage details unavailable. This job was created before Ingest Inspector was enabled.</p>
          ) : (
            <StageTimeline artifacts={detail.stages} onSelect={setFocus} />
          )}

          {focus && (
            <div className="toolbar">
              <label>
                Historical Attempt
                <select
                  value={focus.id}
                  onChange={e => setFocus(detail.stages.find(a => a.id === e.target.value))}
                >
                  {detail.stages
                    .filter(a => a.stage === focus.stage)
                    .map(a => (
                      <option key={a.id} value={a.id}>
                        Attempt {a.attempt} · {a.status}
                      </option>
                    ))}
                </select>
              </label>
            </div>
          )}

          {artifact && <StageInspector key={artifact.id} artifact={artifact} onCorrections={setCorrections} />}

          <div className="action-bar">
            <button
              disabled={busy || !actionable || artifact?.stage !== "parser"}
              onClick={() => void action("revalidate")}
            >
              Revalidate Evidence
            </button>
            <button
              disabled={busy || !actionable || !["parser", "relation_abstractor"].includes(artifact?.stage ?? "")}
              onClick={() => void action("regenerate")}
            >
              Regenerate Stage
            </button>
            <button
              className="btn-primary"
              disabled={busy || !["failed", "cancelled"].includes(detail.job.state)}
              onClick={() => void action("resume")}
            >
              Resume Job
            </button>
            <button
              disabled={busy || detail.job.state !== "completed" || detail.job.embeddingStatus === "running"}
              onClick={() => void action("retry-embedding")}
            >
              Retry Embedding
            </button>
          </div>
        </>
      )}
    </section>
  );
}
