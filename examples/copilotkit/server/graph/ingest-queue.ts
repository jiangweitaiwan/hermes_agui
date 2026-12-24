import { snapshotSchema } from "./session-snapshot";
import { validateSessionMessages } from "./session-messages";
import { invalidateSourceKnowledge, repairCanonicalKnowledgeSqlite } from "./canonical-wiki-repair";
import { runKnowledgeStepsSqlite } from "./canonical-wiki-knowledge";
import { publicationArtifact } from "./publication-artifact";
import { SqliteStageArtifactStore } from "./sqlite-stage-artifact-store";
import { graphSqliteSchema } from "./graph-sqlite-schema";
import { readSubjects, readAttributes, sqliteGraphConnection } from "./graph-store";
import { writeGraphSqlite } from "./graph-store";
import type { GraphPublication } from "./graph-types";
import type { IngestStore, IngestOrigin } from "./ingest-store";
import { parsePage, terms } from "./markdown";
import { SessionSourceSchema, type Provenance } from "./provenance";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { WikiStore, namespaceKey, digest } from "./wiki-store";
import { NamespaceSchema, type Namespace } from "./types";

export const UploadSchema = z.object({
  sourceId: z.string().uuid().optional(), title: z.string().trim().min(1).max(512).refine(value => Buffer.byteLength(value) <= 512),
  mime: z.enum(["text/plain", "text/markdown"]), content: z.string().min(1),
  idempotencyKey: z.string().min(1).max(200),
}).strict();
export interface Job {
  id: string; ns: string; source: string; version: number; state: string; attempt: number;
  token: string | null; lease: number; available: number; error: string | null;
}
export interface RawSource { snapshotState?: string; snapshot?: import("./session-snapshot").SnapshotOrigin; id: string; ns: string; version: number; hash: string; title: string; content: string; deleted: number; botId?: string; provenance?: Provenance; classification?: string; referenceTime?: import("./temporal-resolver").ReferenceTime; evidence?: { user: string; confirmed: boolean; assistants: string[]; messages?: import("./session-messages").SessionMessage[] } }

/** Only server-resolved namespaces enter this service. No browser/LLM scope is accepted. */
export class DocumentIngestor implements IngestStore {
  readonly artifacts: SqliteStageArtifactStore;
  constructor(readonly store: WikiStore) {
    this.artifacts=new SqliteStageArtifactStore(store);
    store.db.exec(`CREATE TABLE IF NOT EXISTS document_sources (
      id TEXT NOT NULL, ns TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL,
      title TEXT NOT NULL, content TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(ns,id,version));
      CREATE TABLE IF NOT EXISTS ingest_jobs (
      id TEXT PRIMARY KEY, ns TEXT NOT NULL, source TEXT NOT NULL, version INTEGER NOT NULL,
      state TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, token TEXT,
      lease INTEGER NOT NULL DEFAULT 0, available INTEGER NOT NULL DEFAULT 0, error TEXT,
      UNIQUE(ns,source,version));
      CREATE TABLE IF NOT EXISTS session_evidence (ns TEXT NOT NULL, source TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(ns,source));
      CREATE TABLE IF NOT EXISTS source_versions (ns TEXT NOT NULL, source TEXT NOT NULL, version INTEGER NOT NULL, bot TEXT NOT NULL, PRIMARY KEY(ns,source,version));
      CREATE TABLE IF NOT EXISTS source_owners (ns TEXT NOT NULL, source TEXT NOT NULL, bot TEXT NOT NULL, PRIMARY KEY(ns,source,bot));
      CREATE TABLE IF NOT EXISTS completion_times (ns TEXT NOT NULL, job TEXT PRIMARY KEY, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_knowledge (ns TEXT NOT NULL, hash TEXT NOT NULL, job TEXT NOT NULL, PRIMARY KEY(ns,hash));
      CREATE TABLE IF NOT EXISTS session_origins (ns TEXT NOT NULL, source TEXT NOT NULL,
      provenance TEXT NOT NULL, classification TEXT NOT NULL, PRIMARY KEY(ns,source));
      CREATE TABLE IF NOT EXISTS ingest_keys (ns TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL,
      job TEXT NOT NULL REFERENCES ingest_jobs(id), PRIMARY KEY(ns,key));`);
    store.db.exec(snapshotSchema(true));
    store.transaction(()=>{
      const old=store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='graph_edge_evidence'").get();
      if(old){
        for(const table of ["graph_subjects","graph_events","graph_fact_edges","graph_edge_evidence","graph_event_memberships","graph_subject_attribute_evidence","graph_subject_state_evidence"]){
          const exists=store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
          if(exists&&store.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())throw new Error("V6 migration blocked: existing Graph data requires a reviewed lossless conversion or controlled re-ingest; data preserved");
        }
        for(const table of ["graph_event_edge_evidence","graph_fact_tokens","graph_edge_evidence","graph_event_memberships","graph_subject_attribute_evidence","graph_subject_state_evidence","graph_fact_edges"])store.db.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      store.db.exec(graphSqliteSchema);
    });
  }
  graphSubjects(ns: Namespace) { return readSubjects(sqliteGraphConnection(this.store.db),namespaceKey(ns)); }
  graphAttributes(ns: Namespace, page: string) { return readAttributes(sqliteGraphConnection(this.store.db),namespaceKey(ns),page); }
  enqueue(namespace: Namespace, value: unknown, origin?: IngestOrigin, documentOnly = false): string {
    if (origin) SessionSourceSchema.parse(origin.provenance);
    const ns = namespaceKey(NamespaceSchema.parse(namespace));
    const input = UploadSchema.parse(value);
    if (origin?.evidence?.messages) validateSessionMessages(input.content, origin.evidence.messages);
    const requestKey = origin ? input.idempotencyKey : `document:${namespace.botId}:${input.idempotencyKey}`;
    if (Buffer.byteLength(input.content) > 1048576 || input.content.includes("\0")) throw new Error("Invalid document size/text");
    const hash = digest(input.content);
    const fingerprint = digest(JSON.stringify([input.sourceId ?? null, hash, input.title, input.mime, origin ? {...origin,referenceTime:undefined,...(origin.snapshot?{snapshot:undefined}:{})} : null]));
    // Accept redelivery of pre-boundary completions without rewriting their immutable source.
    const legacyFingerprint = origin?.evidence?.messages ? digest(JSON.stringify([
      input.sourceId ?? null, hash, input.title, input.mime,
      { ...origin, referenceTime: undefined, evidence: { user: origin.evidence.user, confirmed: origin.evidence.confirmed, assistants: origin.evidence.assistants } },
    ])) : fingerprint;
    let affectedKnowledge: string[] = [];
    const result = this.store.transaction(() => {
      this.store.db.prepare("INSERT OR IGNORE INTO namespaces VALUES (?,?)").run(ns,JSON.stringify(namespace));
      if(origin && namespace.visibility==="project_shared"){
        const original=namespaceKey({...namespace,botId:origin.provenance.botId,visibility:"bot_private"});
        const source=this.store.db.prepare("SELECT source FROM session_origins WHERE ns=? AND provenance=?").get(original,JSON.stringify(origin.provenance));
        if(!source || !this.store.sourceValid(original,origin.provenance))throw new Error("Original session source revoked or pending");
      }
      const prior = this.store.db.prepare("SELECT * FROM ingest_keys WHERE ns=? AND key=?").get(ns, requestKey);
      if (prior) {
        if (prior.fingerprint !== fingerprint && prior.fingerprint !== legacyFingerprint) throw new Error("Idempotency conflict");
        // A lost delivery acknowledgement must not reopen a revoked session source.
        const job = this.status(namespace, String(prior.job));
        if (!origin) this.source(job);
        console.error(JSON.stringify({event:"graph_ingest",outcome:"skipped_duplicate",jobId:String(prior.job)}));
        return String(prior.job);
      }
      const logical = origin?.snapshot ? digest(JSON.stringify([namespace.botId,origin.snapshot.threadId,origin.snapshot.logicalSessionId])) : undefined;
      if(logical){
        this.store.db.prepare("INSERT OR IGNORE INTO graph_session_heads(ns,logical_key) VALUES (?,?)").run(ns,logical);
        const head=this.store.db.prepare("SELECT * FROM graph_session_heads WHERE ns=? AND logical_key=?").get(ns,logical)!;
        if(head.revoked)throw new Error("Session revoked");
        const prior=this.store.db.prepare("SELECT * FROM graph_session_snapshots WHERE ns=? AND logical_key=? AND (version=? OR content_hash=?)").get(ns,logical,origin!.snapshot!.snapshotVersion,origin!.snapshot!.contentHash);
        if(prior){
          if(prior.content_hash!==origin!.snapshot!.contentHash)throw new Error("Snapshot version conflict");
          return String(this.store.db.prepare("SELECT id FROM ingest_jobs WHERE ns=? AND source=?").get(ns,prior.source)!.id);
        }
        if(Number(head.active_version)>=origin!.snapshot!.snapshotVersion)throw new Error("Stale snapshot");
      }
      const duplicate = !input.sourceId && !origin ? this.store.db.prepare("SELECT id FROM document_sources s WHERE ns=? AND hash=? AND title=? AND deleted=0 AND EXISTS (SELECT 1 FROM source_versions v WHERE v.ns=s.ns AND v.source=s.id AND v.version=s.version AND v.bot=?) AND NOT EXISTS (SELECT 1 FROM session_origins o WHERE o.ns=s.ns AND o.source=s.id) LIMIT 1").get(ns, hash, input.title, namespace.botId) : undefined;
      const id = input.sourceId ?? (duplicate ? String(duplicate.id) : randomUUID());
      const versions = this.store.db.prepare("SELECT * FROM document_sources WHERE ns=? AND id=? ORDER BY version DESC").all(ns, id);
      if (input.sourceId) this.validateUpdate(namespace, id, versions, documentOnly);
      if (versions.some(v => v.deleted)) throw new Error("Source revoked");
      // Content repeats, even under another request key, never create another publication.
      const same = versions.find(v => v.hash === hash && v.title === input.title);
      const version = same ? Number(same.version) : Number(versions[0]?.version ?? 0) + 1;
      let job: string;
      if (same) job = String(this.store.db.prepare("SELECT id FROM ingest_jobs WHERE ns=? AND source=? AND version=?").get(ns, id, version)!.id);
      else {
        job = randomUUID();
        this.store.db.prepare("INSERT INTO document_sources(id,ns,version,hash,title,content) VALUES (?,?,?,?,?,?)")
          .run(id, ns, version, hash, input.title, input.content);
        this.store.db.prepare("INSERT OR IGNORE INTO source_owners VALUES (?,?,?)").run(ns, id, namespace.botId);
        this.store.db.prepare("INSERT INTO source_versions VALUES (?,?,?,?)").run(ns, id, version, namespace.botId);
        if (version > 1) affectedKnowledge = runKnowledgeStepsSqlite(this.store.db,invalidateSourceKnowledge(ns,id,true));
        this.recordOrigin(ns,id,version,origin);
        if(logical)this.store.db.prepare("INSERT INTO graph_session_snapshots(ns,source,logical_key,version,content_hash,metadata) VALUES (?,?,?,?,?,?)")
          .run(ns,id,logical,origin!.snapshot!.snapshotVersion,origin!.snapshot!.contentHash,JSON.stringify(origin!.snapshot));
        this.store.db.prepare("INSERT INTO ingest_jobs(id,ns,source,version,state) VALUES (?,?,?,?, 'pending')").run(job, ns, id, version);
      }
      this.store.db.prepare("INSERT OR IGNORE INTO namespaces VALUES (?,?)").run(ns, JSON.stringify(namespace));
      this.store.db.prepare("INSERT OR IGNORE INTO completion_times VALUES (?,?,?)").run(ns, job, Date.now());
      this.store.db.prepare("INSERT INTO ingest_keys VALUES (?,?,?,?)").run(ns, requestKey, fingerprint, job);
      return job;
    });
    if (affectedKnowledge.length) repairCanonicalKnowledgeSqlite(this.store,this,namespace,affectedKnowledge);
    return result;
  }
  private recordOrigin(ns: string, id: string, version: number, origin?: IngestOrigin) {
    if (origin?.referenceTime) this.store.db.prepare("INSERT INTO graph_source_times VALUES (?,?,?,?,?)").run(ns,id,version,origin.referenceTime.instant,origin.referenceTime.timezone);
    if (origin?.evidence) this.store.db.prepare("INSERT INTO session_evidence VALUES (?,?,?)").run(ns, id, JSON.stringify(origin.evidence));
    if (origin) this.store.db.prepare("INSERT INTO session_origins VALUES (?,?,?,?)")
      .run(ns, id, JSON.stringify(origin.provenance), origin.classification);
  }
  current(ns: Namespace, page: string) {
    const row = this.store.active(namespaceKey(ns), page);
    return row ? { page: this.store.read(row), revision: row.revision } : undefined;
  }
  candidates(ns: Namespace, query: string) {
    const tokens = terms(query).slice(0, 32);
    if (!tokens.length) return [];
    return this.store.db.prepare(`SELECT DISTINCT page FROM sections WHERE ns=? AND sections MATCH ? ORDER BY page LIMIT 8`)
      .all(namespaceKey(ns), tokens.map(t => `"${t}"`).join(" OR ")).map(row => {
        const page = this.current(ns, String(row.page))!.page;
        return { id: page.id, title: page.title, body: page.body.slice(0, 4000) };
      });
  }
  publish(ns: Namespace, job: Job, publication: GraphPublication, check: () => void) {
    if (job.ns !== namespaceKey(ns)) throw new Error("Job scope mismatch");
    const inputs = publication.pages;
    const repairs=new Set<string>();
    const complete = () => {
      check();
      const snapshot=this.store.db.prepare("SELECT * FROM graph_session_snapshots WHERE ns=? AND source=?").get(job.ns,job.source);
      if(snapshot){
        const head=this.store.db.prepare("SELECT * FROM graph_session_heads WHERE ns=? AND logical_key=?").get(job.ns,snapshot.logical_key)!;
        if(head.revoked || snapshot.state!=="candidate" || Number(head.active_version)>=Number(snapshot.version))throw new Error("Stale or revoked snapshot");
        if(head.active_source){
          for(const id of this.withdrawVersionCopies(ns,String(head.active_source)))repairs.add(id);
          this.store.db.prepare("UPDATE graph_session_snapshots SET state='superseded' WHERE ns=? AND source=?").run(job.ns,head.active_source);
        }
        this.store.db.prepare("UPDATE graph_session_heads SET active_source=?,active_version=? WHERE ns=? AND logical_key=?")
          .run(job.source,snapshot.version,job.ns,snapshot.logical_key);
        this.store.db.prepare("UPDATE graph_session_snapshots SET state='active' WHERE ns=? AND source=?").run(job.ns,job.source);
        for(const id of repairs)this.store.db.prepare("INSERT INTO graph_snapshot_repairs(ns,subject_id) VALUES (?,?) ON CONFLICT(ns,subject_id) DO UPDATE SET generation=generation+1").run(job.ns,id);
      }
      writeGraphSqlite(this.store.db, job.ns, publication, this.source(job));
      for (const input of inputs) for (const source of parsePage(input.markdown).sources) {
        if (!this.store.sourceValid(namespaceKey(ns), source)) throw new Error("Revoked provenance");
      }
      this.complete(job);
      const prior=this.store.db.prepare("SELECT data FROM ingest_stage_artifacts WHERE job=? AND stage='publication' ORDER BY attempt DESC LIMIT 1").get(job.id);
      const last=prior?JSON.parse(String(prior.data)):undefined;
      const artifact=publicationArtifact(job,this.source(job).hash,publication,last?.status==="running"?last:undefined);
      if(last?.status!=="running")artifact.attempt=Number(last?.attempt??0)+1;
      this.store.db.prepare("INSERT INTO ingest_stage_artifacts VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").run(artifact.id,job.id,artifact.stage,artifact.attempt,JSON.stringify(artifact));
    };
    if (inputs.length) this.store.import(ns, inputs, complete);
    else this.store.transaction(complete);
    this.repairSnapshots(ns);
  }
  repairSnapshots(ns:Namespace){
    const rows=this.store.db.prepare("SELECT subject_id,generation FROM graph_snapshot_repairs WHERE ns=?").all(namespaceKey(ns)),ids=rows.map(r=>String(r.subject_id));
    if(!ids.length)return;
    const report=repairCanonicalKnowledgeSqlite(this.store,this,ns,ids);
    if(!report.failed)this.store.transaction(()=>{for(const row of rows)this.store.db.prepare("DELETE FROM graph_snapshot_repairs WHERE ns=? AND subject_id=? AND generation=?").run(namespaceKey(ns),row.subject_id,row.generation);});
  }
  latestSource(ns: Namespace, id: string) {
    const row = this.store.db.prepare("SELECT * FROM document_sources WHERE ns=? AND id=? AND deleted=0 ORDER BY version DESC LIMIT 1")
      .get(namespaceKey(ns), id);
    if (!row) throw new Error("Source unavailable");
    return this.source({ ns: namespaceKey(ns), source: id, version: Number(row.version) } as Job);
  }
  status(ns: Namespace, id: string): Job {
    const row = this.store.db.prepare("SELECT * FROM ingest_jobs WHERE ns=? AND id=?").get(namespaceKey(ns), id);
    if (!row) throw new Error("Unknown job in namespace");
    return row as unknown as Job;
  }
  claim(ns: Namespace, now = Date.now(), leaseMs = 30000, jobId: string | null = null): Job | undefined {
    return this.store.transaction(() => {
      const namespace = namespaceKey(ns);
      // Expired final attempts enter dead-letter rather than spinning forever.
      this.store.db.prepare(`UPDATE ingest_jobs SET state='failed',error='lease_expired',token=NULL
        WHERE ns=? AND state='running' AND lease<=? AND attempt>=3 AND (? IS NULL OR id=?)`)
        .run(namespace, now, jobId, jobId);
      const row = this.store.db.prepare(`SELECT * FROM ingest_jobs WHERE ns=? AND attempt<3
        AND (? IS NULL OR id=?) AND ((state='pending' AND available<=?) OR (state='running' AND lease<=?))
        ORDER BY rowid LIMIT 1`)
        .get(namespace, jobId, jobId, now, now) as unknown as Job | undefined;
      if (!row) return undefined;
      const token = randomUUID();
      this.store.db.prepare("UPDATE ingest_jobs SET state='running',attempt=attempt+1,token=?,lease=? WHERE id=?").run(token, now + leaseMs, row.id);
      return this.status(ns, row.id);
    });
  }
  embeddingJob(ns:Namespace):string|undefined {
    const row=this.store.db.prepare(`SELECT j.id FROM ingest_jobs j WHERE j.ns=? AND j.state='completed' AND (j.token IS NULL OR j.lease<=?)
      AND COALESCE((SELECT json_extract(a.data,'$.status') FROM ingest_stage_artifacts a WHERE a.job=j.id AND a.stage='embedding' ORDER BY a.attempt DESC LIMIT 1),'pending')<>'accepted' ORDER BY j.rowid LIMIT 1`).get(namespaceKey(ns),Date.now());
    return row?String(row.id):undefined;
  }
  heartbeat(job: Job, now = Date.now(), leaseMs = 30000) {
    const result = this.store.db.prepare("UPDATE ingest_jobs SET lease=? WHERE id=? AND token=? AND state='running' AND lease>?")
      .run(now + leaseMs, job.id, job.token, now);
    if (!result.changes) throw new Error("Lost job lease");
  }
  source(job: Job): RawSource {
    const source = this.store.db.prepare("SELECT * FROM document_sources WHERE ns=? AND id=? AND version=? AND deleted=0")
      .get(job.ns, job.source, job.version);
    if (!source) throw new Error("Source revoked");
    if(digest(String(source.content))!==source.hash)throw new Error("Source corrupt");
    const origin = this.store.db.prepare("SELECT * FROM session_origins WHERE ns=? AND source=?").get(job.ns, job.source);
    const owners = this.store.db.prepare("SELECT bot FROM source_owners WHERE ns=? AND source=? ORDER BY bot").all(job.ns, job.source);
    const versionOwner = this.store.db.prepare("SELECT bot FROM source_versions WHERE ns=? AND source=? AND version=?").get(job.ns, job.source, job.version);
    if (!versionOwner && owners.length > 1) throw new Error("Ambiguous historical source owner; reimport required");
    const owner = versionOwner ?? owners[0];
    const time = this.store.db.prepare("SELECT instant,timezone FROM graph_source_times WHERE ns=? AND source_id=? AND source_version=?").get(job.ns,job.source,job.version);
    const evidence = this.store.db.prepare("SELECT content FROM session_evidence WHERE ns=? AND source=?").get(job.ns, job.source);
    const snapshot=this.store.db.prepare("SELECT metadata,state FROM graph_session_snapshots WHERE ns=? AND source=?").get(job.ns,job.source);
    return { ...source, ...(snapshot ? {snapshot:JSON.parse(String(snapshot.metadata)),snapshotState:String(snapshot.state)}:{}), ...(time ? { referenceTime: {instant:String(time.instant),timezone:String(time.timezone)} } : {}), ...(evidence ? { evidence: JSON.parse(String(evidence.content)) } : {}), ...(owner ? { botId: String(owner.bot) } : {}), ...(origin ? { provenance: SessionSourceSchema.parse(JSON.parse(String(origin.provenance))), classification: String(origin.classification) } : {}) } as unknown as RawSource;
  }
  complete(job: Job) {
    this.source(job);
    const latest=this.store.db.prepare("SELECT max(version) AS version FROM document_sources WHERE ns=? AND id=?").get(job.ns,job.source);
    if(Number(latest?.version)!==job.version)throw new Error("Source changed");
    const result = this.store.db.prepare("UPDATE ingest_jobs SET state='completed',token=NULL,error=NULL WHERE id=? AND token=? AND state='running' AND lease>?")
      .run(job.id, job.token, Date.now());
    if (!result.changes) throw new Error("Lost job lease");
  }
  fail(job: Job, validation?: import("../llm/validation/pipeline").ValidationResult) {
    this.store.db.prepare("UPDATE ingest_jobs SET state=?,error=?,token=NULL,available=? WHERE id=? AND token=? AND state='running' AND lease>?")
      .run(validation?.verdict === "needs_review" ? "needs_review" : (!validation||validation.retryable) && job.attempt<3 ? "pending" : "failed", validation ? JSON.stringify(validation) : "compile_failed", Date.now() + 1000 * 2 ** job.attempt, job.id, job.token, Date.now());
  }
  cancelClaim(job: Job) {
    this.store.db.prepare(`UPDATE ingest_jobs SET state='cancelled',token=NULL
      WHERE ns=? AND id=? AND token=? AND state='running' AND lease>?`)
      .run(job.ns, job.id, job.token, Date.now());
  }
  cancel(ns: Namespace, id: string) {
    this.status(ns, id);
    this.store.db.prepare("UPDATE ingest_jobs SET state='cancelled',token=NULL WHERE id=? AND state IN ('pending','running','failed','needs_review')").run(id);
  }
  retry(ns: Namespace, id: string, documentOnly = false) {
    return this.store.transaction(() => {
      const job = this.status(ns, id);
      if (documentOnly) this.assertDocumentOwner(ns, job.source);
      this.source(job);
      if (!["failed", "cancelled"].includes(job.state)) throw new Error("Job is not retryable");
      this.store.db.prepare("UPDATE ingest_jobs SET state='pending',attempt=0,available=0,error=NULL WHERE id=?").run(id);
    });
  }
  rebuild(ns: Namespace) {
    const key = namespaceKey(ns);
    this.store.transaction(() => {
      for (const row of this.store.db.prepare("SELECT page FROM pages WHERE ns=?").all(key)) {
        const page = this.store.read(this.store.active(key, String(row.page))!);
        if (page.sources.some(s => "kind" in s || this.sessionSource(key, s))) this.withdraw(key, page.id);
      }
      this.store.db.prepare(`UPDATE ingest_jobs SET state='pending',attempt=0,token=NULL,available=0,error=NULL
        WHERE ns=? AND EXISTS (SELECT 1 FROM document_sources s WHERE s.ns=ingest_jobs.ns
        AND s.id=ingest_jobs.source AND s.version=ingest_jobs.version AND s.deleted=0)`).run(key);
    });
  }
  withdraw(ns: string, page: string) {
    this.store.db.prepare("DELETE FROM graph_canonical_wiki_knowledge WHERE ns=? AND canonical_subject_id IN (SELECT subject_id FROM graph_subjects WHERE ns=? AND wiki_page_id=?)").run(ns,ns,page);
    for (const table of ["pages", "sections", "page_owners"]) this.store.db.prepare(`DELETE FROM ${table} WHERE ns=? AND page=?`).run(ns, page);
    this.store.db.prepare("DELETE FROM edges WHERE ns=? AND (source=? OR target=?)").run(ns, page, page);
  }
  metrics() {
    const rows = this.store.db.prepare("SELECT state,count(*) AS n FROM ingest_jobs GROUP BY state").all();
    const oldest = this.store.db.prepare(`SELECT min(t.created) AS t FROM completion_times t JOIN ingest_jobs j ON j.id=t.job
      WHERE j.state IN ('pending','running','needs_review')`).get()?.t;
    return { states: Object.fromEntries(rows.map(r => [r.state, Number(r.n)])),
      lagMs: oldest ? Math.max(0, Date.now() - Number(oldest)) : 0 };
  }
  revokeCopies(ns: Namespace, source: string) {
    const origin = this.store.db.prepare("SELECT provenance FROM session_origins WHERE ns=? AND source=?").get(namespaceKey(ns), source);
    this.revoke(ns, source);
    if (!origin) return;
    for (const row of this.store.db.prepare(`SELECT o.source,n.metadata FROM session_origins o
      JOIN namespaces n ON n.id=o.ns WHERE o.provenance=?`).all(origin.provenance)) {
      const target = NamespaceSchema.parse(JSON.parse(String(row.metadata)));
      if (target.principal === ns.principal && target.projectId === ns.projectId) this.revoke(target, String(row.source));
    }
  }
  sessionSource(ns: string, provenance: Provenance): string | undefined {
    if ("kind" in provenance) return undefined;
    const row = this.store.db.prepare("SELECT source FROM session_origins WHERE ns=? AND provenance=?")
      .get(ns, JSON.stringify(SessionSourceSchema.parse(provenance)));
    return row ? String(row.source) : undefined;
  }
  private validateUpdate(ns: Namespace, id: string, versions: Record<string, unknown>[], documentOnly: boolean) {
    if (this.store.db.prepare("SELECT 1 FROM session_origins WHERE ns=? AND source=?").get(namespaceKey(ns), id)) throw new Error("Session completion is immutable");
    if (!versions.length) throw new Error("Unknown source in namespace");
    if (documentOnly) this.assertDocumentOwner(ns, id);
  }
  assertDocumentOwner(ns: Namespace, sourceId: string) {
    const key = namespaceKey(ns);
    if (this.store.db.prepare("SELECT 1 FROM session_origins WHERE ns=? AND source=?").get(key, sourceId)) throw new Error("Session completion is immutable");
    const owners = this.store.db.prepare("SELECT bot FROM source_owners WHERE ns=? AND source=?").all(key, sourceId);
    if (owners.length !== 1 || owners[0].bot !== ns.botId) throw new Error("Source outside owning scope");
    const rows = this.store.db.prepare("SELECT bot FROM source_versions WHERE ns=? AND source=?").all(key, sourceId);
    if (!rows.length || rows.some(row => row.bot !== ns.botId)) throw new Error("Source outside owning scope");
  }
  private withdrawVersionCopies(ns:Namespace,source:string):string[]{
    const key=namespaceKey(ns),origin=this.store.db.prepare("SELECT provenance FROM session_origins WHERE ns=? AND source=?").get(key,source);
    const repairs=this.withdrawInTransaction(ns,source,false);
    if(origin)for(const row of this.store.db.prepare("SELECT o.source,n.metadata FROM session_origins o JOIN namespaces n ON n.id=o.ns WHERE o.provenance=?").all(origin.provenance)){
      const target=NamespaceSchema.parse(JSON.parse(String(row.metadata)));
      if(target.principal!==ns.principal || target.projectId!==ns.projectId || (namespaceKey(target)===key && row.source===source))continue;
      for(const id of this.withdrawInTransaction(target,String(row.source),false))this.store.db.prepare("INSERT INTO graph_snapshot_repairs(ns,subject_id) VALUES (?,?) ON CONFLICT(ns,subject_id) DO UPDATE SET generation=generation+1").run(namespaceKey(target),id);
    }
    return repairs;
  }
  private withdrawInTransaction(ns:Namespace,sourceId:string,documentOnly:boolean):string[]{
    const key=namespaceKey(ns);let affectedKnowledge:string[]=[];
      if (documentOnly) this.assertDocumentOwner(ns, sourceId);
      if (!this.store.db.prepare("SELECT 1 FROM document_sources WHERE ns=? AND id=?").get(key, sourceId)) throw new Error("Unknown source in namespace");
      this.store.db.prepare("UPDATE document_sources SET deleted=1 WHERE ns=? AND id=?").run(key, sourceId);
      affectedKnowledge = runKnowledgeStepsSqlite(this.store.db,invalidateSourceKnowledge(key,sourceId,true));
      this.store.db.prepare("UPDATE ingest_jobs SET state='cancelled',token=NULL WHERE ns=? AND source=?").run(key, sourceId);
      this.store.db.prepare(`DELETE FROM graph_event_embeddings WHERE ns=? AND event_id IN
        (SELECT event_id FROM graph_event_fact_evidence WHERE ns=? AND source_id=?
         UNION SELECT event_id FROM graph_event_memberships WHERE ns=? AND source_id=?)`).run(key,key,sourceId,key,sourceId);
      const affectedSubjects = this.store.db.prepare(`SELECT DISTINCT s.wiki_page_id, s.subject_id FROM graph_subjects s
        WHERE s.ns=? AND (
          EXISTS (SELECT 1 FROM graph_subject_attribute_evidence a WHERE a.ns=s.ns AND a.subject_id=s.subject_id AND a.source_id=?)
          OR EXISTS (SELECT 1 FROM graph_subject_state_evidence st WHERE st.ns=s.ns AND st.subject_id=s.subject_id AND st.source_id=?)
          OR EXISTS (SELECT 1 FROM graph_subject_aliases al WHERE al.ns=s.ns AND al.subject_id=s.subject_id AND al.source_id=?)
        )`).all(key,sourceId,sourceId,sourceId) as Array<{ wiki_page_id: string; subject_id: string }>;
      const now = new Date().toISOString();
      const pageIds = new Set<string>(affectedSubjects.map(r => String(r.wiki_page_id)));
      for (const row of affectedSubjects) {
        const sid = String(row.subject_id);
        this.store.db.prepare(`DELETE FROM graph_wiki_identity_embeddings WHERE ns=? AND subject_id=?`).run(key, sid);
        const redirs = this.store.db.prepare(
          `SELECT canonical_subject_id, merge_decision_id FROM graph_subject_redirects WHERE ns=? AND (subject_id=? OR canonical_subject_id=?)`,
        ).all(key, sid, sid) as Array<{ canonical_subject_id: string; merge_decision_id: string }>;
        for (const r of redirs) {
          this.store.db.prepare(`DELETE FROM graph_wiki_identity_embeddings WHERE ns=? AND subject_id=?`).run(key, r.canonical_subject_id);
          const rootRow = this.store.db.prepare(`SELECT wiki_page_id FROM graph_subjects WHERE ns=? AND subject_id=?`).get(key, r.canonical_subject_id) as { wiki_page_id: string } | undefined;
          if (rootRow) pageIds.add(String(rootRow.wiki_page_id));
          const remaining = this.store.db.prepare(
            `SELECT 1 FROM graph_subject_aliases a JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
             WHERE a.ns=? AND a.subject_id=? AND NOT d.deleted LIMIT 1`,
          ).get(key, sid);
          if (!remaining) {
            this.store.db.prepare(`UPDATE graph_subject_redirects SET active=0, updated_at=? WHERE ns=? AND merge_decision_id=?`).run(now, key, r.merge_decision_id);
            this.store.db.prepare(`UPDATE graph_merge_decisions SET status='reverted', updated_at=? WHERE ns=? AND decision_id=? AND status='committed'`).run(now, key, r.merge_decision_id);
          }
        }
      }
      for (const pageId of pageIds) {
        this.withdraw(key,pageId);

      }
      for (const row of this.store.db.prepare("SELECT page FROM pages WHERE ns=?").all(key)) {
        const page = this.store.read(this.store.active(key, String(row.page))!);
        if (!page.sources.some(s => "kind" in s ? s.sourceId === sourceId : this.sessionSource(key, s) === sourceId)) continue;
        // Conservatively withdraw the whole derived page, including mixed-source claims.
        this.withdraw(key, page.id);
      }
    return affectedKnowledge;
  }
  revoke(ns: Namespace, sourceId: string, documentOnly = false) {
    const key = namespaceKey(ns);
    let affectedKnowledge: string[] = [];
    this.store.transaction(() => {
      const candidate=this.store.db.prepare("SELECT logical_key FROM graph_session_snapshots WHERE ns=? AND source=?").get(key,sourceId);
      if(candidate){
        this.store.db.prepare("UPDATE graph_session_heads SET revoked=1 WHERE ns=? AND logical_key=?").run(key,candidate.logical_key);
        const all=this.store.db.prepare("SELECT source FROM graph_session_snapshots WHERE ns=? AND logical_key=?").all(key,candidate.logical_key);
        for(const row of all)affectedKnowledge.push(...this.withdrawVersionCopies(ns,String(row.source)));
        this.store.db.prepare("UPDATE graph_session_snapshots SET state='revoked' WHERE ns=? AND logical_key=?").run(key,candidate.logical_key);
      }else affectedKnowledge=this.withdrawInTransaction(ns,sourceId,documentOnly);
    });
    repairCanonicalKnowledgeSqlite(this.store,this,ns,affectedKnowledge);
  }
}
