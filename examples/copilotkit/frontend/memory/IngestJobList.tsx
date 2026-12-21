import { useEffect, useState } from "react";
import { ingest, type IngestJobSummary } from "../api/ingest";
import { formatDuration, formatTimestamp, parseIngestError, statusTone } from "./ingest-format";
import { IngestJobDetail } from "./IngestJobDetail";

export function IngestJobList({ bot, scope }: { bot: string; scope: string }) {
  const [visibility, setVisibility] = useState(scope === "all" ? "bot_private" : scope);
  const [status, setStatus] = useState("");
  const [sourceType, setSourceType] = useState("");
  const [q, setQ] = useState("");
  const [after, setAfter] = useState("");
  const [next, setNext] = useState<string>();
  const [jobs, setJobs] = useState<IngestJobSummary[]>([]);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string>();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (selected) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const result = await ingest<{ jobs: IngestJobSummary[]; nextCursor?: string }>(
          bot,
          "",
          visibility,
          controller.signal,
          undefined,
          new URLSearchParams({ status, sourceType, q, after, limit: "25" }),
        );
        if (controller.signal.aborted) return;
        setJobs(result.jobs);
        setNext(result.nextCursor);
        setError("");
        if (
          result.jobs.some(
            j => ["pending", "running"].includes(j.state) || ["pending", "running"].includes(j.embeddingStatus ?? ""),
          )
        ) {
          timer = setTimeout(() => void load(), 5000);
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setJobs([]);
          setError((e as Error).message);
        }
      }
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [bot, visibility, status, sourceType, q, after, selected, refresh]);

  if (selected) {
    return (
      <IngestJobDetail
        key={selected}
        bot={bot}
        id={selected}
        visibility={visibility}
        onBack={() => setSelected(undefined)}
      />
    );
  }

  return (
    <section aria-label="Ingest Jobs">
      <div className="panel-header">
        <h3>Ingest Jobs</h3>
        <button className="btn-subtle" onClick={() => setRefresh(n => n + 1)}>
          Refresh jobs
        </button>
      </div>

      <div className="toolbar">
        <label>
          Scope
          <select
            value={visibility}
            onChange={e => {
              setAfter("");
              setVisibility(e.target.value);
            }}
          >
            <option value="bot_private">Bot Private</option>
            <option value="project_shared">Shared · owned sources</option>
          </select>
        </label>
        <label>
          Status
          <select
            value={status}
            onChange={e => {
              setAfter("");
              setStatus(e.target.value);
            }}
          >
            <option value="">All</option>
            {["pending", "running", "needs_review", "failed", "completed", "cancelled"].map(s => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Source Type
          <select
            value={sourceType}
            onChange={e => {
              setAfter("");
              setSourceType(e.target.value);
            }}
          >
            <option value="">All</option>
            <option value="session">Session</option>
            <option value="document">Document</option>
          </select>
        </label>
        <label>
          Source Search
          <input
            type="search"
            value={q}
            maxLength={512}
            placeholder="Title or ID"
            onChange={e => {
              setAfter("");
              setQ(e.target.value);
            }}
          />
        </label>
      </div>

      {error && <p role="alert">{error}</p>}

      <div className="data-table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Source</th>
              <th>Status</th>
              <th>Stage</th>
              <th>Duration</th>
              <th>Error</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map(j => {
              const parsed = parseIngestError(j.error, j.errorMessage);
              const duration =
                j.updatedAt !== j.createdAt ? formatDuration(Date.parse(j.updatedAt) - Date.parse(j.createdAt)) : "—";
              return (
                <tr key={j.id}>
                  <td>
                    <button className="btn-link" onClick={() => setSelected(j.id)}>
                      {j.title}
                    </button>
                    <div className="meta-row">
                      <span>{j.sourceType}</span>
                      <span>#{j.attempt}</span>
                      <code title={j.id}>{j.id.slice(0, 8)}</code>
                    </div>
                  </td>
                  <td>
                    <span className={`badge badge-${statusTone(j.state)}`}>{j.state}</span>
                    {j.embeddingStatus && (
                      <div className="meta-row">
                        <span>emb: {j.embeddingStatus}</span>
                      </div>
                    )}
                  </td>
                  <td>{j.currentStage ? <code>{j.currentStage}</code> : "—"}</td>
                  <td>{duration}</td>
                  <td>
                    {parsed ? (
                      <div>
                        <span className="badge badge-danger">{parsed.code}</span>
                        {parsed.message && parsed.message !== parsed.code && (
                          <div style={{ fontSize: 12, color: "var(--ink-secondary)", marginTop: 3 }}>
                            {parsed.message}
                          </div>
                        )}
                      </div>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    <time title={j.updatedAt}>{formatTimestamp(j.updatedAt)}</time>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {!jobs.length && !error && <p style={{ marginTop: 12 }}>No ingest jobs.</p>}
      <div className="action-bar">
        {after && (
          <button className="btn-subtle" onClick={() => setAfter("")}>
            First page
          </button>
        )}
        {next && (
          <button className="btn-subtle" onClick={() => setAfter(next)}>
            Next page
          </button>
        )}
      </div>
    </section>
  );
}
