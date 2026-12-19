import type { Namespace } from "./types";
import { WikiStore, namespaceKey } from "./wiki-store";
import type { V2RetrievalStore } from "./graph-retrieval-store";
import { postgresGraphConnection } from "./graph-store";
import { buildCanonicalKnowledge, knowledgeSnapshot, snapshotFingerprint, runKnowledgeSteps, runKnowledgeStepsSqlite, saveKnowledge, type Steps, type KnowledgeSnapshot } from "./canonical-wiki-knowledge";
import { renderCanonicalWiki, sourceProvenance } from "./wiki-renderer";

/** Called inside source update/revoke/withdraw transactions, before any redirect split. */
export function* invalidateSourceKnowledge(ns: string, sourceId: string, sqlite: boolean): Steps<string[]> {
  const subjects = yield {sql:`SELECT subject_id FROM graph_subject_aliases WHERE ns=$1 AND source_id=$2 UNION SELECT subject_id FROM graph_subject_attribute_evidence WHERE ns=$3 AND source_id=$4 UNION SELECT subject_id FROM graph_subject_state_evidence WHERE ns=$5 AND source_id=$6`,args:[ns,sourceId,ns,sourceId,ns,sourceId]};
  const ids = new Set(subjects.map(r => String(r.subject_id)));
  const projections = yield {sql:`SELECT canonical_subject_id,data FROM graph_canonical_wiki_knowledge WHERE ns=$1`,args:[ns]};
  for (const row of projections) {
    const data = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
    if (!(data.memberIds as string[]).some(id => ids.has(id))) continue;
    for (const id of data.memberIds) ids.add(id);
    ids.add(String(row.canonical_subject_id));
  }
  for (const id of [...ids].sort()) {
    yield {sql:`DELETE FROM graph_canonical_wiki_knowledge WHERE ns=$1 AND canonical_subject_id=$2`,args:[ns,id]};
    yield {sql:`DELETE FROM ${sqlite ? "pages" : "graph_pages"} WHERE ns=$1 AND page=(SELECT wiki_page_id FROM graph_subjects WHERE ns=$2 AND subject_id=$3)`,args:[ns,ns,id]};
  }
  return [...ids].sort();
}

export async function validateKnowledgeSnapshot(store: V2RetrievalStore, ns: Namespace, s: KnowledgeSnapshot) {
  const sources = new Map<string, Awaited<ReturnType<V2RetrievalStore["source"]>>>();
  for (const i of s.identities) {
    const key = `${i.sourceId}:${i.version}`;
    if (sources.has(key)) continue;
    const raw = await store.source(ns,i.sourceId,i.version);
    if (raw.hash !== i.hash || !await store.allowed(ns,raw)) throw new Error("Unauthorized identity dependency");
    sources.set(key,raw);
  }
  for (const a of [...s.attributes,...s.states]) {
    const e = a.evidence,key = `${e.sourceId}:${e.sourceVersion}`;
    const raw = sources.get(key) ?? await store.source(ns,e.sourceId,e.sourceVersion);
    const {digest} = await import("./wiki-store");
    if (!await store.allowed(ns,raw) || digest(e.quote) !== e.quoteHash || raw.content.slice(e.position,e.position+e.quote.length) !== e.quote) throw new Error("Invalid canonical evidence");
    sources.set(key,raw);
  }
  return sources;
}

/** Bounded, idempotent maintenance writer, shared by repair and one-time backfill. No LLM calls. */
export async function repairCanonicalKnowledge(store: V2RetrievalStore, ns: Namespace, options: {apply?:boolean; after?:string; limit?:number; subjectIds?:string[]} = {}) {
  const nsKey = namespaceKey(ns),sqlite = !!store.local,limit = Math.max(1,Math.min(options.limit ?? 128,512));
  const rows = options.subjectIds ? [...new Set(options.subjectIds)].sort().map(subject_id => ({subject_id})) : await store.connection(db => db.rows(`SELECT s.subject_id FROM graph_subjects s WHERE s.ns=$1 AND s.subject_id>$2 AND NOT EXISTS (SELECT 1 FROM graph_subject_redirects r WHERE r.ns=s.ns AND r.subject_id=s.subject_id AND active=${sqlite ? 1 : "true"}) ORDER BY s.subject_id LIMIT $3`,[nsKey,options.after ?? "",limit+1]));
  const redirected = await store.connection(db => db.rows(`SELECT count(*) AS n FROM graph_canonical_wiki_knowledge k JOIN graph_subject_redirects r ON r.ns=k.ns AND r.subject_id=k.canonical_subject_id WHERE k.ns=$1 AND r.active=${sqlite ? 1 : "true"}`,[nsKey]));
  const redirectedPages = await store.connection(db => db.rows(`SELECT count(*) AS n FROM ${sqlite ? "pages" : "graph_pages"} p JOIN graph_subjects s ON s.ns=p.ns AND s.wiki_page_id=p.page JOIN graph_subject_redirects r ON r.ns=s.ns AND r.subject_id=s.subject_id WHERE p.ns=$1 AND r.active=${sqlite ? 1 : "true"}`,[nsKey]));
  const report = {scanned:0,eligible:0,valid:0,rebuilt:0,deterministic:0,failed:0,redirectedProjections:Number(redirected[0]?.n ?? 0),redirectedPages:Number(redirectedPages[0]?.n ?? 0),next:!options.subjectIds && rows.length>limit ? String(rows[limit-1].subject_id) : null,failures:[] as string[]};
  const seen = new Set<string>();
  for (const row of rows.slice(0,options.subjectIds ? rows.length : limit)) {
    const id = String(row.subject_id); report.scanned++;
    try {
      const s = await store.connection(db => runKnowledgeSteps(db,knowledgeSnapshot(nsKey,id,sqlite)));
      if (!s || seen.has(s.root.subjectId)) continue;
      seen.add(s.root.subjectId); report.eligible++;
      const {readCanonicalKnowledge} = await import("./canonical-wiki-knowledge");
      const live = await readCanonicalKnowledge(store,ns,id);
      const k = live?.knowledge ?? buildCanonicalKnowledge(s);
      const sources = await validateKnowledgeSnapshot(store,ns,s);
      const prov = [...new Map([...sources.values()].map(raw => { const p = sourceProvenance(raw,ns); return [JSON.stringify(p),p] as const; })).values()];
      const active = await store.wiki.active(nsKey,s.root.wikiPageId);
      const current = active ? {page:await store.wiki.read(active as never),revision:active.revision} : undefined;
      const rendered = renderCanonicalWiki(k,s.root,s.states,prov,current);
      if (live && !rendered && !report.redirectedProjections && !report.redirectedPages) { report.valid++; continue; }
      report.deterministic += live ? 0 : 1;
      if (!options.apply) continue;
      const commit = function*(): Steps<void> {
        const fresh = yield* knowledgeSnapshot(nsKey,id,sqlite);
        if (!fresh || snapshotFingerprint(fresh) !== snapshotFingerprint(s)) throw new Error("Repair CAS conflict");
        yield* saveKnowledge(nsKey,k);
        for (const member of k.memberIds.filter(m => m !== k.subjectId)) {
          yield {sql:`DELETE FROM graph_canonical_wiki_knowledge WHERE ns=$1 AND canonical_subject_id=$2`,args:[nsKey,member]};
          yield {sql:`DELETE FROM ${sqlite ? "pages" : "graph_pages"} WHERE ns=$1 AND page=(SELECT wiki_page_id FROM graph_subjects WHERE ns=$2 AND subject_id=$3)`,args:[nsKey,nsKey,member]};
        }
      };
      if (store.wiki instanceof WikiStore) {
        const wiki = store.wiki,callback = () => runKnowledgeStepsSqlite(wiki.db,commit());
        if (rendered) wiki.import(ns,[rendered],callback); else wiki.transaction(callback);
      } else {
        const callback = async (client: import("pg").PoolClient) => runKnowledgeSteps(postgresGraphConnection(client),commit());
        if (rendered) await store.wiki.import(ns,[rendered],callback); else await store.wiki.transaction(ns,callback);
      }
      report.rebuilt++;
    } catch { report.failed++; report.failures.push(id); }
  }
  return report;
}

/** Local mutations keep their synchronous API; invalidation precedes this separate atomic repair commit. */
export function repairCanonicalKnowledgeSqlite(wiki: WikiStore, queue: import("./ingest-queue").DocumentIngestor, ns: Namespace, subjectIds: string[]) {
  const nsKey = namespaceKey(ns),seen = new Set<string>();
  let failed = 0;
  for (const id of [...new Set(subjectIds)].sort()) {
    try {
      const s = runKnowledgeStepsSqlite(wiki.db,knowledgeSnapshot(nsKey,id,true));
      if (!s || seen.has(s.root.subjectId)) continue;
      seen.add(s.root.subjectId);
      const sources = new Map<string,import("./ingest-queue").RawSource>();
      for (const i of s.identities) {
        const raw = queue.source({ns:nsKey,source:i.sourceId,version:i.version} as import("./ingest-queue").Job);
        if (raw.hash !== i.hash || (ns.visibility === "bot_private" && raw.botId !== ns.botId)) throw new Error("Invalid identity dependency");
        sources.set(`${i.sourceId}:${i.version}`,raw);
      }
      for (const a of [...s.attributes,...s.states]) {
        const e = a.evidence;
        const raw = queue.source({ns:nsKey,source:e.sourceId,version:e.sourceVersion} as import("./ingest-queue").Job);
        if (raw.content.slice(e.position,e.position+e.quote.length) !== e.quote) throw new Error("Invalid canonical evidence");
        sources.set(`${e.sourceId}:${e.sourceVersion}`,raw);
      }
      const k = buildCanonicalKnowledge(s);
      const prov = [...new Map([...sources.values()].map(raw => {const p = sourceProvenance(raw,ns); return [JSON.stringify(p),p] as const;})).values()];
      const active = wiki.active(nsKey,k.wikiPageId),current = active ? {page:wiki.read(active),revision:active.revision} : undefined;
      const rendered = renderCanonicalWiki(k,s.root,s.states,prov,current);
      const commit = () => {
        const fresh = runKnowledgeStepsSqlite(wiki.db,knowledgeSnapshot(nsKey,id,true));
        if (!fresh || snapshotFingerprint(fresh) !== snapshotFingerprint(s)) throw new Error("Repair CAS conflict");
        runKnowledgeStepsSqlite(wiki.db,saveKnowledge(nsKey,k));
      };
      if (rendered) wiki.import(ns,[rendered],commit); else wiki.transaction(commit);
    } catch { failed++; }
  }
  if (failed) console.error(JSON.stringify({event:"canonical_knowledge_repair",failed,reason:"retry_maintenance_command"}));
  return {failed};
}
