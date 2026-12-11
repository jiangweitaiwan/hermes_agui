import type { StageArtifact } from "../api/ingest";
const stages=["source_admission","parser","subject_matcher","relation_abstractor","wiki_merge","publication","embedding"];
export function StageTimeline({artifacts,onSelect}:{artifacts:StageArtifact[];onSelect:(a:StageArtifact)=>void}) {
 return <ol aria-label="Stage Timeline">{stages.map(stage=>{const a=artifacts.filter(a=>a.stage===stage).at(-1);return <li key={stage}>
 <button disabled={!a} onClick={()=>a&&onSelect(a)}>{stage.replaceAll("_"," ")} · {a?.status??"Not started"}</button>
 {a&&<span> Attempt {a.attempt} · {a.finishedAt?`${Date.parse(a.finishedAt)-Date.parse(a.startedAt)} ms`:"Running"} · {a.metadata?.provider??"Unknown"}/{a.metadata?.model??"Unknown"} · {a.metadata?.usage?.outputTokens??"Unknown"} output tokens · {a.validation?.verdict??"—"} {a.errorCode} {a.reused?"(Checkpoint reused)":""}<br/><time>{a.startedAt}</time> → <time>{a.finishedAt??"—"}</time></span>}
 </li>;})}</ol>;
}
