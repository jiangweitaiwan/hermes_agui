import type { Namespace } from "./types";
import type { Subject, MergeDecisionRecord } from "./graph-types";
import type { ValidatedRewrite } from "./dreaming-rewriter";
import type { MergeCommitHandler } from "./dreaming-worker";
import { renderCanonicalWiki, sourceProvenance } from "./wiki-renderer";
import { WikiStore, namespaceKey } from "./wiki-store";
import { PostgresWikiStore } from "./postgres-wiki-store";
import type { V2RetrievalStore } from "./graph-retrieval-store";
import { postgresGraphConnection } from "./graph-store";
import { knowledgeSnapshot, snapshotFingerprint, buildCanonicalKnowledge, saveKnowledge, runKnowledgeSteps, runKnowledgeStepsSqlite, type Steps } from "./canonical-wiki-knowledge";
import { repairCanonicalKnowledge } from "./canonical-wiki-repair";

/** Page CAS and evidence snapshot CAS share the existing namespace publication transaction. */
export class DreamingMerger implements MergeCommitHandler {
  constructor(readonly store: V2RetrievalStore) {}
  async commitMerge(ns: Namespace, decision: MergeDecisionRecord, winner: Subject, loser: Subject, rewrite: ValidatedRewrite): Promise<void> {
    if (decision.status === "dry_run") return;
    if (decision.status !== "committed" || decision.decision !== "same" || winner.subjectId === loser.subjectId || !rewrite.evidenceFingerprint) throw new Error("Invalid merge commit contract");
    const nsKey = namespaceKey(ns), sqlite = !!this.store.local;
    const snapshot = await this.store.connection(db => runKnowledgeSteps(db,knowledgeSnapshot(nsKey,winner.subjectId,sqlite,[loser.subjectId])));
    if (!snapshot || snapshot.root.subjectId !== winner.subjectId || snapshotFingerprint(snapshot) !== rewrite.evidenceFingerprint) throw new Error("Merge CAS conflict: stale evidence snapshot");
    const knowledge = buildCanonicalKnowledge(snapshot,rewrite);
    const sources = [];
    for (const i of snapshot.identities) {
      const raw = await this.store.source(ns,i.sourceId,i.version);
      if (!await this.store.allowed(ns,raw)) throw new Error("Unauthorized merge dependency");
      sources.push(sourceProvenance(raw,ns));
    }
    // Validate quotes/ACLs through the same reader before committing any consolidated text.
    for (const sid of [winner.subjectId,loser.subjectId]) {
      const {readCanonicalKnowledge} = await import("./canonical-wiki-knowledge");
      if (!await readCanonicalKnowledge(this.store,ns,sid)) throw new Error("Missing live merge projection");
    }
    const active = await this.store.wiki.active(nsKey,winner.wikiPageId);
    const current = active ? {page:await this.store.wiki.read(active as never),revision:active.revision} : undefined;
    const uniqueSources = [...new Map(sources.map(s => [JSON.stringify(s),s])).values()];
    const rendered = renderCanonicalWiki(knowledge,snapshot.root,snapshot.states,uniqueSources,current);
    const now = new Date().toISOString();
    const apply = function*(forUpdate:boolean): Steps<void> {
      const pair = [winner.subjectId,loser.subjectId].sort();
      const locked = yield {sql:`SELECT subject_id FROM graph_subjects WHERE ns=$1 AND subject_id IN ($2,$3) ORDER BY subject_id${forUpdate ? " FOR UPDATE" : ""}`,args:[nsKey,...pair]};
      if (locked.length !== 2) throw new Error("Merge root missing");
      const redirected = yield {sql:`SELECT subject_id FROM graph_subject_redirects WHERE ns=$1 AND subject_id IN ($2,$3) AND active=${sqlite ? 1 : "true"}`,args:[nsKey,...pair]};
      if (redirected.length) throw new Error("Merge CAS conflict: redirected root");
      const fresh = yield* knowledgeSnapshot(nsKey,winner.subjectId,sqlite,[loser.subjectId]);
      if (!fresh || snapshotFingerprint(fresh) !== rewrite.evidenceFingerprint) throw new Error("Merge CAS conflict: stale evidence snapshot");
      const members = yield {sql:`SELECT subject_id,canonical_subject_id,merge_decision_id,active,updated_at FROM graph_subject_redirects WHERE ns=$1 AND canonical_subject_id=$2 AND active=${sqlite ? 1 : "true"}`,args:[nsKey,loser.subjectId]};
      const toRedirect = [...new Set([loser.subjectId,...members.map(r => String(r.subject_id))])].sort();
      const record = {...decision,winnerSubjectId:winner.subjectId,loserSubjectId:loser.subjectId,status:"committed",mergedMembers:toRedirect,rewriterArtifact:rewrite.output,previousRedirects:members,updatedAt:now};
      yield {sql:`INSERT INTO graph_merge_decisions (ns,decision_id,pair_key,left_subject_id,right_subject_id,winner_subject_id,loser_subject_id,left_revision,right_revision,decision,status,score,verifier_fingerprint,data,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT(ns,decision_id) DO UPDATE SET status=excluded.status,data=excluded.data,updated_at=excluded.updated_at`,args:[nsKey,record.decisionId,record.pairKey,record.leftSubjectId,record.rightSubjectId,winner.subjectId,loser.subjectId,record.leftRevision,record.rightRevision,record.decision,record.status,record.score,record.verifierFingerprint,JSON.stringify(record),record.createdAt,now]};
      for (const id of toRedirect) yield {sql:`INSERT INTO graph_subject_redirects (ns,subject_id,canonical_subject_id,merge_decision_id,active,updated_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(ns,subject_id) DO UPDATE SET canonical_subject_id=excluded.canonical_subject_id,merge_decision_id=excluded.merge_decision_id,active=excluded.active,updated_at=excluded.updated_at`,args:[nsKey,id,winner.subjectId,record.decisionId,sqlite ? 1 : true,now]};
      yield* saveKnowledge(nsKey,knowledge);
      for (const id of toRedirect) {
        yield {sql:`DELETE FROM graph_canonical_wiki_knowledge WHERE ns=$1 AND canonical_subject_id=$2`,args:[nsKey,id]};
        yield {sql:`DELETE FROM graph_wiki_identity_embeddings WHERE ns=$1 AND subject_id=$2`,args:[nsKey,id]};
        yield {sql:`DELETE FROM ${sqlite ? "pages" : "graph_pages"} WHERE ns=$1 AND page=(SELECT wiki_page_id FROM graph_subjects WHERE ns=$2 AND subject_id=$3)`,args:[nsKey,nsKey,id]};
      }
    };
    if (this.store.wiki instanceof WikiStore) {
      const wiki = this.store.wiki, callback = () => runKnowledgeStepsSqlite(wiki.db,apply(false));
      if (rendered) wiki.import(ns,[rendered],callback); else wiki.transaction(callback);
    } else {
      const wiki = this.store.wiki as PostgresWikiStore;
      const callback = async (client: import("pg").PoolClient) => runKnowledgeSteps(postgresGraphConnection(client),apply(true));
      if (rendered) await wiki.import(ns,[rendered],callback); else await wiki.transaction(ns,callback);
    }
  }

  /** Invalidate first, then use the same bounded deterministic repair entry point. */
  async undoMerge(ns: Namespace, decisionId: string): Promise<boolean> {
    const nsKey = namespaceKey(ns), sqlite = !!this.store.local;
    const undo = function*(): Steps<boolean> {
      const rows = yield {sql:`SELECT status FROM graph_merge_decisions WHERE ns=$1 AND decision_id=$2`,args:[nsKey,decisionId]};
      if (rows[0]?.status !== "committed") return false;
      // Flat redirects overwrite earlier ownership. Reverting an older decision with later dependent merges
      // cannot safely split the cluster; require newest-first undo instead of silently producing a partial split.
      const record = yield {sql:`SELECT data FROM graph_merge_decisions WHERE ns=$1 AND decision_id=$2`,args:[nsKey,decisionId]};
      const data = typeof record[0].data === "string" ? JSON.parse(record[0].data) : record[0].data;
      for (const id of data.mergedMembers ?? []) {
        const redirected = yield {sql:`SELECT merge_decision_id FROM graph_subject_redirects WHERE ns=$1 AND subject_id=$2 AND active=${sqlite ? 1 : "true"}`,args:[nsKey,id]};
        if (redirected[0]?.merge_decision_id !== decisionId) throw new Error("Undo dependent merges newest first");
      }
      const affected = yield {sql:`SELECT canonical_subject_id FROM graph_subject_redirects WHERE ns=$1 AND merge_decision_id=$2`,args:[nsKey,decisionId]};
      const ids = [...new Set([data.winnerSubjectId,data.loserSubjectId,...(data.mergedMembers ?? []),...affected.map(r => String(r.canonical_subject_id))])].filter(Boolean) as string[];
      for (const id of ids) {
        yield {sql:`DELETE FROM graph_canonical_wiki_knowledge WHERE ns=$1 AND canonical_subject_id=$2`,args:[nsKey,id]};
        yield {sql:`DELETE FROM graph_wiki_identity_embeddings WHERE ns=$1 AND subject_id=$2`,args:[nsKey,id]};
        yield {sql:`DELETE FROM ${sqlite ? "pages" : "graph_pages"} WHERE ns=$1 AND page=(SELECT wiki_page_id FROM graph_subjects WHERE ns=$2 AND subject_id=$3)`,args:[nsKey,nsKey,id]};
      }
      // Restore the loser's pre-merge cluster: flattened members remain attached to that original root.
      for (const id of data.mergedMembers ?? []) {
        if (id === data.loserSubjectId) yield {sql:`UPDATE graph_subject_redirects SET active=$3,updated_at=$4 WHERE ns=$1 AND subject_id=$2`,args:[nsKey,id,sqlite ? 0 : false,new Date().toISOString()]};
        else {
          const previous = data.previousRedirects?.find((r: any) => r.subject_id === id);
          if (!previous) throw new Error("Missing undo redirect snapshot");
          yield {sql:`UPDATE graph_subject_redirects SET canonical_subject_id=$3,merge_decision_id=$4,updated_at=$5 WHERE ns=$1 AND subject_id=$2`,args:[nsKey,id,previous.canonical_subject_id,previous.merge_decision_id,new Date().toISOString()]};
        }
      }
      yield {sql:`UPDATE graph_merge_decisions SET status='reverted',updated_at=$3 WHERE ns=$1 AND decision_id=$2`,args:[nsKey,decisionId,new Date().toISOString()]};
      return true;
    };
    let changed: boolean;
    if (this.store.wiki instanceof WikiStore) changed = this.store.wiki.transaction(() => runKnowledgeStepsSqlite((this.store.wiki as WikiStore).db,undo()));
    else changed = await this.store.wiki.transaction(ns,client => runKnowledgeSteps(postgresGraphConnection(client),undo()));
    if (changed) {
      let after = "";
      do {
        const report = await repairCanonicalKnowledge(this.store,ns,{apply:true,after});
        if (report.failed) throw new Error("Undo committed; canonical repair required");
        after = report.next ?? "";
      } while (after);
    }
    return changed;
  }
}
