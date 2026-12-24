import { validateSessionMessages } from "./session-messages";
import { V2RetrievalStore } from "./graph-retrieval-store";
import { invalidateSourceKnowledge, repairCanonicalKnowledge } from "./canonical-wiki-repair";
import { runKnowledgeSteps } from "./canonical-wiki-knowledge";
import { revokeGraph } from "./revoke";
import { postgresGraphConnection } from "./graph-store";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { SessionSourceSchema } from "./provenance";
import { NamespaceSchema, type Namespace } from "./types";
import { digest, namespaceKey } from "./wiki-store";
import type { RawSource } from "./ingest-queue";
import type { GraphObject } from "./objects";
import type { SourceInput, SourceOrigin, SourceStore } from "./source-store";
import { PostgresWikiStore } from "./postgres-wiki-store";

const schema = "hermes_agui_runtime";
const Input = z.object({ sourceId: z.string().uuid().optional(), title: z.string().trim().min(1).max(512)
  .refine(title => Buffer.byteLength(title) <= 512), content: z.string().min(1)
  .refine(content => Buffer.byteLength(content) <= 1048576 && !content.includes("\0")) }).strict();
interface SourceRow extends GraphObject {
  ns: string; id: string; version: number; title: string; bot: string; deleted: boolean;
  provenance: SourceOrigin["provenance"] | null; classification: string | null; evidence: RawSource["evidence"] | null;
}

export class PostgresSourceStore implements SourceStore {
  constructor(readonly wiki: PostgresWikiStore) {}

  async ready() {
    // Deployment runs migrations separately; no application DDL or local fallback.
    await this.wiki.pool.query(`SELECT s.object_key,o.provenance,r.revision FROM ${schema}.graph_sources s
      JOIN ${schema}.graph_source_owners owners ON owners.ns=s.ns AND owners.source=s.id
      JOIN ${schema}.graph_session_origins o ON o.ns=s.ns AND o.source=s.id
      JOIN ${schema}.graph_revision_provenance r ON r.ns=s.ns LIMIT 0`);
  }

  async put(namespace: Namespace, value: SourceInput, origin?: SourceOrigin): Promise<RawSource> {
    const ns = NamespaceSchema.parse(namespace), input = Input.parse(value);
    if (origin) {
      const provenance = SessionSourceSchema.parse(origin.provenance);
      if (provenance.botId !== ns.botId) throw new Error("Source outside owning scope");
    }
    const object = await this.wiki.objects.create(`sources/${namespaceKey(ns)}/${randomUUID()}.md`, Buffer.from(input.content));
    const identity = await this.wiki.transaction(ns, client => this.publish(client, ns, input, object, origin));
    if ("affectedKnowledge" in identity) await this.repairKnowledge(ns,identity.affectedKnowledge ?? []);
    return this.get(ns, identity.id, identity.version);
  }

  /** Object upload precedes this short transaction. The caller may enqueue a job on the same client. */
  async publish(client: PoolClient, namespace: Namespace, input: SourceInput, object: GraphObject, origin?: SourceOrigin, documentOnly = false) {
    const ns = namespaceKey(namespace);
    if (origin?.evidence?.messages) validateSessionMessages(input.content, origin.evidence.messages);
    if (documentOnly) await this.wiki.authorizePublication?.(client, namespace, [namespace.botId]);
    const duplicate = !input.sourceId && !origin ? await client.query<{ id: string }>(`SELECT s.id FROM ${schema}.graph_sources s
      WHERE ns=$1 AND hash=$2 AND title=$3 AND bot=$4 AND NOT deleted AND NOT EXISTS (
        SELECT 1 FROM hermes_agui_runtime.graph_sources v WHERE v.ns=s.ns AND v.id=s.id AND v.bot<>$4) AND NOT EXISTS (
        SELECT 1 FROM ${schema}.graph_session_origins o WHERE o.ns=s.ns AND o.source=s.id) ORDER BY id LIMIT 1`, [ns, object.hash, input.title, namespace.botId]) : undefined;
    const id = input.sourceId ?? duplicate?.rows[0]?.id ?? randomUUID();
    const { rows } = await client.query<SourceRow>(`SELECT * FROM ${schema}.graph_sources WHERE ns=$1 AND id=$2 ORDER BY version DESC`, [ns, id]);
    if (input.sourceId) {
      if (documentOnly) await this.assertDocumentOwner(client, namespace, id);
      if (!rows.length) throw new Error("Unknown source in namespace");
      if (namespace.visibility === "bot_private" && rows.some(row => row.bot !== namespace.botId)) throw new Error("Source outside owning scope");
      const session = await client.query(`SELECT 1 FROM ${schema}.graph_session_origins WHERE ns=$1 AND source=$2`, [ns, id]);
      if (session.rowCount) throw new Error("Session completion is immutable");
    }
    if (rows.some(row => row.deleted)) throw new Error("Source revoked");
    const same = rows.find(row => row.hash === object.hash && row.title === input.title);
    if (same) return { id, version: same.version };
    const version = (rows[0]?.version ?? 0) + 1;
    await client.query(`INSERT INTO ${schema}.graph_sources
      (ns,id,version,title,hash,object_key,generation,size,bot) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [ns, id, version, input.title, object.hash, object.key, object.generation, object.size, namespace.botId]);
    await client.query(`INSERT INTO ${schema}.graph_source_owners VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [ns, id, namespace.botId]);
    if (origin?.referenceTime) await client.query(`INSERT INTO ${schema}.graph_source_times VALUES ($1,$2,$3,$4,$5)`,[ns,id,version,origin.referenceTime.instant,origin.referenceTime.timezone]);
    if (origin) await client.query(`INSERT INTO ${schema}.graph_session_origins VALUES ($1,$2,$3,$4,$5)`,
      [ns, id, JSON.stringify(origin.provenance), origin.classification, origin.evidence ? JSON.stringify(origin.evidence) : null]);
    const affectedKnowledge = version > 1 ? await runKnowledgeSteps(postgresGraphConnection(client),invalidateSourceKnowledge(ns,id,false)) : [];
    return { id, version, affectedKnowledge };
  }

  async get(namespace: Namespace, id: string, version?: number): Promise<RawSource> {
    z.string().uuid().parse(id);
    NamespaceSchema.parse(namespace);
    const { rows } = await this.wiki.pool.query<SourceRow>(`SELECT s.*,s.object_key AS key,o.provenance,o.classification,o.evidence
        FROM ${schema}.graph_sources s LEFT JOIN ${schema}.graph_session_origins o ON o.ns=s.ns AND o.source=s.id
        WHERE s.ns=$1 AND s.id=$2 AND ($3::integer IS NULL OR s.version=$3) AND NOT s.deleted ORDER BY s.version DESC LIMIT 1`,
      [namespaceKey(namespace), id, version ?? null]);
    const row = rows[0];
    if (!row) throw new Error("Source revoked or unknown in namespace");
    if (namespace.visibility === "bot_private" && row.bot !== namespace.botId) throw new Error("Source outside owning scope");
    if (!new RegExp(`^sources/${namespaceKey(namespace)}/[a-f0-9-]{36}\\.md$`).test(row.key)) throw new Error("Invalid source object key");
    const content = (await this.wiki.objects.read(row)).toString("utf8");
    // A revocation may commit while the immutable object is downloading.
    const valid = await this.wiki.sourceValid(row.ns, { kind: "document", botId: row.bot, sourceId: row.id,
      version: row.version, hash: row.hash, title: row.title },this.wiki.pool,row.id);
    if (!valid || digest(content) !== row.hash) throw new Error("Source revoked or corrupt");
    const time = await this.wiki.pool.query<{instant:string;timezone:string}>(`SELECT instant,timezone FROM ${schema}.graph_source_times WHERE ns=$1 AND source_id=$2 AND source_version=$3`,[row.ns,row.id,row.version]);
    const snapshot=await this.wiki.pool.query(`SELECT metadata,state FROM ${schema}.graph_session_snapshots WHERE ns=$1 AND source=$2`,[row.ns,row.id]);
    return { ...(snapshot.rows[0]?{snapshot:snapshot.rows[0].metadata,snapshotState:snapshot.rows[0].state}:{}), ...(time.rows[0] ? {referenceTime:time.rows[0]} : {}), id: row.id, ns: row.ns, version: row.version, hash: row.hash, title: row.title, content, deleted: 0, botId: row.bot,
      ...(row.provenance ? { provenance: SessionSourceSchema.parse(row.provenance), classification: row.classification! } : {}),
      ...(row.evidence ? { evidence: row.evidence } : {}) };
  }

  async assertDocumentOwner(client: PoolClient, namespace: Namespace, id: string) {
    const ns = namespaceKey(namespace);
    const rows = await client.query<{bot:string}>(`SELECT bot FROM ${schema}.graph_sources WHERE ns=$1 AND id=$2`, [ns,id]);
    const session = await client.query(`SELECT 1 FROM ${schema}.graph_session_origins WHERE ns=$1 AND source=$2`, [ns,id]);
    if (session.rowCount) throw new Error("Session completion is immutable");
    if (!rows.rows.length || rows.rows.some(row => row.bot !== namespace.botId)) throw new Error("Source outside owning scope");
    await this.wiki.authorizePublication?.(client, namespace, [namespace.botId]);
  }

  async withdrawVersionCopies(client:PoolClient,ns:Namespace,source:string){
    const key=namespaceKey(ns),repairs=await this.withdraw(client,ns,source);
    const {rows}=await client.query(`SELECT o.ns,o.source,n.metadata FROM ${schema}.graph_session_origins o
      JOIN ${schema}.graph_namespaces n ON n.id=o.ns WHERE o.provenance=(SELECT provenance FROM ${schema}.graph_session_origins WHERE ns=$1 AND source=$2)
      AND n.metadata->>'principal'=$3 AND n.metadata->>'projectId'=$4`,[key,source,ns.principal,ns.projectId]);
    for(const row of rows){
      if(row.ns===key && row.source===source)continue;
      const target=NamespaceSchema.parse(row.metadata);
      for(const id of await this.withdraw(client,target,row.source))await client.query(`INSERT INTO ${schema}.graph_snapshot_repairs(ns,subject_id) VALUES ($1,$2) ON CONFLICT(ns,subject_id) DO UPDATE SET generation=graph_snapshot_repairs.generation+1`,[row.ns,id]);
    }
    return repairs;
  }
  async revoke(namespace: Namespace, id: string, documentOnly = false) {
    z.string().uuid().parse(id);
    let affectedKnowledge: string[] = [];
    await this.wiki.transaction(namespace, async client => {
      if (documentOnly) await this.assertDocumentOwner(client, namespace, id);
      const {rows:[snapshot]}=await client.query(`SELECT logical_key FROM ${schema}.graph_session_snapshots WHERE ns=$1 AND source=$2`,[namespaceKey(namespace),id]);
      if(snapshot){
        await client.query(`UPDATE ${schema}.graph_session_heads SET revoked=true WHERE ns=$1 AND logical_key=$2`,[namespaceKey(namespace),snapshot.logical_key]);
        const {rows}=await client.query(`UPDATE ${schema}.graph_session_snapshots SET state='revoked' WHERE ns=$1 AND logical_key=$2 RETURNING source`,[namespaceKey(namespace),snapshot.logical_key]);
        for(const row of rows)affectedKnowledge.push(...await this.withdrawVersionCopies(client,namespace,row.source));
      }else affectedKnowledge=await this.withdrawVersionCopies(client,namespace,id);
    },[{...namespace,visibility:"project_shared"}]);
    await this.repairKnowledge(namespace,affectedKnowledge);
  }

  async revokeCopies(namespace:Namespace,id:string){
    const {rows:[copy]}=await this.wiki.pool.query(`SELECT provenance FROM ${schema}.graph_session_origins WHERE ns=$1 AND source=$2`,[namespaceKey(namespace),id]);
    if(copy){
      const provenance=SessionSourceSchema.parse(copy.provenance),original={...namespace,botId:provenance.botId,visibility:"bot_private" as const};
      const {rows:[source]}=await this.wiki.pool.query(`SELECT source FROM ${schema}.graph_session_origins WHERE ns=$1 AND provenance=$2::jsonb`,[namespaceKey(original),JSON.stringify(provenance)]);
      if(source)return this.revoke(original,source.source);
    }
    return this.revoke(namespace,id);
  }

  async repairKnowledge(ns: Namespace, ids: string[]) {
    if (!ids.length) return true;
    const report = await repairCanonicalKnowledge(new V2RetrievalStore(this.wiki),ns,{apply:true,subjectIds:ids});
    if (report.failed) console.error(JSON.stringify({event:"canonical_knowledge_repair",failed:report.failed,reason:"retry_maintenance_command"}));
    return !report.failed;
  }

  async withdraw(client: PoolClient, namespace: Namespace, id: string) {
      const ns = namespaceKey(namespace);
      const { rows } = await client.query<{ bot: string }>(`SELECT bot FROM ${schema}.graph_sources WHERE ns=$1 AND id=$2`, [ns, id]);
      if (!rows.length) throw new Error("Unknown source in namespace");
      if (namespace.visibility === "bot_private" && rows.some(row => row.bot !== namespace.botId)) throw new Error("Source outside owning scope");
      await client.query(`UPDATE ${schema}.graph_sources SET deleted=true WHERE ns=$1 AND id=$2`, [ns, id]);
      const affectedKnowledge = await runKnowledgeSteps(postgresGraphConnection(client),invalidateSourceKnowledge(ns,id,false));
      const pages = await revokeGraph(postgresGraphConnection(client),ns,id);
      await client.query(`DELETE FROM ${schema}.graph_pages WHERE ns=$1 AND page=ANY($2::text[])`,[ns,pages]);
      await client.query(`DELETE FROM ${schema}.graph_edges WHERE ns=$1 AND target=ANY($2::text[])`,[ns,pages]);
      // Provenance is indexed at publication, so withdrawal never downloads objects under SQL locks.
      const withdrawn = await client.query<{ page: string }>(`DELETE FROM ${schema}.graph_pages p WHERE p.ns=$1 AND EXISTS (
        SELECT 1 FROM ${schema}.graph_revision_provenance r WHERE r.ns=p.ns AND r.page=p.page AND r.revision=p.revision
        AND (r.provenance->>'sourceId'=$2 OR r.provenance IN (
          SELECT provenance FROM ${schema}.graph_session_origins WHERE ns=$1 AND source=$2::uuid))) RETURNING p.page`, [ns, id]);
      await client.query(`UPDATE ${schema}.graph_jobs SET state='cancelled',token=NULL,lease=NULL
        WHERE ns=$1 AND source=$2 AND state IN ('pending','running','failed','completed','needs_review')`, [ns, id]);
      await client.query(`DELETE FROM ${schema}.graph_edges WHERE ns=$1 AND target=ANY($2::text[])`,
        [ns, withdrawn.rows.map(row => row.page)]);
      return affectedKnowledge;
  }
}
