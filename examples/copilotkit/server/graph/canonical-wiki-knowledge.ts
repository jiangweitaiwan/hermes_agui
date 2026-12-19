import { z } from "zod";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { AttributeSchema, SubjectSchema, WikiStateClaimSchema, type Attribute, type Subject, type WikiStateClaim } from "./graph-types";
import type { GraphConnection } from "./graph-store";
import { digest, namespaceKey } from "./wiki-store";
import type { Namespace } from "./types";
import type { V2RetrievalStore } from "./graph-retrieval-store";
import type { ValidatedRewrite } from "./dreaming-rewriter";

const strings = z.array(z.string().min(1)).max(4096);
export const CanonicalAttributeSchema = z.object({
  attributeRef: z.string().min(1), kind: AttributeSchema.shape.kind, text: z.string().min(1), claimRefs: strings.min(1),
}).strict();
export const CanonicalWikiKnowledgeSchema = z.object({
  subjectId: z.string().min(1), wikiPageId: z.string().min(1), revision: z.string().length(64),
  memberIds: strings.min(1), evidenceFingerprint: z.string().length(64), canonicalName: z.string().min(1),
  type: SubjectSchema.shape.type, identity: z.string().optional(), aliases: strings,
  summary: z.string().optional(), summaryEvidenceRefs: strings, attributes: z.array(CanonicalAttributeSchema).max(4096), stateRefs: strings,
}).strict();
export type CanonicalWikiKnowledge = z.infer<typeof CanonicalWikiKnowledgeSchema>;
export interface KnowledgeSnapshot {
  ns: string; root: Subject; memberIds: string[];
  identities: Array<{ subjectId: string; alias: string; sourceId: string; version: number; hash: string; identity?: string }>;
  attributes: Attribute[]; states: WikiStateClaim[];
}
export interface Statement { sql: string; args: unknown[] }
export type Steps<T> = Generator<Statement, T, Record<string, any>[]>;
const decode = (x: any) => typeof x === "string" ? JSON.parse(x) : x;
const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
const sorted = (a: string[]) => [...new Set(a)].sort();
export async function runKnowledgeSteps<T>(db: GraphConnection, steps: Steps<T>): Promise<T> {
  let step = steps.next();
  while (!step.done) step = steps.next(await db.rows(step.value.sql, step.value.args));
  return step.value;
}
export function runKnowledgeStepsSqlite<T>(db: DatabaseSync, steps: Steps<T>): T {
  let step = steps.next();
  while (!step.done) {
    const ordered: SQLInputValue[] = [];
    const {sql,args} = step.value;
    const stmt = db.prepare(sql.replace(/\$(\d+)/g, (_, n) => { ordered.push(args[Number(n)-1] as SQLInputValue); return "?"; }));
    const rows = /^SELECT/i.test(sql) ? stmt.all(...ordered) : (stmt.run(...ordered), []);
    step = steps.next(rows);
  }
  return step.value;
}
/** Complete bounded snapshot. Overflow rejects writes instead of silently losing claims. */
export function* knowledgeSnapshot(ns: string, subjectId: string, sqlite: boolean, extraMembers: string[] = []): Steps<KnowledgeSnapshot | undefined> {
  const redirects = yield { sql: `SELECT subject_id,canonical_subject_id FROM graph_subject_redirects WHERE ns=$1 AND active=${sqlite ? 1 : "true"} ORDER BY subject_id LIMIT 20001`, args: [ns] };
  if (redirects.length > 20000) throw new Error("Canonical namespace redirect budget exceeded");
  const map = new Map(redirects.map(r => [String(r.subject_id), String(r.canonical_subject_id)]));
  const resolve = (id: string) => { const seen = new Set<string>(); while (map.has(id)) { if (seen.has(id)) throw new Error("Canonical redirect cycle"); seen.add(id); id = map.get(id)!; } return id; };
  const rootId = resolve(subjectId);
  const roots = sorted([rootId, ...extraMembers.map(resolve)]);
  const memberIds = sorted([...roots, ...redirects.filter(r => roots.includes(resolve(String(r.subject_id)))).map(r => String(r.subject_id))]);
  if (memberIds.length > 4096) throw new Error("Canonical member budget exceeded");
  const ph = memberIds.map((_, i) => `$${i+2}`).join(",");
  const args = [ns, ...memberIds];
  const subjects = yield { sql: `SELECT subject_id,data FROM graph_subjects WHERE ns=$1 AND subject_id IN (${ph}) ORDER BY subject_id`, args };
  const byId = new Map(subjects.map(r => [String(r.subject_id), SubjectSchema.parse(decode(r.data))]));
  const root = byId.get(rootId);
  if (!root) return;
  const live = `AND NOT d.deleted AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=d.ns AND newer.id=d.id AND newer.version>d.version)`;
  const aliases = yield { sql: `SELECT a.subject_id,a.alias_normalized,a.source_id,a.source_version,d.hash FROM graph_subject_aliases a JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version WHERE a.ns=$1 AND a.subject_id IN (${ph}) ${live} ORDER BY a.subject_id,a.alias_normalized,a.source_id,a.source_version LIMIT 4097`, args };
  if (aliases.length > 4096) throw new Error("Canonical alias budget exceeded");
  if (!aliases.length) return;
  const attrs = yield { sql: `SELECT a.data FROM graph_subject_attribute_evidence a JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version WHERE a.ns=$1 AND a.subject_id IN (${ph}) ${live} ORDER BY a.attribute_id,a.source_id,a.source_version LIMIT 4097`, args };
  const states = yield { sql: `SELECT a.data FROM graph_subject_state_evidence a JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version WHERE a.ns=$1 AND a.subject_id IN (${ph}) ${live} ORDER BY a.state_id,a.source_id,a.source_version,a.quote_hash LIMIT 4097`, args };
  if (attrs.length > 4096 || states.length > 4096) throw new Error("Canonical evidence budget exceeded");
  const snapshot: KnowledgeSnapshot = { ns, root, memberIds, identities: aliases.map(a => ({ subjectId: String(a.subject_id), alias: String(a.alias_normalized), sourceId: String(a.source_id), version: Number(a.source_version), hash: String(a.hash), ...(byId.get(String(a.subject_id))?.identity ? { identity: byId.get(String(a.subject_id))!.identity } : {}) })), attributes: attrs.map(r => AttributeSchema.parse(decode(r.data))), states: states.map(r => WikiStateClaimSchema.parse(decode(r.data))).filter(s => s.status !== "retracted") };
  const sourceKeys = new Set([...snapshot.identities.map(i => `${i.sourceId}:${i.version}`),...[...snapshot.attributes,...snapshot.states].map(a => `${a.evidence.sourceId}:${a.evidence.sourceVersion}`)]);
  if (sourceKeys.size > 20 || Buffer.byteLength(JSON.stringify(snapshot)) > 262144) throw new Error("Canonical snapshot source/byte budget exceeded");
  return snapshot;
}
export function knowledgeDigest(value: unknown): string {
  const stable = (v: any): any => Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k,stable(v[k])])) : v;
  return digest(JSON.stringify(stable(value)));
}
export function snapshotFingerprint(s: KnowledgeSnapshot) { return knowledgeDigest({...s,states:s.states.map(({recordedAt:_,...state}) => state)}); }
export function buildCanonicalKnowledge(s: KnowledgeSnapshot, rewrite?: ValidatedRewrite): CanonicalWikiKnowledge {
  const allowed = new Set(s.identities.map(i => normalize(i.alias)));
  // Original display spelling is safe only while its source-backed alias is live.
  const canonicalName = rewrite?.canonicalName ?? (allowed.has(normalize(s.root.canonicalName)) ? s.root.canonicalName : s.identities[0].alias);
  if (!allowed.has(normalize(canonicalName)) || rewrite?.aliases.some(a => !allowed.has(normalize(a)))) throw new Error("Unsupported canonical identity");
  const groups = new Map<string, Attribute[]>();
  for (const a of s.attributes) { const key = `${a.kind}:${normalize(a.text)}`; groups.set(key, [...(groups.get(key) ?? []), a]); }
  const sections = rewrite ? rewrite.output.attributeSections.map(section => {
    const refs = new Set(section.claimRefs);
    if (section.claimRefs.some(ref => !s.attributes.some(a => a.attributeId === ref))) throw new Error("Unknown canonical claim reference");
    return { kind: section.kind, text: section.text, claimRefs: sorted([...groups.values()].filter(g => g.some(a => refs.has(a.attributeId))).flatMap(g => g.map(a => a.attributeId))) };
  }) : [...groups.values()].map(g => ({ kind: g[0].kind, text: g[0].text, claimRefs: sorted(g.map(a => a.attributeId)) }));
  const covered = new Set(sections.flatMap(s => s.claimRefs));
  if (s.attributes.some(a => !covered.has(a.attributeId))) throw new Error("Incomplete canonical claim coverage");
  const identity = s.identities.find(i => i.subjectId === s.root.subjectId)?.identity;
  const data = { subjectId: s.root.subjectId, wikiPageId: s.root.wikiPageId, memberIds: s.memberIds, evidenceFingerprint: snapshotFingerprint(s), canonicalName, type: s.root.type, ...(identity ? { identity } : {}), aliases: sorted(rewrite?.aliases ?? s.identities.map(i => i.alias).filter(a => normalize(a) !== normalize(canonicalName))), ...(rewrite ? { summary: rewrite.output.summary } : {}), summaryEvidenceRefs: sorted([...s.identities.map(i => `identity:${i.subjectId}:${i.sourceId}:${i.version}:${i.hash}:${i.alias}`), ...s.attributes.map(a => a.attributeId)]), attributes: sections.map(a => ({ ...a, attributeRef: `attr:${digest(JSON.stringify([s.ns, s.root.subjectId, a])).slice(0,32)}` })).sort((a,b) => a.attributeRef.localeCompare(b.attributeRef)), stateRefs: sorted(s.states.map(st => st.stateId)) };
  return CanonicalWikiKnowledgeSchema.parse({ ...data, revision: knowledgeDigest(data) });
}
export function* saveKnowledge(ns: string, knowledge: CanonicalWikiKnowledge): Steps<void> {
  const k = CanonicalWikiKnowledgeSchema.parse(knowledge);
  yield { sql: `INSERT INTO graph_canonical_wiki_knowledge (ns,canonical_subject_id,revision,evidence_fingerprint,data,updated_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(ns,canonical_subject_id) DO UPDATE SET revision=excluded.revision,evidence_fingerprint=excluded.evidence_fingerprint,data=excluded.data,updated_at=excluded.updated_at WHERE graph_canonical_wiki_knowledge.revision<>excluded.revision`, args: [ns,k.subjectId,k.revision,k.evidenceFingerprint,JSON.stringify(k),new Date().toISOString()] };
}
/** Reader never rebuilds. All dependencies must be live and authorized; indivisible projections fail closed. */
export async function readCanonicalKnowledge(store: V2RetrievalStore, ns: Namespace, id: string) {
  const nsKey = namespaceKey(ns);
  const loaded = await store.connection(async db => {
    const snapshot = await runKnowledgeSteps(db, knowledgeSnapshot(nsKey,id,!!store.local));
    if (!snapshot) return;
    const rows = await db.rows(`SELECT data,revision,evidence_fingerprint FROM graph_canonical_wiki_knowledge WHERE ns=$1 AND canonical_subject_id=$2`,[nsKey,snapshot.root.subjectId]);
    if (!rows.length) return;
    const k = CanonicalWikiKnowledgeSchema.parse(decode(rows[0].data));
    const {revision, ...data} = k;
    if (revision !== knowledgeDigest(data) || revision !== rows[0].revision || k.evidenceFingerprint !== rows[0].evidence_fingerprint || k.evidenceFingerprint !== snapshotFingerprint(snapshot)) return;
    return { knowledge:k, snapshot };
  });
  if (!loaded) return;
  const { snapshot:s } = loaded;
  const sources = new Map<string, Awaited<ReturnType<V2RetrievalStore["source"]>>>();
  try {
    for (const i of s.identities) {
      const key = `${i.sourceId}:${i.version}`;
      if (sources.has(key)) continue;
      const source = await store.source(ns,i.sourceId,i.version);
      if (source.hash !== i.hash || !await store.allowed(ns,source)) return;
      sources.set(key,source);
    }
    for (const a of [...s.attributes,...s.states]) {
      const e = a.evidence, key = `${e.sourceId}:${e.sourceVersion}`;
      const source = sources.get(key) ?? await store.source(ns,e.sourceId,e.sourceVersion);
      if (!await store.allowed(ns,source) || digest(e.quote) !== e.quoteHash || source.content.slice(e.position,e.position+e.quote.length) !== e.quote) return;
      sources.set(key,source);
    }
    // Recheck fingerprint after asynchronous object/ACL reads.
    const fresh = await store.connection(db => runKnowledgeSteps(db,knowledgeSnapshot(nsKey,id,!!store.local)));
    if (!fresh || snapshotFingerprint(fresh) !== loaded.knowledge.evidenceFingerprint) return;
    const current = await store.connection(db => db.rows(`SELECT revision FROM graph_canonical_wiki_knowledge WHERE ns=$1 AND canonical_subject_id=$2`,[nsKey,loaded.knowledge.subjectId]));
    if (current[0]?.revision !== loaded.knowledge.revision) return;
    return { ...loaded, sources };
  } catch { return; }
}
