import {SessionIngestor as SnapshotIngestor, sensitive} from "../../server/graph/session-ingestor";
import {canonicalMessages, type SessionSnapshot} from "../../server/graph/session-snapshot";
import {digest} from "../../server/graph/wiki-store";
import type {IngestStore} from "../../server/graph/ingest-store";
import type {Namespace} from "../../server/graph/types";
import type {DocumentIngestor} from "../../server/graph/ingest-queue";
export function snapshot(namespace:Namespace, messages:SessionSnapshot["messages"], version=1, thread="session"):SessionSnapshot {
 return {contractVersion:2,namespace:namespace as SessionSnapshot["namespace"],threadId:thread,logicalSessionId:thread,nativeSessionId:`native-${version}`,
 snapshotVersion:version,capturedAt:"2026-12-22T12:00:00.000Z",admissionReason:"finalize",messages,contentHash:digest(canonicalMessages(messages))};
}
/** Old one-turn fixtures become explicit complete, finalized synthetic sessions.
 * This adapter exists only in tests; production has no turn ingestion writer.
 */
export class SessionIngestor<Q extends IngestStore = DocumentIngestor> extends SnapshotIngestor<Q>{
 enqueue(value:{namespace:Namespace;threadId:string;runId:string;messageId:string;user:string;assistants:{id:string;text:string}[];referenceTime?:{instant:string;timezone:string}}){
  if(!this.authorized(value.namespace)){this.metrics.skipped_unauthorized++;return undefined;}
  if(!value.user.trim() || !value.assistants.some(a=>a.text.trim())){this.metrics.skipped_empty++;return undefined;}
  if(sensitive(value.user+"\n"+value.assistants.map(a=>a.text).join("\n"))){this.metrics.skipped_sensitive++;return undefined;}
  return this.enqueueSnapshot(snapshot(value.namespace,[{messageId:value.messageId,role:"user",content:value.user,...(value.referenceTime?{timestamp:value.referenceTime.instant}:{})},
   ...value.assistants.map(a=>({messageId:a.id,role:"assistant" as const,content:a.text}))],1,value.threadId+":"+value.runId));
 }
 ingest(value:Parameters<this["enqueue"]>[0]){return this.enqueue(value);}
}
