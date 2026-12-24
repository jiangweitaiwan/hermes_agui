import { EmbeddingBudgets, type EmbeddingBudgetValues } from "./budgets";
import { digest, namespaceKey } from "./wiki-store";
import { boundedEmbedding, validVector, type Encoder } from "./embedding";
import { decode, type V2RetrievalStore } from "./graph-retrieval-store";
import { EventSchema, type MemoryEvent } from "./graph-types";
import type { Namespace } from "./types";

export function queryEmbeddingTextV3(description: string, time: { from?: string; to?: string; timezone?: string; originalText?: string }) {
  return [
    `Narrative: ${description}`,
    time.from ? `Occurred: ${time.from}${time.to ? ` / ${time.to}` : ""}` : "",
    time.timezone ? `Timezone: ${time.timezone}` : "",
    time.originalText ? `Time expression: ${time.originalText}` : "",
  ].filter(Boolean).join("\n");
}

/** Original Ingest Parser narrative of the event. */
export function eventNarrative(event: MemoryEvent) { return [event.summary,...event.facts.map(f=>f.text)].filter((s,i,a)=>a.indexOf(s)===i).join("\n"); }
/** Same template as query narratives so both sides live in one comparable text space. */
export function eventEmbeddingText(event: MemoryEvent) {
  return queryEmbeddingTextV3(event.summary, { from: event.time.occurredFrom, to: event.time.occurredTo, timezone: event.time.timezone, originalText: event.time.originalTimeText });
}
export function cosine(a: number[], b: number[]) {
  let dot=0,na=0,nb=0;
  for (let i=0;i<a.length;i++){dot+=a[i]*b[i];na+=a[i]*a[i];nb+=b[i]*b[i];}
  return na&&nb ? dot/Math.sqrt(na*nb) : 0;
}
export interface EventReadiness { eligible:number; ready:number; missing:number; stale:number; legacyNarrative:number; failed:number }
// An Event is retrievable while at least one edge-evidence OR V5 membership source is live.
const LIVE = `(EXISTS (SELECT 1 FROM graph_event_fact_evidence m JOIN document_sources d ON d.ns=m.ns AND d.id=m.source_id AND d.version=m.source_version
  WHERE m.ns=ev.ns AND m.event_id=ev.event_id AND NOT d.deleted)
  OR EXISTS (SELECT 1 FROM graph_event_memberships gm JOIN document_sources d ON d.ns=gm.ns AND d.id=gm.source_id AND d.version=gm.source_version
  WHERE gm.ns=ev.ns AND gm.event_id=ev.event_id AND NOT d.deleted))`;

/** Replaceable Event summary vectors; reuses the Graph embedding client, fingerprint and budgets. */
export class EventVectorIndex {
  readonly metrics = {indexed:0,failures:0,queries:0};
  constructor(readonly store: V2RetrievalStore, readonly encoder: Encoder, readonly budgets: EmbeddingBudgetValues = EmbeddingBudgets.parse({})) {}
  get key(): string {
    return JSON.stringify([this.encoder.fingerprint ?? JSON.stringify([this.encoder.model,this.encoder.dimension,this.encoder.version]),"event-summary-v1"]);
  }
  /** Events whose vector is missing, stale or from another dimension. Idempotent; safe to rerun. */
  async pending(ns: Namespace, signal: AbortSignal, source?: {id:string;version:number}) {
    const pending: {event:MemoryEvent;text:string}[] = [];
    let cursor = "";
    // Keyset pages retain a bounded scan and vector batch without starving later Events.
    for (;;) {
      signal.throwIfAborted();
      const rows = await this.store.connection(db => db.rows(`SELECT ev.event_id,ev.data,v.content_hash,v.dimension FROM graph_events ev
        LEFT JOIN graph_event_embeddings v ON v.ns=ev.ns AND v.event_id=ev.event_id AND v.model=$2
        WHERE ev.ns=$1 AND ${LIVE} AND (CAST($3 AS TEXT) IS NULL
          OR EXISTS (SELECT 1 FROM graph_event_fact_evidence s
            WHERE s.ns=ev.ns AND s.event_id=ev.event_id AND CAST(s.source_id AS TEXT)=CAST($3 AS TEXT) AND s.source_version=$4)
          OR EXISTS (SELECT 1 FROM graph_event_memberships gm
            WHERE gm.ns=ev.ns AND gm.event_id=ev.event_id AND CAST(gm.source_id AS TEXT)=CAST($5 AS TEXT) AND gm.source_version=$6))
        AND ev.event_id>$7 ORDER BY ev.event_id LIMIT 4096`, [namespaceKey(ns),this.key,source?.id ?? null,source?.version ?? null,source?.id ?? null,source?.version ?? null,cursor]));
      for (const row of rows) {
        signal.throwIfAborted();
        const event = EventSchema.parse(decode(row.data)), text = eventEmbeddingText(event);
        if (row.dimension === this.encoder.dimension && row.content_hash === digest(text)) continue;
        pending.push({event,text});
        if (pending.length === 32) return pending;
      }
      if (rows.length < 4096) break;
      cursor = String(rows.at(-1)!.event_id);
    }
    return pending;
  }
  async update(ns: Namespace, signal: AbortSignal) {
    signal.throwIfAborted();
    const pending = (await this.pending(ns,signal)).slice(0,32);
    if (!pending.length) return 0;
    try {
      const vectors = await boundedEmbedding(this.encoder,pending.map(p=>p.text),signal,this.budgets.ingestDeadlineMs,"ingest");
      if (vectors.length !== pending.length || vectors.some(v => !validVector(v,this.encoder.dimension))) throw new Error("Invalid event vectors");
      const key = namespaceKey(ns);
      for (let i=0;i<pending.length;i++) {
        signal.throwIfAborted();
        // Recheck liveness after the remote encoder; revoked events never receive an index row.
        await this.store.connection(db => db.rows(`INSERT INTO graph_event_embeddings (ns,event_id,model,dimension,vector,content_hash,indexed_at)
          SELECT $1,$2,$3,$4,$5,$6,$7 WHERE EXISTS (SELECT 1 FROM graph_event_fact_evidence m JOIN document_sources d
          ON d.ns=m.ns AND d.id=m.source_id AND d.version=m.source_version WHERE m.ns=$8 AND m.event_id=$9 AND NOT d.deleted)
          OR EXISTS (SELECT 1 FROM graph_event_memberships gm JOIN document_sources d
          ON d.ns=gm.ns AND d.id=gm.source_id AND d.version=gm.source_version WHERE gm.ns=$10 AND gm.event_id=$11 AND NOT d.deleted)
          ON CONFLICT (ns,event_id,model) DO UPDATE SET vector=excluded.vector,dimension=excluded.dimension,content_hash=excluded.content_hash,indexed_at=excluded.indexed_at`,
          [key,pending[i].event.eventId,this.key,this.encoder.dimension,JSON.stringify(vectors[i]),digest(pending[i].text),new Date().toISOString(),key,pending[i].event.eventId,key,pending[i].event.eventId]));
        this.metrics.indexed++;
      }
      return pending.length;
    } catch { this.metrics.failures++; signal.throwIfAborted(); return 0; }
  }
  async readiness(ns: Namespace): Promise<EventReadiness> {
    const out: EventReadiness = {eligible:0,ready:0,missing:0,stale:0,legacyNarrative:0,failed:this.metrics.failures};
    let cursor = "";
    for (;;) {
      const rows = await this.store.connection(db => db.rows(`SELECT ev.event_id,ev.data,v.content_hash,v.dimension FROM graph_events ev
        LEFT JOIN graph_event_embeddings v ON v.ns=ev.ns AND v.event_id=ev.event_id AND v.model=$2
        WHERE ev.ns=$1 AND ${LIVE} AND ev.event_id>$3 ORDER BY ev.event_id LIMIT 4096`, [namespaceKey(ns),this.key,cursor]));
      out.eligible += rows.length;
      for (const row of rows) {
        const event = EventSchema.parse(decode(row.data));
        // A zero-fact V6 observation is fully supported, not historical/unknown data.
        if (row.content_hash == null) out.missing++;
        else if (row.dimension !== this.encoder.dimension || row.content_hash !== digest(eventEmbeddingText(event))) out.stale++;
        else out.ready++;
      }
      if (rows.length < 4096) break;
      cursor = String(rows.at(-1)!.event_id);
    }
    return out;
  }
  async encode(texts: string[], signal: AbortSignal): Promise<number[][]> {
    if (!texts.length) return [];
    this.metrics.queries++;
    const vectors = await boundedEmbedding(this.encoder,texts,signal,this.budgets.retrieveDeadlineMs,"retrieve");
    if (vectors.length !== texts.length || vectors.some(v => !validVector(v,this.encoder.dimension))) throw new Error("Invalid query vectors");
    return vectors;
  }
  /** Vectors of a bounded, already scoped Event set; stale or foreign-space rows are never compared. */
  async vectors(ns: Namespace, events: MemoryEvent[]): Promise<Map<string,number[]>> {
    const out = new Map<string,number[]>();
    for (let i=0;i<events.length;i+=64) {
      const batch = events.slice(i,i+64), byId = new Map(batch.map(e=>[e.eventId,e]));
      const rows = await this.store.connection(db => db.rows(`SELECT event_id,vector,content_hash,dimension FROM graph_event_embeddings
        WHERE ns=$1 AND model=$2 AND event_id IN (${batch.map((_,j)=>`$${j+3}`).join(",")})`,[namespaceKey(ns),this.key,...batch.map(e=>e.eventId)]));
      for (const row of rows) {
        const event = byId.get(String(row.event_id)), vector = decode(row.vector);
        if (!event || row.dimension !== this.encoder.dimension || row.content_hash !== digest(eventEmbeddingText(event)) || !validVector(vector,this.encoder.dimension)) continue;
        out.set(event.eventId,vector);
      }
    }
    return out;
  }
}
