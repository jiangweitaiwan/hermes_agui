import "./DocumentManager.css";
import { useEffect, useRef, useState } from "react";
import { graph, type Scope, type JobsResult } from "../api/graph";
import type { DocumentList, DocumentSummary } from "../../server/graph/document-list";

interface Props { bot: string; scope: Scope; onChanged: (resetScope?: boolean) => void }
export function DocumentManager({bot,scope,onChanged}: Props) {
  const [documents,setDocuments] = useState<DocumentSummary[]>([]);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [busy,setBusy] = useState(false);
  const [refresh,setRefresh] = useState(0);
  const [after,setAfter] = useState("");
  const [next,setNext] = useState<string>();
  const [visibility,setVisibility] = useState<"bot_private"|"project_shared">("bot_private");
  const [update,setUpdate] = useState<DocumentSummary>();
  const [file,setFile] = useState<File>();
  const controller = useRef(new AbortController());
  useEffect(() => () => controller.current.abort(),[]);
  useEffect(() => {
    const abort = new AbortController(); let active = true, timer: ReturnType<typeof setTimeout> | undefined, polls = 0;
    async function load() {
      try {
        const value = await graph<DocumentList>(bot,"documents",new URLSearchParams({scope,limit:"50",...(after?{after}:{})}),abort.signal);
        if (!active) return;
        const jobs = await graph<JobsResult>(bot,"jobs",new URLSearchParams({scope,limit:"50"}),abort.signal);
        if (!active) return;
        for (const doc of value.documents) doc.status = jobs.jobs.find(job=>job.id===doc.jobId)?.state ?? doc.status;
        setDocuments(value.documents); setNext(value.nextCursor); setError("");
        if (value.documents.some(doc=>["pending","running"].includes(doc.status)) && polls++<60) timer = setTimeout(()=>void load(),2000);
        else if (polls) {
          if (value.documents.some(doc=>["pending","running"].includes(doc.status))) setNotice("自動更新已暫停，請按 Refresh documents 查詢最新狀態。");
          onChanged();
        }
      } catch(e) { if (active) { setDocuments([]); setError((e as Error).message); } }
    }
    void load();
    return () => { active=false; abort.abort(); clearTimeout(timer); };
  },[bot,scope,after,refresh]);
  async function mutate(endpoint: string,method: string,value?: unknown) {
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/graph/${encodeURIComponent(bot)}/${endpoint}`,{method,signal:controller.current.signal,
        headers: value ? {"Content-Type":"application/json"} : undefined, body:value?JSON.stringify(value):undefined});
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `Request failed (${response.status})`);
      if (controller.current.signal.aborted) return;
      setNotice(method === "DELETE" ? "已撤銷來源；歷史物件依既有生命週期清理。" : "已接受，等待知識編譯及發布。");
      setAfter(""); setRefresh(n=>n+1); setFile(undefined); setUpdate(undefined); onChanged(method === "POST");
    } catch(e) { if (!controller.current.signal.aborted) setError((e as Error).message); }
    finally { if (!controller.current.signal.aborted) setBusy(false); }
  }
  async function upload() {
    if (!file) return;
    try {
      if (!/\.(txt|md|markdown)$/i.test(file.name) || (file.type && !["text/plain","text/markdown"].includes(file.type))) throw new Error("僅支援 TXT / Markdown。");
      if (file.size>1048576) throw new Error("文件不得超過 1 MiB。");
      const content = new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
      if (!content.trim() || content.includes("\0")) throw new Error("文件不可空白或包含 NUL。");
      if (controller.current.signal.aborted) return;
      await mutate("documents","POST",{title:file.name,mime:/\.txt$/i.test(file.name)?"text/plain":"text/markdown",content,
        visibility:update?.visibility ?? visibility,idempotencyKey:crypto.randomUUID(),...(update?{sourceId:update.sourceId}:{})});
    } catch(e) { if (!controller.current.signal.aborted) setError((e as Error).message); }
  }
  return <section className="document-manager" aria-label="Documents"><h3>Documents</h3>
    <p>TXT / Markdown · UTF-8 · 最大 1 MiB。Completed 表示知識已編譯發布，向量索引可能仍在處理。</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {update && <p>更新會保留歷史版本與來源證據，不保證移除舊版知識；若需停止檢索整份來源，請撤銷文件。</p>}
    <form onSubmit={e=>{e.preventDefault();void upload();}}>
      <label>{update?`Update ${update.title}`:"Import Document"}<input key={`${refresh}/${update?.sourceId ?? "new"}`} type="file" accept=".txt,.md,.markdown,text/plain,text/markdown" onChange={e=>setFile(e.target.files?.[0])} disabled={busy}/></label>
      <label>Visibility<select value={update?.visibility ?? visibility} disabled={busy || !!update} onChange={e=>setVisibility(e.target.value as typeof visibility)}>
        <option value="bot_private">Bot Private</option><option value="project_shared">Project Shared</option></select></label>
      {(update?.visibility ?? visibility)==="project_shared" && <p>此文件將成為同一專案內其他具備權限的 Bot 可以檢索的共享知識。</p>}
      <button disabled={!file || busy} type="submit">{update?"Upload new version":"Upload document"}</button>
      {update && <button type="button" onClick={()=>{setUpdate(undefined);setFile(undefined);}}>Cancel update</button>}
    </form>
    <button disabled={busy} onClick={()=>setRefresh(n=>n+1)}>Refresh documents</button>
    <div className="documents-table"><table><thead><tr><th>Title</th><th>Scope</th><th>Owner Bot</th><th>Version</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>{documents.map(doc=><tr key={`${doc.visibility}:${doc.sourceId}`}><td>{doc.title}</td><td>{doc.visibility}</td><td>{doc.ownerBotId}</td><td>v{doc.version}</td><td>{doc.status}</td><td>{doc.canManage && <>
        <button disabled={busy} onClick={()=>{setUpdate(doc);setFile(undefined);}}>Update</button>
        {doc.status==="failed" && <button disabled={busy} onClick={()=>void mutate(`jobs/${doc.jobId}/retry`,"POST",{visibility:doc.visibility})}>Retry</button>}
        <button disabled={busy} onClick={()=>{if(window.confirm(`撤銷 ${doc.title}？撤銷後停止檢索此來源，歷史物件將依既有生命週期清理。`)) void mutate(`documents/${doc.sourceId}?visibility=${doc.visibility}`,"DELETE");}}>Revoke</button>
      </>}</td></tr>)}</tbody></table></div>
    {!documents.length && <p>No documents</p>}
    {next && <button disabled={busy} onClick={()=>setAfter(next)}>Next documents</button>}
    {after && <button disabled={busy} onClick={()=>setAfter("")}>First documents</button>}
  </section>;
}
