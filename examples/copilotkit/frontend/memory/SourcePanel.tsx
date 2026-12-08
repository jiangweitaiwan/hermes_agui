import {createContext,useContext,useEffect,useState} from "react";
import {graph,type SourcesResult,type EventsResult,type Scope,type SourceReference} from "../api/graph";
export const SessionNavigation=createContext<(bot:string,thread:string)=>void>(()=>{});
interface SourcePanelProps {bot:string;scope:Scope;subjectId?:string;eventId?:string;edgeId?:string}
export function groupThreads(sources:SourceReference[]) {
  const threads=new Map<string,{botId:string;threadId:string;openThreadId?:string;runs:Set<string>}>();
  for(const source of sources) {
    const p=source.provenance;if("kind" in p)continue;
    const key=JSON.stringify([p.botId,p.threadId]);
    const group=threads.get(key)??{botId:p.botId,threadId:p.threadId,runs:new Set<string>()};
    group.runs.add(p.runId);
    if(source.availability==="available")group.openThreadId=source.openThreadId;
    threads.set(key,group);
  }
  return [...threads.values()];
}
export function SourcePanel({bot,scope,subjectId,eventId,edgeId}:SourcePanelProps) {
  const [result,setResult]=useState<SourcesResult>(),[cursor,setCursor]=useState("");
  const [error,setError]=useState(""),[busy,setBusy]=useState(false);
  const [unavailable,setUnavailable]=useState<Set<string>>(()=>new Set());
  const open=useContext(SessionNavigation);
  useEffect(()=>{
    const controller=new AbortController();let active=true;setResult(undefined);setError("");
    const params=new URLSearchParams({scope,limit:"50"});
    if(subjectId)params.set("subjectId",subjectId);if(eventId)params.set("eventId",eventId);if(edgeId)params.set("edgeId",edgeId);
    if(cursor)params.set("cursor",cursor);
    void graph<SourcesResult>(bot,"sources",params,controller.signal).then(v=>{if(active)setResult(v);}).catch(e=>{if(active)setError(e.message);});
    return()=>{active=false;controller.abort();};
  },[bot,scope,subjectId,eventId,edgeId,cursor]);
  async function navigate(botId:string,threadId:string) {
    setBusy(true);setError("");
    try {
      const response=await fetch(`/api/threads/${encodeURIComponent(botId)}/${encodeURIComponent(threadId)}/history`,{cache:"no-store"});
      if(!response.ok)throw new Error("原始對話已刪除或無權存取。");
      open(botId,threadId);
    }catch(e){setError((e as Error).message);setUnavailable(current=>new Set([...current,JSON.stringify([botId,threadId])]));}finally{setBusy(false);}
  }
  return <section aria-label="Memory sources"><h4>Sources</h4>
    {error && <p role="alert">{error}</p>}
    {!result && !error && <p>Loading sources…</p>}
    {result && <><ul>{groupThreads(result.sources).map(t=><li key={JSON.stringify([t.botId,t.threadId])}>
      Bot {t.botId} · Thread {t.threadId}<p>Runs: {[...t.runs].join(", ")}</p>
      {t.openThreadId && !unavailable.has(JSON.stringify([t.botId,t.openThreadId])) ? <button disabled={busy} onClick={()=>void navigate(t.botId,t.openThreadId!)}>Open Session</button>:<span>來源對話不可用</span>}
    </li>)}{result.sources.filter(s=>"kind" in s.provenance).map(s=><li key={`${s.visibility}/${s.sourceId}/${s.sourceVersion}`}>
      {"kind" in s.provenance && `Document ${s.provenance.title} v${s.sourceVersion}`}</li>)}</ul>
      {!result.sources.length && <p>沒有可存取的有效來源。</p>}
      {result.nextCursor && <button onClick={()=>setCursor(result.nextCursor!)}>下一頁 Sources</button>}
      {result.partial && <p>此頁為部分來源；Thread／Run 在本頁聚合，下一頁保留其餘來源。</p>}
    </>}
  </section>;
}
export function RelatedEvents({bot,scope,subjectId,edgeId}:SourcePanelProps) {
 const [result,setResult]=useState<EventsResult>(),[cursor,setCursor]=useState(""),[error,setError]=useState("");
 useEffect(()=>{
  let active=true;const controller=new AbortController();setResult(undefined);
  const params=new URLSearchParams({scope,limit:"20"});if(subjectId)params.set("subjectId",subjectId);if(edgeId)params.set("edgeId",edgeId);if(cursor)params.set("cursor",cursor);
  void graph<EventsResult>(bot,"events",params,controller.signal).then(v=>{if(active)setResult(v);}).catch(e=>{if(active)setError(e.message);});
  return()=>{active=false;controller.abort();};
 },[bot,scope,subjectId,edgeId,cursor]);
 return <section aria-label="Related Events"><h4>Related Events</h4>{error && <p role="alert">{error}</p>}
  {result?.events.map(e=><EventDetail key={`${e.visibility}/${e.eventId}`} bot={bot} event={e}/>)}{result?.nextCursor && <button onClick={()=>setCursor(result.nextCursor!)}>下一頁 Events</button>}
 </section>;
}
function EventMembers({bot,scope,eventId}:SourcePanelProps) {
 const [result,setResult]=useState<import("../api/graph").FactsResult>(),[error,setError]=useState("");
 useEffect(()=>{const controller=new AbortController();let active=true;
  void graph<import("../api/graph").FactsResult>(bot,"facts",new URLSearchParams({scope,eventId:eventId!,view:"history",limit:"100"}),controller.signal)
   .then(v=>{if(active)setResult(v);}).catch(e=>{if(active)setError(e.message);});return()=>{active=false;controller.abort();};
 },[bot,scope,eventId]);
 return <>{error && <p role="alert">{error}</p>}<ul>{result?.edges.map(e=><li key={e.edgeId}>{e.fromSubject.canonicalName} → {e.toSubject.canonicalName}: {e.description}</li>)}</ul>{result?.partial && <p>Member edges 顯示部分結果。</p>}</>;
}

function EventDetail({bot,event:e}:{bot:string;event:EventsResult["events"][number]}) {
 const [opened,setOpened]=useState(false);
 return <details onToggle={event=>setOpened(event.currentTarget.open)}><summary>{e.title}</summary>
  <p>{e.summary}</p><p>{e.time.occurredFrom??"時間未知"} {e.time.occurredTo}</p>
  {opened && <><EventMembers bot={bot} scope={e.visibility} eventId={e.eventId}/><SourcePanel bot={bot} scope={e.visibility} eventId={e.eventId}/></>}
 </details>;
}
