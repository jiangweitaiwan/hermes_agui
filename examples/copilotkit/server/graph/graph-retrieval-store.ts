import { validateSpan } from "../llm/validation/evidence";
import { digest } from "./wiki-store";
import { WikiStore, namespaceKey } from "./wiki-store";
import { PostgresWikiStore } from "./postgres-wiki-store";
import { DocumentIngestor, type RawSource, type Job } from "./ingest-queue";
import { PostgresSourceStore } from "./postgres-source-store";
import { sqliteGraphConnection, postgresGraphConnection, type GraphConnection } from "./graph-store";
import { AttributeSchema, EdgeSchema, EventSchema, SubjectSchema, EvidenceSchema, type Attribute, type Evidence, type FactEdge, type MemoryEvent, type Subject } from "./graph-types";
import { WikiStateClaimSchema, type WikiStateClaim } from "./graph-types";
import { loadRedirectMap, membersOf, resolveCanonicalSubject, resolveFromMap } from "./canonical-store";
import type { Namespace } from "./types";
import { ProvenanceSchema, type Provenance } from "./provenance";

export const decode = (value: any) => typeof value === "string" ? JSON.parse(value) : value;
export interface ReadEdge { edge: FactEdge; sources: Provenance[]; from: Subject; to: Subject }
export interface ReadEvent {
  event: MemoryEvent;
  edges: ReadEdge[];
  participants?: Subject[];
  membershipEvidence?: Array<{ evidence: Evidence; source: Provenance }>;
}
export interface ReadAttribute { attribute: Attribute; source: Provenance }
export interface ReadState { state: WikiStateClaim; source: Provenance }
/** All callers supply a server-resolved namespace. No object download is needed for candidate discovery. */
export class V2RetrievalStore {
  readonly local?: DocumentIngestor;
  private readonly sourceCache = new Map<string,RawSource>();
  retained: (ns: Namespace, bot: string) => boolean = () => true;
  constructor(readonly wiki: WikiStore | PostgresWikiStore) {
    if (wiki instanceof WikiStore) this.local = new DocumentIngestor(wiki);
  }
  async connection<T>(action: (db: GraphConnection) => Promise<T>): Promise<T> {
    if (this.wiki instanceof WikiStore) return action(sqliteGraphConnection(this.wiki.db));
    const client = await this.wiki.pool.connect();
    try { return await action(postgresGraphConnection(client)); } finally { client.release(); }
  }
  async enabled(ns: Namespace) {
    return this.connection(async db => {
      const rows = await db.rows(
        `SELECT 1 FROM graph_subjects WHERE ns=$1 LIMIT 1`,
        [namespaceKey(ns)],
      );
      if (rows.length) return true;
      const evRows = await db.rows(`SELECT 1 FROM graph_events WHERE ns=$1 LIMIT 1`, [namespaceKey(ns)]);
      return evRows.length > 0;
    });
  }
  async resolveCanonical(ns: Namespace, subjectId: string): Promise<string> {
    return this.connection(db => resolveCanonicalSubject(db, namespaceKey(ns), subjectId, !!this.local));
  }
  async canonicalMembers(ns: Namespace, subjectId: string): Promise<{ canonicalId: string; memberIds: string[] }> {
    return this.connection(db => membersOf(db, namespaceKey(ns), subjectId, !!this.local));
  }
  async subjects(ns: Namespace, text: string, page?: string): Promise<Subject[]> {
    const normalized = text.normalize("NFKC").toLowerCase();
    return this.connection(async db => {
      const nsKey = namespaceKey(ns);
      const rows = await db.rows(`SELECT DISTINCT s.subject_id,s.data FROM graph_subjects s JOIN graph_subject_aliases a ON a.ns=s.ns AND a.subject_id=s.subject_id
        JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
        WHERE s.ns=$1 AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version) ${page ? "AND s.wiki_page_id=$2" : "AND (a.alias_normalized=$2 OR $3 LIKE '%' || a.alias_normalized || '%')"}
        ORDER BY s.subject_id LIMIT 65`, page ? [nsKey, page] : [nsKey, normalized, normalized]);
      if (rows.length > 64) throw new Error("Subject query budget exceeded");
      const redirects = await loadRedirectMap(db, nsKey, !!this.local);
      if (!redirects.size) return rows.map(r => SubjectSchema.parse(decode(r.data)));
      const seen = new Set<string>();
      const out: Subject[] = [];
      for (const r of rows) {
        const canonicalId = resolveFromMap(redirects, String(r.subject_id));
        if (seen.has(canonicalId)) continue;
        seen.add(canonicalId);
        if (canonicalId === String(r.subject_id)) {
          out.push(SubjectSchema.parse(decode(r.data)));
        } else {
          const rootRows = await db.rows(`SELECT data FROM graph_subjects WHERE ns=$1 AND subject_id=$2`, [nsKey, canonicalId]);
          if (rootRows.length) out.push(SubjectSchema.parse(decode(rootRows[0].data)));
        }
      }
      return out;
    });
  }
  async candidates(ns: Namespace, tokens: string[], subjects: string[], after = "", limit = 65, all = false): Promise<string[]> {
    return this.connection(async db => {
      const nsKey = namespaceKey(ns);
      const expandedSubjects: string[] = [];
      for (const sid of subjects) {
        const { memberIds } = await membersOf(db, nsKey, sid, !!this.local);
        for (const mid of memberIds) if (!expandedSubjects.includes(mid)) expandedSubjects.push(mid);
      }
      const args: unknown[] = [nsKey, after];
      const bind = (v: unknown) => { args.push(v); return `$${args.length}`; };
      const conditions: string[] = [];
      if (expandedSubjects.length) {
        const ids = expandedSubjects.map(bind).join(",");
        // Different placeholders are required by SQLite's anonymous-parameter adapter.
        const targets = expandedSubjects.map(bind).join(",");
        conditions.push(`f.from_subject_id IN (${ids}) OR f.to_subject_id IN (${targets})`);
      }
      if (tokens.length) conditions.push(`EXISTS (SELECT 1 FROM graph_fact_tokens t WHERE t.ns=f.ns AND t.edge_id=f.edge_id AND t.token IN (${tokens.map(bind).join(",")}))`);
      if (!conditions.length && !all) return [];
      return (await db.rows(`SELECT f.edge_id FROM graph_fact_edges f WHERE f.ns=$1 AND f.edge_id>$2
        ${all ? "" : `AND (${conditions.join(" OR ")})`} AND EXISTS (SELECT 1 FROM graph_fact_evidence e JOIN document_sources d
        ON d.ns=e.ns AND d.id=e.source_id AND d.version=e.source_version WHERE e.ns=f.ns AND e.edge_id=f.edge_id AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version))
        ORDER BY f.edge_id LIMIT ${bind(limit)}`, args)).map(r => String(r.edge_id));
    });
  }
  async lexical(ns:Namespace,tokens:string[]):Promise<string[]> {
    if (!tokens.length) return [];
    return this.connection(async db=>{
      const args:unknown[]=[namespaceKey(ns),...tokens];
      const rows=await db.rows(`SELECT t.edge_id,count(*) AS score FROM graph_fact_tokens t
        WHERE t.ns=$1 AND t.token IN (${tokens.map((_,i)=>`$${i+2}`).join(",")}) AND EXISTS
        (SELECT 1 FROM graph_fact_evidence e JOIN document_sources d ON d.ns=e.ns AND d.id=e.source_id AND d.version=e.source_version
         WHERE e.ns=t.ns AND e.edge_id=t.edge_id AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version))
        GROUP BY t.edge_id ORDER BY score DESC,t.edge_id LIMIT 64`,args);
      return rows.map(r=>String(r.edge_id));
    });
  }
  async related(ns: Namespace, edge: Pick<FactEdge,"factKind"|"stateSlotKey"|"eventId"|"relationType">, includeAssociations=false) {
    if (edge.relationType === "association" && !includeAssociations) return [];
    return this.connection(async db => {
      const rows = edge.eventId ? await db.rows("SELECT DISTINCT m.edge_id,f.data FROM graph_event_fact_evidence m JOIN graph_fact_edges f ON f.ns=m.ns AND f.edge_id=m.edge_id WHERE m.ns=$1 AND m.event_id=$2 ORDER BY m.edge_id LIMIT 129", [namespaceKey(ns), edge.eventId]) : [];
      if (rows.length > 128) throw new Error("Event/slot expansion budget exceeded");
      return rows.filter(r => includeAssociations || !r.data || decode(r.data).relationType !== "association").map(r => String(r.edge_id));
    });
  }
  async source(ns: Namespace, id: string, version: number): Promise<RawSource> {
    if (this.local) {
      const source=this.local.source({ns:namespaceKey(ns),source:id,version} as Job);
      if(!this.wiki.sourceValid(namespaceKey(ns),{kind:"document",botId:source.botId!,sourceId:id,version,hash:source.hash,title:source.title}))throw new Error("Source pending or superseded");
      if(this.local.latestSource(ns,id).version!==version)throw new Error("Source superseded");
      return source;
    }
    const key=`${namespaceKey(ns)}:${id}:${version}`,cached=this.sourceCache.get(key);
    if (cached) {
      const valid=await this.wiki.sourceValid(namespaceKey(ns),{kind:"document",botId:cached.botId!,sourceId:id,version,hash:cached.hash,title:cached.title});
      if (!valid) { this.sourceCache.delete(key);throw new Error("Source revoked"); }
      return cached;
    }
    const source=await new PostgresSourceStore(this.wiki as PostgresWikiStore).get(ns,id,version);
    if(!await this.wiki.sourceValid(namespaceKey(ns),{kind:"document",botId:source.botId!,sourceId:id,version,hash:source.hash,title:source.title}))throw new Error("Source pending or superseded");
    // Raw objects are immutable. Recheck source validity and ownership on every reuse, never cache ACL decisions.
    if (this.sourceCache.size>=32)this.sourceCache.delete(this.sourceCache.keys().next().value!);
    this.sourceCache.set(key,source);return source;
  }
  async allowed(ns: Namespace, source: RawSource) {
    const bot = source.botId;
    if (!bot || (ns.visibility === "bot_private" && bot !== ns.botId) || !this.retained(ns, bot) || !this.retained(ns, ns.botId)) return false;
    if (this.wiki instanceof PostgresWikiStore && this.wiki.readScope) {
      const owners = this.wiki.readScope(ns);
      const result = await this.wiki.pool.query(`SELECT id FROM hermes_agui_runtime.bot_registry WHERE id=ANY($1::text[]) AND principal=$2
        AND record->>'projectId'=$3 AND record->>'ownerId'=ANY($4::text[]) AND record->>'deletedAt' IS NULL AND record->>'status'='active'`,
        [[...new Set([bot, ns.botId])], ns.principal, ns.projectId, owners]);
      if (result.rowCount !== new Set([bot, ns.botId]).size) return false;
    }
    return true;
  }
  async read(ns: Namespace, id: string, eventId?:string): Promise<ReadEdge | undefined> {
    const record = await this.connection(async db => {
      const rows = await db.rows("SELECT data FROM graph_fact_edges WHERE ns=$1 AND edge_id=$2", [namespaceKey(ns), id]);
      if (!rows.length) return;
      const evidence = await db.rows(`SELECT e.data FROM graph_fact_evidence e JOIN document_sources d ON d.ns=e.ns AND d.id=e.source_id AND d.version=e.source_version
        WHERE e.ns=$1 AND e.edge_id=$2 AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version) ${eventId ? `AND EXISTS (SELECT 1 FROM graph_event_fact_evidence m
          WHERE m.ns=e.ns AND m.edge_id=e.edge_id AND m.source_id=e.source_id AND m.source_version=e.source_version AND m.quote_hash=e.quote_hash AND m.event_id=$3)` : ""}
        ORDER BY e.source_id,e.source_version,e.quote_hash LIMIT 97`, eventId ? [namespaceKey(ns),id,eventId]:[namespaceKey(ns),id]);
      if (evidence.length > 96) throw new Error("Edge evidence budget exceeded");
      if (!evidence.length) return;
      return EdgeSchema.parse({...decode(rows[0].data), ...(eventId?{eventId}:{}), evidence: evidence.map(e => EvidenceSchema.parse(decode(e.data)))});
    });
    if (!record || record.status === "retracted") return;
    if(!record.eventId||!record.factRef)return;
    const authorized=await this.authorizedEvent(ns,record.eventId);
    const fact=authorized?.event.facts.find(f=>f.factRef===record.factRef);
    if(!fact||fact.status==="retracted"||record.fromSubjectId!==fact.fromSubjectId||record.toSubjectId!==fact.toSubjectId||record.relation!==fact.relation||record.description!==fact.text||record.certainty!==fact.certainty||record.relationType!==fact.relationType||JSON.stringify(record.time)!==JSON.stringify(fact.time)||JSON.stringify(record.evidence.map(e=>e.evidenceId).sort())!==JSON.stringify([...fact.evidenceRefs].sort()))return;
    const sources: Provenance[] = [];
    for (const e of record.evidence) {
      const source = await this.source(ns, e.sourceId, e.sourceVersion);
      if (!await this.allowed(ns, source)) return;
      if (source.content.slice(e.position, e.position + e.quote.length) !== e.quote) throw new Error("Invalid edge evidence");
      sources.push(ProvenanceSchema.parse(source.provenance ?? {kind:"document", botId:source.botId, sourceId:source.id, version:source.version, hash:source.hash, title:source.title}));
    }
    const from = await this.subject(ns,record.fromSubjectId), to = await this.subject(ns,record.toSubjectId);
    if (!from || !to) return;
    const canonicalRecord = (from.subjectId !== record.fromSubjectId || to.subjectId !== record.toSubjectId)
      ? { ...record, fromSubjectId: from.subjectId, toSubjectId: to.subjectId }
      : record;
    return {edge:canonicalRecord, sources, from, to};
  }
  async subject(ns:Namespace,id:string):Promise<Subject|undefined> {
    const nsKey = namespaceKey(ns);
    const { canonicalId, memberIds, rootData } = await this.connection(async db => {
      const { canonicalId, memberIds } = await membersOf(db, nsKey, id, !!this.local);
      const rootRows = await db.rows(`SELECT data FROM graph_subjects WHERE ns=$1 AND subject_id=$2`, [nsKey, canonicalId]);
      return { canonicalId, memberIds, rootData: rootRows[0]?.data };
    });
    if (!rootData) return;
    const subject = SubjectSchema.parse(decode(rootData));
    const ph = memberIds.map((_, i) => `$${i + 2}`).join(",");
    const rows = await this.connection(db => db.rows(`SELECT a.alias_normalized,a.source_id,a.source_version FROM graph_subject_aliases a
      JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
      WHERE a.ns=$1 AND a.subject_id IN (${ph}) AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version) ORDER BY a.alias_normalized,a.source_id,a.source_version LIMIT 97`,
      [nsKey, ...memberIds]));
    // Choose a display name backed by a currently authorized alias; the original canonical name may have been revoked.
    const canonical = subject.canonicalName.normalize("NFKC").toLowerCase();
    let fallbackAlias: string | undefined;
    for (const row of rows.slice(0,96)) {
      let source:RawSource;
      try{source=await this.source(ns,String(row.source_id),Number(row.source_version));}catch{continue;}
      if (!await this.allowed(ns,source)) continue;
      if (canonical === row.alias_normalized) return { ...subject, subjectId: canonicalId, aliases: [] };
      if (!fallbackAlias) fallbackAlias = String(row.alias_normalized);
    }
    if (fallbackAlias) return { ...subject, subjectId: canonicalId, canonicalName: fallbackAlias, aliases: [] };
  }
  /** Bounded live subject+alias read for V4 KeywordMatcher; maps redirected aliases to their canonical root. */
  async subjectAliases(ns: Namespace, limit = 5000): Promise<{ rows: Array<{ subject: Subject; alias: string }>; truncated: boolean }> {
    const cap = Math.max(1, Math.min(limit, 20000));
    const nsKey = namespaceKey(ns);
    return this.connection(async db => {
      const rows = await db.rows(`SELECT DISTINCT s.subject_id,s.data,a.alias_normalized FROM graph_subjects s
        JOIN graph_subject_aliases a ON a.ns=s.ns AND a.subject_id=s.subject_id
        JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
        WHERE s.ns=$1 AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version) ORDER BY s.subject_id,a.alias_normalized LIMIT $2`, [nsKey, cap + 1]);
      const truncated = rows.length > cap;
      const redirects = await loadRedirectMap(db, nsKey, !!this.local);
      if (!redirects.size) {
        return {
          truncated,
          rows: rows.slice(0, cap).map(r => ({ subject: SubjectSchema.parse(decode(r.data)), alias: String(r.alias_normalized) })),
        };
      }
      const rootCache = new Map<string, Subject>();
      const out: Array<{ subject: Subject; alias: string }> = [];
      const seen = new Set<string>();
      for (const r of rows.slice(0, cap)) {
        const sid = String(r.subject_id);
        const alias = String(r.alias_normalized);
        const canonicalId = resolveFromMap(redirects, sid);
        const dedupKey = `${canonicalId}:${alias}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        let rootSubj = rootCache.get(canonicalId);
        if (!rootSubj) {
          if (canonicalId === sid) {
            rootSubj = SubjectSchema.parse(decode(r.data));
          } else {
            const rootRows = await db.rows(`SELECT data FROM graph_subjects WHERE ns=$1 AND subject_id=$2`, [nsKey, canonicalId]);
            if (!rootRows.length) continue;
            rootSubj = SubjectSchema.parse(decode(rootRows[0].data));
          }
          rootCache.set(canonicalId, rootSubj);
        }
        out.push({ subject: rootSubj, alias });
      }
      return { truncated, rows: out };
    });
  }
  /** Fail closed for the WHOLE event whenever any supporting source/evidence is unavailable. */
  private async authorizedEvent(ns:Namespace,eventId:string):Promise<{event:MemoryEvent;evidence:Array<{evidence:Evidence;source:Provenance}>}|undefined>{
    try{
      const raw=await this.connection(async db=>{
        const rows=await db.rows("SELECT data FROM graph_events WHERE ns=$1 AND event_id=$2",[namespaceKey(ns),eventId]);
        if(!rows.length)return;
        const refs=await db.rows("SELECT e.data FROM graph_event_evidence r JOIN graph_evidence e ON e.ns=r.ns AND e.evidence_id=r.evidence_id WHERE r.ns=$1 AND r.event_id=$2 ORDER BY e.evidence_id LIMIT 385",[namespaceKey(ns),eventId]);
        return {event:EventSchema.parse(decode(rows[0].data)),evidence:refs.map(e=>EvidenceSchema.parse(decode(e.data)))};
      });
      if(!raw||raw.evidence.length!==raw.event.evidenceRefs.length||raw.event.facts.some(f=>f.status==="retracted"))return;
      const found=new Set(raw.evidence.map(e=>e.evidenceId));
      if(raw.event.evidenceRefs.some(ref=>!found.has(ref))||raw.event.facts.some(f=>f.evidenceRefs.some(ref=>!found.has(ref))))return;
      const evidence=[];
      for(const e of raw.evidence){
        const source=await this.source(ns,e.sourceId,e.sourceVersion);
        if(!await this.allowed(ns,source)||digest(e.quote)!==e.quoteHash||validateSpan(source,e).verdict!=="accepted")return;
        if(source.evidence?.messages){const m=source.evidence.messages.find(m=>m.messageId===e.messageId);if(!m||e.attribution!==(m.role==="user"?"user_stated":"assistant_unverified"))return;}
        evidence.push({evidence:e,source:ProvenanceSchema.parse(source.provenance??{kind:"document",botId:source.botId,sourceId:source.id,version:source.version,hash:source.hash,title:source.title})});
      }
      // Source validity is checked again after asynchronous ACL/object reads.
      for(const e of raw.evidence){const source=await this.source(ns,e.sourceId,e.sourceVersion);if(!await this.allowed(ns,source))return;}
      return {event:raw.event,evidence};
    }catch{return;}
  }
  async relatedEvents(ns:Namespace,subjectId:string,limit=512):Promise<{events:MemoryEvent[];truncated:boolean}>{
    const cap=Math.max(1,Math.min(limit,4096)),nsKey=namespaceKey(ns);
    const candidates=await this.connection(async db=>{
      const {memberIds}=await membersOf(db,nsKey,subjectId,!!this.local);
      return db.rows(`SELECT DISTINCT event_id FROM graph_event_subjects WHERE ns=$1 AND subject_id IN (${memberIds.map((_,i)=>`$${i+2}`).join(",")}) ORDER BY event_id LIMIT $${memberIds.length+2}`,[nsKey,...memberIds,cap+1]);
    });
    const events:MemoryEvent[]=[];
    for(const row of candidates.slice(0,cap)){const live=await this.authorizedEvent(ns,String(row.event_id));if(live)events.push(live.event);}
    return {events,truncated:candidates.length>cap};
  }
  async readEvent(ns:Namespace,eventId:string):Promise<ReadEvent|undefined>{
    const live=await this.authorizedEvent(ns,eventId);if(!live)return;
    const rows=await this.connection(db=>db.rows("SELECT edge_id FROM graph_fact_edges WHERE ns=$1 AND event_id=$2 ORDER BY edge_id LIMIT 97",[namespaceKey(ns),eventId]));
    if(rows.length!==live.event.facts.length)return;
    const edges:ReadEdge[]=[];
    for(const row of rows){const read=await this.read(ns,String(row.edge_id),eventId);if(!read)return;if(read.from.subjectId!==read.to.subjectId)edges.push(read);}
    const participants=new Map<string,Subject>();
    for(const id of live.event.subjectIds){const subject=await this.subject(ns,id);if(!subject)return;participants.set(subject.subjectId,subject);}
    if(!await this.authorizedEvent(ns,eventId))return;
    return {event:live.event,edges,participants:[...participants.values()],membershipEvidence:live.evidence};
  }
  /** Read live, ACL-verified Wiki attributes for a canonical subject (across all merged member IDs). */
  async subjectAttributes(ns: Namespace, subjectId: string, limit = 128): Promise<ReadAttribute[]> {
    const nsKey = namespaceKey(ns);
    const rows = await this.connection(async db => {
      const { memberIds } = await membersOf(db, nsKey, subjectId, !!this.local);
      const ph = memberIds.map((_, i) => `$${i + 2}`).join(",");
      return db.rows(
        `SELECT a.data FROM graph_subject_attribute_evidence a
         JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
         WHERE a.ns=$1 AND a.subject_id IN (${ph}) AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version)
         ORDER BY a.attribute_id LIMIT $${memberIds.length + 2}`,
        [nsKey, ...memberIds, Math.max(1, Math.min(limit, 256))],
      );
    });
    const out: ReadAttribute[] = [];
    for (const r of rows) {
      const attr = AttributeSchema.parse(decode(r.data));
      const src = await this.source(ns, attr.evidence.sourceId, attr.evidence.sourceVersion);
      if (!await this.allowed(ns, src)) continue;
      if (src.content.slice(attr.evidence.position, attr.evidence.position + attr.evidence.quote.length) !== attr.evidence.quote) {
        throw new Error("Invalid attribute evidence");
      }
      const prov = ProvenanceSchema.parse(src.provenance ?? {
        kind: "document", botId: src.botId, sourceId: src.id, version: src.version, hash: src.hash, title: src.title,
      });
      out.push({ attribute: attr, source: prov });
    }
    return out;
  }
  /** Read live, ACL-verified Wiki state claims for a canonical subject (across all merged member IDs). */
  async subjectStates(ns: Namespace, subjectId: string, limit = 128): Promise<ReadState[]> {
    const nsKey = namespaceKey(ns);
    const rows = await this.connection(async db => {
      const { memberIds } = await membersOf(db, nsKey, subjectId, !!this.local);
      const ph = memberIds.map((_, i) => `$${i + 2}`).join(",");
      return db.rows(
        `SELECT s.data FROM graph_subject_state_evidence s
         JOIN document_sources d ON d.ns=s.ns AND d.id=s.source_id AND d.version=s.source_version
         WHERE s.ns=$1 AND s.subject_id IN (${ph}) AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version)
         ORDER BY s.property, s.scope, s.occurred_from, s.state_id LIMIT $${memberIds.length + 2}`,
        [nsKey, ...memberIds, Math.max(1, Math.min(limit, 256))],
      );
    });
    const out: ReadState[] = [];
    for (const r of rows) {
      const st = WikiStateClaimSchema.parse(decode(r.data));
      if (st.status === "retracted") continue;
      const src = await this.source(ns, st.evidence.sourceId, st.evidence.sourceVersion);
      if (!await this.allowed(ns, src)) continue;
      if (src.content.slice(st.evidence.position, st.evidence.position + st.evidence.quote.length) !== st.evidence.quote) {
        throw new Error("Invalid state evidence");
      }
      const prov = ProvenanceSchema.parse(src.provenance ?? {
        kind: "document", botId: src.botId, sourceId: src.id, version: src.version, hash: src.hash, title: src.title,
      });
      if(!out.some(x=>x.state.stateId===st.stateId))out.push({ state: st, source: prov });
    }
    return out;
  }
}
