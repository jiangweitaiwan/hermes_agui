import type { GraphConnection } from "./v2-store";
/** Evidence remains immutable. Reads join live source versions; indexes and invalid merges are invalidated synchronously. */
export async function revokeGraph(db: GraphConnection, ns: string, source: string) {
  const attrPages = await db.rows(`SELECT DISTINCT s.wiki_page_id, s.subject_id FROM graph_subject_attribute_evidence a
    JOIN graph_subjects s ON s.ns=a.ns AND s.subject_id=a.subject_id WHERE a.ns=$1 AND a.source_id=$2`, [ns, source]);
  const statePages = await db.rows(`SELECT DISTINCT s.wiki_page_id, s.subject_id FROM graph_subject_state_evidence st
    JOIN graph_subjects s ON s.ns=st.ns AND s.subject_id=st.subject_id WHERE st.ns=$1 AND st.source_id=$2`, [ns, source]);
  const aliasPages = await db.rows(`SELECT DISTINCT s.wiki_page_id, s.subject_id FROM graph_subject_aliases a
    JOIN graph_subjects s ON s.ns=a.ns AND s.subject_id=a.subject_id WHERE a.ns=$1 AND a.source_id=$2`, [ns, source]);

  await db.rows(`DELETE FROM graph_edge_embeddings WHERE ns=$1 AND edge_id IN
    (SELECT edge_id FROM graph_edge_evidence WHERE ns=$2 AND source_id=$3)`, [ns, ns, source]);
  await db.rows(`DELETE FROM graph_event_embeddings WHERE ns=$1 AND event_id IN
    (SELECT event_id FROM graph_event_edge_evidence WHERE ns=$2 AND source_id=$3
     UNION SELECT event_id FROM graph_event_memberships WHERE ns=$4 AND source_id=$5)`, [ns, ns, source, ns, source]);

  const affectedSubjectIds = [...new Set([
    ...attrPages.map(r => String(r.subject_id)),
    ...statePages.map(r => String(r.subject_id)),
    ...aliasPages.map(r => String(r.subject_id)),
  ])];

  const pageIds = new Set<string>([
    ...attrPages.map(r => String(r.wiki_page_id)),
    ...statePages.map(r => String(r.wiki_page_id)),
    ...aliasPages.map(r => String(r.wiki_page_id)),
  ]);

  if (affectedSubjectIds.length) {
    const now = new Date().toISOString();
    // Invalidate wiki identity vectors for affected subjects and any canonical roots they belong to
    for (const sid of affectedSubjectIds) {
      await db.rows(`DELETE FROM graph_wiki_identity_embeddings WHERE ns=$1 AND subject_id=$2`, [ns, sid]);
      const redirs = await db.rows(
        `SELECT canonical_subject_id, merge_decision_id FROM graph_subject_redirects WHERE ns=$1 AND (subject_id=$2 OR canonical_subject_id=$3)`,
        [ns, sid, sid],
      );
      for (const r of redirs) {
        const rootId = String(r.canonical_subject_id);
        const decisionId = String(r.merge_decision_id);
        await db.rows(`DELETE FROM graph_wiki_identity_embeddings WHERE ns=$1 AND subject_id=$2`, [ns, rootId]);
        const rootPages = await db.rows(`SELECT wiki_page_id FROM graph_subjects WHERE ns=$1 AND subject_id=$2`, [ns, rootId]);
        for (const rp of rootPages) pageIds.add(String(rp.wiki_page_id));

        // If the affected subject no longer has any live source-backed alias evidence (source revoked),
        // immediately deactivate affected merge redirects and mark decision reverted (fail closed).
        const remainingLive = await db.rows(
          `SELECT 1 FROM graph_subject_aliases a
           JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
           WHERE a.ns=$1 AND a.subject_id=$2 AND NOT d.deleted AND a.source_id <> $3 LIMIT 1`,
          [ns, sid, source],
        );
        if (!remainingLive.length) {
          await db.rows(
            `UPDATE graph_subject_redirects SET active=(1=0), updated_at=$3 WHERE ns=$1 AND merge_decision_id=$2`,
            [ns, decisionId, now],
          );
          await db.rows(
            `UPDATE graph_merge_decisions SET status='reverted', updated_at=$3 WHERE ns=$1 AND decision_id=$2 AND status='committed'`,
            [ns, decisionId, now],
          );
        }
      }
    }
  }

  return [...pageIds];
}
