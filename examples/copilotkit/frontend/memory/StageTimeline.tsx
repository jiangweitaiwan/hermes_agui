import type { StageArtifact } from "../api/ingest";
import { formatDuration, statusTone } from "./ingest-format";

const stages = ["source_admission", "parser", "graph_assembly", "wiki_renderer", "publication", "embedding"];

export function StageTimeline({
  artifacts,
  onSelect,
}: {
  artifacts: StageArtifact[];
  onSelect: (a: StageArtifact) => void;
}) {
  return (
    <ol aria-label="Stage Timeline" className="stage-timeline">
      {stages.map(stage => {
        const a = artifacts.filter(item => item.stage === stage || (stage === "wiki_renderer" && String(item.stage) === "wiki_merge")).at(-1);
        const duration = a?.finishedAt ? formatDuration(Date.parse(a.finishedAt) - Date.parse(a.startedAt)) : "Running";
        return (
          <li key={stage} className="stage-step">
            <button disabled={!a} onClick={() => a && onSelect(a)}>
              {stage.replaceAll("_", " ")} · {a?.status ?? "Not started"}
            </button>
            {a && (
              <div className="stage-step-meta">
                <span className={`badge badge-${statusTone(a.status)}`}>{a.status}</span>
                <span>#{a.attempt}</span>
                <span>{duration}</span>
                {a.metadata?.model && (
                  <code>
                    {a.metadata.provider ? `${a.metadata.provider}/` : ""}
                    {a.metadata.model}
                  </code>
                )}
                {a.metadata?.usage?.outputTokens !== undefined && (
                  <span>{a.metadata.usage.outputTokens} tok</span>
                )}
                {a.errorCode && <span className="badge badge-danger">{a.errorCode}</span>}
                {a.reused && <span className="badge badge-neutral">(Checkpoint reused)</span>}
              </div>
            )}
          </li>
        );
      })}
      {artifacts.filter(a=>String(a.stage)==="relation_abstractor").slice(-1).map(a=><li key={a.id} className="stage-step"><button onClick={()=>onSelect(a)}>Historical relation abstractor · {a.status}</button></li>)}
    </ol>
  );
}
