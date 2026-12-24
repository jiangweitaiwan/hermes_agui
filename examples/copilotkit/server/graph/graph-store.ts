import { validateIntegrity } from "../llm/validation/integrity";
import { requireAccepted } from "../llm/validation/pipeline";
import { knowledgeSnapshot, buildCanonicalKnowledge, saveKnowledge, knowledgeDigest } from "./canonical-wiki-knowledge";
import type { PoolClient } from "pg";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  GraphDataSchema,
  EdgeSchema,
  WikiStateClaimSchema,
  type GraphPublication,
  type Subject,
  type Attribute,
  type FactEdge,
} from "./graph-types";
export interface GraphConnection {
  rows(sql: string, args?: unknown[]): Promise<Record<string, any>[]>;
}
export function sqliteGraphConnection(db: DatabaseSync): GraphConnection {
  return { async rows(sql, args = []) {
    const ordered:SQLInputValue[]=[];
    const statement = db.prepare(sql.replace(/\$(\d+)/g, (_,n) => {ordered.push(args[Number(n)-1] as SQLInputValue);return "?";}));
    if (/^SELECT/i.test(sql)) return statement.all(...ordered);
    statement.run(...ordered); return [];
  } };
}
export function postgresGraphConnection(client: PoolClient): GraphConnection {
  return { async rows(sql, args = []) { return (await client.query(sql.replace(/\bgraph_\w+/g, name => `hermes_agui_runtime.${name}`).replace(/document_sources/g, "hermes_agui_runtime.graph_sources"), args)).rows; } };
}
export async function readSubjects(db: GraphConnection, ns: string): Promise<Subject[]> {
  const rows = await db.rows(`SELECT s.data FROM graph_subjects s WHERE s.ns=$1 AND EXISTS (SELECT 1 FROM graph_subject_aliases a
    JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
    WHERE a.ns=s.ns AND a.subject_id=s.subject_id AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version)) ORDER BY s.subject_id LIMIT 1001`, [ns]);
  if (rows.length > 1000) throw new Error("Subject matching budget; narrow namespace required");
  const aliases = await db.rows(`SELECT DISTINCT a.subject_id,a.alias_normalized FROM graph_subject_aliases a
    JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
    WHERE a.ns=$1 AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version) ORDER BY a.subject_id,a.alias_normalized LIMIT 20001`,[ns]);
  if (aliases.length > 20000) throw new Error("Alias matching budget");
  return rows.map(r => { const s:Subject = typeof r.data === "string" ? JSON.parse(r.data) : r.data;
    return {...s,aliases:aliases.filter(a=>a.subject_id===s.subjectId).map(a=>String(a.alias_normalized))}; });
}
export async function readAttributes(db: GraphConnection, ns: string, page: string): Promise<Attribute[]> {
  const rows = await db.rows(`SELECT a.data FROM graph_subject_attribute_evidence a
    JOIN graph_subjects s ON s.ns=a.ns AND s.subject_id=a.subject_id
    JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
    WHERE a.ns=$1 AND s.wiki_page_id=$2 AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version) ORDER BY a.attribute_id LIMIT 1001`, [ns, page]);
  if (rows.length > 1000) throw new Error("Attribute budget");
  return rows.map(r => typeof r.data === "string" ? JSON.parse(r.data) : r.data);
}
/** Bounded storage inspection for acceptance tests. */
export async function activeEdges(db: GraphConnection, ns: string, subjectId: string): Promise<FactEdge[]> {
  const rows = await db.rows(`SELECT f.data,e.data AS evidence FROM graph_fact_edges f JOIN graph_fact_evidence e ON e.ns=f.ns AND e.edge_id=f.edge_id
    JOIN document_sources s ON s.ns=e.ns AND s.id=e.source_id AND s.version=e.source_version
    WHERE f.ns=$1 AND (f.from_subject_id=$2 OR f.to_subject_id=$3) AND NOT s.deleted ORDER BY f.edge_id LIMIT 200`, [ns,subjectId,subjectId]);
  const edges = new Map<string, FactEdge>();
  for (const row of rows) {
    const record = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
    const evidence = typeof row.evidence === "string" ? JSON.parse(row.evidence) : row.evidence;
    if (record.status === "retracted") continue;
    const edge = edges.get(record.edgeId) ?? { ...record, evidence: [] };
    edge.evidence.push(evidence); edges.set(edge.edgeId, edge);
  }
  return [...edges.values()].map(e=>EdgeSchema.parse(e));
}

import type { RawSource } from "./ingest-queue";
import { digest } from "./wiki-store";
import { terms } from "./markdown";

function* lexicalStatements(ns: string, edge: FactEdge): Generator<{ sql: string; args: unknown[] }, void, Record<string, any>[]> {
  for (const token of terms(`${edge.description} ${edge.relation}`)) {
    yield { sql: "INSERT INTO graph_fact_tokens VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", args: [ns, edge.edgeId, token] };
  }
}

/**
 * Atomic V6 graph persistence + Dreaming job outbox registration.
 * Must run inside the same transaction as Wiki page publication and ingest job completion.
 */
function* graphStatements(
  ns: string,
  input: GraphPublication,
  source: RawSource,
  sqlite: boolean,
): Generator<{ sql: string; args: unknown[] }, void, Record<string, any>[]> {
  const data = GraphDataSchema.parse({
    subjects: input.subjects,
    events: input.events,
    edges: input.edges,
    attributes: input.attributes,
  });
  const states=(input.states??[]).map(s=>WikiStateClaimSchema.parse(s));
  const memberships=input.memberships??[];
  requireAccepted(validateIntegrity(input,source));
  const now = new Date().toISOString();

  // 1. Subjects (parent-first topological insert) + Aliases
  const remaining = [...data.subjects];
  const inserted = new Set<string>();
  while (remaining.length) {
    const index = remaining.findIndex(
      s => !s.parentSubjectId || inserted.has(s.parentSubjectId) || !remaining.some(p => p.subjectId === s.parentSubjectId),
    );
    if (index < 0) throw new Error("Subject parent cycle");
    const s = remaining.splice(index, 1)[0];
    const old = yield { sql: "SELECT data FROM graph_subjects WHERE ns=$1 AND subject_id=$2", args: [ns, s.subjectId] };
    if (old[0]) {
      const prior: Subject = typeof old[0].data === "string" ? JSON.parse(old[0].data) : old[0].data;
      if (prior.identityKey !== s.identityKey || prior.wikiPageId !== s.wikiPageId || prior.sectionKey !== s.sectionKey) {
        throw new Error("Subject identity conflict");
      }
    }
    yield {
      sql: `INSERT INTO graph_subjects VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
      args: [ns, s.subjectId, s.identityKey, s.wikiPageId, s.parentSubjectId ?? null, s.sectionKey, JSON.stringify(s), s.canonicalName, s.type, now, now],
    };
    for (const alias of [s.canonicalName, ...s.aliases]) {
      yield {
        sql: `INSERT INTO graph_subject_aliases VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        args: [ns, s.subjectId, alias.normalize("NFKC").toLowerCase(), source.id, source.version],
      };
    }
    inserted.add(s.subjectId);
  }

  for(const e of input.evidence)yield {sql:"INSERT INTO graph_evidence VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING",args:[ns,e.evidenceId,e.sourceId,e.sourceVersion,e.messageId??null,e.position,e.quoteHash,JSON.stringify(e)]};
  for(const event of data.events){
    yield {sql:"INSERT INTO graph_events VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",args:[ns,event.eventId,JSON.stringify(event)]};
    for(const ref of event.evidenceRefs)yield {sql:"INSERT INTO graph_event_evidence VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",args:[ns,event.eventId,ref]};
  }
  for(const m of memberships)yield {sql:"INSERT INTO graph_event_subjects VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",args:[ns,m.eventId,m.subjectId]};
  for(const edge of data.edges){
    const {evidence:_,factKind:__,stateSlotKey:___,relationLabel:____,...projection}=edge;
    yield {sql:"INSERT INTO graph_fact_edges VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING",args:[ns,edge.edgeId,edge.eventId,edge.factRef,edge.fromSubjectId,edge.toSubjectId,edge.relation,edge.time.occurredFrom??null,edge.semanticHash,JSON.stringify(projection)]};
    yield* lexicalStatements(ns,edge);
  }
  for(const a of data.attributes){
    const {evidence:_,...claim}=a;
    yield {sql:"INSERT INTO graph_attribute_claims VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",args:[ns,a.attributeId,a.subjectId,JSON.stringify(claim)]};
    for(const ref of a.evidenceRefs!)yield {sql:"INSERT INTO graph_claim_evidence VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",args:[ns,a.attributeId,ref]};
  }
  for(const st of states){
    const {evidence:_,...claim}=st;
    yield {sql:"INSERT INTO graph_state_claims VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING",args:[ns,st.stateId,st.subjectId,st.eventId,st.property,st.scope??"",st.time.occurredFrom??null,JSON.stringify(claim)]};
    for(const ref of st.evidenceRefs!)yield {sql:"INSERT INTO graph_claim_evidence VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",args:[ns,st.stateId,ref]};
  }

  // The same publication transaction initializes the authoritative projection.
  for (const s of data.subjects) {
    const snapshot = yield* knowledgeSnapshot(ns, s.subjectId, sqlite);
    if (snapshot) {
      const built = buildCanonicalKnowledge(snapshot);
      const supplied = input.knowledge?.find(k => k.subjectId === s.subjectId);
      if (supplied && knowledgeDigest(supplied) !== knowledgeDigest(built)) throw new Error("Publication canonical knowledge conflict");
      yield* saveKnowledge(ns, built);
    }
  }

  // 7. Outbox: enqueue Dreaming jobs for newly published Subjects (idempotent by job_key)
  for (const s of data.subjects) {
    const revTag = `${source.id}:${source.version}`;
    const jobKey = `dream:${s.subjectId}:${revTag}`;
    yield {
      sql: `INSERT INTO graph_dreaming_jobs (ns,job_key,subject_id,revision,status,attempts,lease_token,lease_until,next_attempt_at,last_error,created_at,updated_at)
        VALUES ($1,$2,$3,$4,'pending',0,NULL,NULL,$5,NULL,$6,$7) ON CONFLICT (ns,job_key) DO NOTHING`,
      args: [ns, jobKey, s.subjectId, revTag, now, now, now],
    };
  }
}

export async function writeGraph(db: GraphConnection, ns: string, input: GraphPublication, source: RawSource) {
  const steps = graphStatements(ns, input, source, false);
  let step = steps.next();
  while (!step.done) step = steps.next(await db.rows(step.value.sql, step.value.args));
}

export function writeGraphSqlite(db: DatabaseSync, ns: string, input: GraphPublication, source: RawSource) {
  const steps = graphStatements(ns, input, source, true);
  let step = steps.next();
  while (!step.done) {
    const { sql, args } = step.value;
    const statement = db.prepare(sql.replace(/\$\d+/g, "?"));
    const rows = /^SELECT/i.test(sql) ? statement.all(...(args as SQLInputValue[])) : (statement.run(...(args as SQLInputValue[])), []);
    step = steps.next(rows);
  }
}
