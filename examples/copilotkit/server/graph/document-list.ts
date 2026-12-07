import { DocumentIngestor } from "./ingest-queue";
import type { PostgresDocumentIngestor } from "./postgres-ingest-queue";
import type { Namespace } from "./types";
import { namespaceKey } from "./wiki-store";

export interface DocumentSummary {
  sourceId: string; title: string; version: number; ownerBotId: string;
  visibility: Namespace["visibility"]; jobId: string; status: string; canManage: boolean;
}
export interface DocumentList { documents: DocumentSummary[]; nextCursor?: string }
/** Metadata only: no source object downloads or unbounded history scans in the HTTP response. */
export async function listDocuments(queue: DocumentIngestor | PostgresDocumentIngestor, ns: Namespace, after: string, limit: number): Promise<DocumentSummary[]> {
  const key = namespaceKey(ns);
  if (queue instanceof DocumentIngestor) {
    const rows = queue.store.db.prepare(`SELECT s.id AS sourceId,s.title,s.version,v.bot AS ownerBotId,j.id AS jobId,j.state AS status,
      NOT EXISTS (SELECT 1 FROM source_versions x WHERE x.ns=s.ns AND x.source=s.id AND x.bot<>?)
      AND NOT EXISTS (SELECT 1 FROM source_owners o WHERE o.ns=s.ns AND o.source=s.id AND o.bot<>?) AS canManage
      FROM document_sources s JOIN source_versions v ON v.ns=s.ns AND v.source=s.id AND v.version=s.version
      JOIN ingest_jobs j ON j.ns=s.ns AND j.source=s.id AND j.version=s.version
      WHERE s.ns=? AND s.id>? AND s.deleted=0
      AND NOT EXISTS (SELECT 1 FROM document_sources newer WHERE newer.ns=s.ns AND newer.id=s.id AND newer.version>s.version)
      AND NOT EXISTS (SELECT 1 FROM session_origins o WHERE o.ns=s.ns AND o.source=s.id)
      ORDER BY s.id LIMIT ?`).all(ns.botId,ns.botId,key,after,limit);
    return rows.map(row => ({ ...row, canManage: !!row.canManage, visibility: ns.visibility }) as unknown as DocumentSummary);
  }
  const { rows } = await queue.store.pool.query<DocumentSummary>(`SELECT s.id AS "sourceId",s.title,s.version,s.bot AS "ownerBotId",
    j.id AS "jobId",j.state AS status,NOT EXISTS (SELECT 1 FROM hermes_agui_runtime.graph_sources x
      WHERE x.ns=s.ns AND x.id=s.id AND x.bot<>$2) AS "canManage"
    FROM hermes_agui_runtime.graph_sources s JOIN hermes_agui_runtime.graph_jobs j ON j.ns=s.ns AND j.source=s.id AND j.version=s.version
    WHERE s.ns=$1 AND s.id::text>$3 AND NOT s.deleted
    AND NOT EXISTS (SELECT 1 FROM hermes_agui_runtime.graph_sources newer WHERE newer.ns=s.ns AND newer.id=s.id AND newer.version>s.version)
    AND NOT EXISTS (SELECT 1 FROM hermes_agui_runtime.graph_session_origins o WHERE o.ns=s.ns AND o.source=s.id)
    ORDER BY s.id LIMIT $4`, [key,ns.botId,after,limit]);
  return rows.map(row => ({ ...row, visibility: ns.visibility }));
}
