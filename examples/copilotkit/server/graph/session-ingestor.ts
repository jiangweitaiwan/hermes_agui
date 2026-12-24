import { SessionSnapshotSchema, type SessionSnapshot } from "./session-snapshot";
import { renderSessionMessages } from "./session-messages";
import type { IngestStore } from "./ingest-store";
import type { RawSource } from "./ingest-queue";
import { DocumentIngestor } from "./ingest-queue";
import { digest } from "./wiki-store";
import type { Namespace } from "./types";

// Deliberately conservative: reject the entire source instead of persisting secrets around a mask.
export function sensitive(text: string) {
  return /(?:\b(?:sk-[a-z0-9_-]{8,}|AKIA[A-Z0-9]{16})\b|-----BEGIN .*PRIVATE KEY|(?:password|api[_ -]?key|authorization|密碼|金鑰)\s*[:=]\s*\S+|Bearer\s+\S+)/i.test(text);
}
export class SessionIngestor<Q extends IngestStore = DocumentIngestor> {
  readonly metrics = { accepted: 0, skipped: 0, errors: 0, skipped_empty: 0, skipped_sensitive: 0, skipped_unauthorized: 0 };
  constructor(readonly queue: Q, readonly authorized: (ns: Namespace) => boolean = () => true) {}
  enqueueSnapshot(input: SessionSnapshot): ReturnType<Q["enqueue"]> {
    const value = SessionSnapshotSchema.parse(input), ns=value.namespace;
    if(ns.visibility!=="bot_private" || !this.authorized(ns)) throw new Error("Snapshot scope denied");
    if(sensitive(value.messages.map(m=>m.content).join("\n"))) throw new Error("Snapshot quarantined: sensitive");
    const {content,messages}=renderSessionMessages(value.messages);
    const {namespace, messages:original, contractVersion,...snapshot}=value;
    const result=this.queue.enqueue(ns,{title:`Session ${digest(value.logicalSessionId).slice(0,24)}`,content,mime:"text/plain",
      idempotencyKey:`snapshot:${digest(JSON.stringify([value.threadId,value.logicalSessionId,value.contentHash]))}`},
      {snapshot,provenance:{botId:ns.botId,threadId:value.threadId,runId:`snapshot:${value.contentHash}`},
       classification:"user-stated / assistant-unverified",evidence:{user:value.messages.filter(m=>m.role==="user").map(m=>m.content).join("\n"),
       confirmed:false,assistants:value.messages.filter(m=>m.role==="assistant").map(m=>m.content),messages}});
    const accepted=(id:string)=>{this.metrics.accepted++;return id;};
    return (result instanceof Promise?result.then(accepted,error=>{this.metrics.errors++;throw error;}):accepted(result)) as ReturnType<Q["enqueue"]>;
  }
  /** Trusted local administrator operation: copy only the original source, never a mixed private wiki page. */
  share(ns: Namespace, sourceId: string): ReturnType<Q["enqueue"]> {
    if (ns.visibility !== "bot_private" || !this.authorized(ns)) throw new Error("Share denied");
    const share = (source: RawSource) => {
      if (!source.provenance || source.snapshot && source.snapshotState!=="active" || sensitive(source.content)) throw new Error("Source unavailable or sensitive");
      return this.queue.enqueue({ ...ns, visibility: "project_shared" }, {
        title: source.title, content: source.content, mime: "text/plain", idempotencyKey: `share:${sourceId}:${source.version}`,
      }, { provenance: source.provenance, ...(source.referenceTime ? {referenceTime:source.referenceTime} : {}), classification: source.classification!, ...(source.evidence ? { evidence: source.evidence } : {}) });
    };
    const source = this.queue.latestSource(ns, sourceId);
    return (source instanceof Promise ? source.then(share) : share(source)) as ReturnType<Q["enqueue"]>;
  }

}
