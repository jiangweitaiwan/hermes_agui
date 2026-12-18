import type { PoolClient } from "pg";
import type { Namespace } from "./types";
import type { Subject, Attribute } from "./graph-types";
import { AttributeSchema } from "./graph-types";
import { WikiStateClaimSchema, type WikiStateClaim, type MergeDecisionRecord } from "./graph-types";
import type { ValidatedRewrite } from "./dreaming-rewriter";
import type { MergeCommitHandler } from "./dreaming-worker";
import { renderV5Wiki } from "./wiki-renderer";
import { WikiStore, namespaceKey } from "./wiki-store";
import { PostgresWikiStore } from "./postgres-wiki-store";
import { decode, type V2RetrievalStore } from "./graph-retrieval-store";
import { sqliteGraphConnection, postgresGraphConnection, type GraphConnection } from "./graph-store";
import { activeFlag } from "./canonical-store";
import type { Provenance } from "./provenance";

/**
 * Atomic Merge Commit Coordinator (Part 3):
 * - Locks both canonical roots in deterministic sorted order (prevents deadlocks).
 * - Re-verifies neither root is already redirected and both have live sources.
 * - Atomically flattens all redirects (loser + loser's existing members -> winner).
 * - Publishes the merged canonical Wiki page (union of attributes, states, aliases, provenance)
 *   in the exact same transaction as redirects, merge decision, and loser vector invalidation.
 * - Supports controlled undoMerge() to revert a merge decision safely.
 */
export class DreamingMerger implements MergeCommitHandler {
  constructor(readonly store: V2RetrievalStore) {}

  async commitMerge(
    ns: Namespace,
    decision: MergeDecisionRecord,
    winner: Subject,
    loser: Subject,
    rewrite: ValidatedRewrite,
  ): Promise<void> {
    if (winner.subjectId === loser.subjectId) {
      throw new Error("Self-merge is forbidden");
    }
    const nsKey = namespaceKey(ns);
    const isSqlite = this.store.wiki instanceof WikiStore;
    const active = activeFlag(isSqlite);
    const activeVal = isSqlite ? 1 : true;

    // Prepare merged Wiki page content from current live member data before atomic CAS import
    const prep = await this.store.connection(async db => {
      const loserMembers = await db.rows(
        `SELECT subject_id FROM graph_subject_redirects WHERE ns=$1 AND canonical_subject_id=$2 AND active=${active}`,
        [nsKey, loser.subjectId],
      );
      const winnerMembers = await db.rows(
        `SELECT subject_id FROM graph_subject_redirects WHERE ns=$1 AND canonical_subject_id=$2 AND active=${active}`,
        [nsKey, winner.subjectId],
      );
      const allMemberIds = [
        ...new Set([
          winner.subjectId,
          loser.subjectId,
          ...winnerMembers.map(r => String(r.subject_id)),
          ...loserMembers.map(r => String(r.subject_id)),
        ]),
      ];
      const ph = allMemberIds.map((_, i) => `$${i + 2}`).join(",");

      const attrRows = await db.rows(
        `SELECT a.data FROM graph_subject_attribute_evidence a
         JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
         WHERE a.ns=$1 AND a.subject_id IN (${ph}) AND NOT d.deleted ORDER BY a.attribute_id LIMIT 256`,
        [nsKey, ...allMemberIds],
      );
      const stateRows = await db.rows(
        `SELECT s.data FROM graph_subject_state_evidence s
         JOIN document_sources d ON d.ns=s.ns AND d.id=s.source_id AND d.version=s.source_version
         WHERE s.ns=$1 AND s.subject_id IN (${ph}) AND NOT d.deleted ORDER BY s.state_id LIMIT 256`,
        [nsKey, ...allMemberIds],
      );
      const aliasSourceRows = await db.rows(
        `SELECT DISTINCT a.source_id, a.source_version FROM graph_subject_aliases a
         JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
         WHERE a.ns=$1 AND a.subject_id IN (${ph}) AND NOT d.deleted ORDER BY a.source_id, a.source_version LIMIT 64`,
        [nsKey, ...allMemberIds],
      );
      return {
        loserMemberIds: loserMembers.map(r => String(r.subject_id)),
        attributes: attrRows.map(r => AttributeSchema.parse(decode(r.data))),
        states: stateRows.map(r => WikiStateClaimSchema.parse(decode(r.data))),
        sourceRefs: aliasSourceRows.map(r => ({ id: String(r.source_id), version: Number(r.source_version) })),
      };
    });

    const sources: Provenance[] = [];
    for (const ref of prep.sourceRefs) {
      const raw = await this.store.source(ns, ref.id, ref.version);
      if (!await this.store.allowed(ns, raw)) continue;
      sources.push(
        raw.provenance ?? {
          kind: "document",
          botId: raw.botId ?? ns.botId,
          sourceId: raw.id,
          version: raw.version,
          hash: raw.hash,
          title: raw.title,
        },
      );
    }
    if (!sources.length) throw new Error("No authorized live sources for merge commit");

    const currentActive = isSqlite
      ? (() => {
          const w = this.store.wiki as WikiStore;
          const row = w.active(nsKey, winner.wikiPageId);
          return row ? { page: w.read(row), revision: row.revision } : undefined;
        })()
      : await (async () => {
          const w = this.store.wiki as PostgresWikiStore;
          const row = await w.active(nsKey, winner.wikiPageId);
          return row ? { page: await w.read(row), revision: row.revision } : undefined;
        })();

    const rendered = renderV5Wiki(
      winner,
      prep.attributes,
      prep.states,
      [...(currentActive?.page.sources ?? []), ...sources],
      currentActive,
      {
        canonicalName: rewrite.canonicalName,
        aliases: rewrite.aliases,
        summary: rewrite.output.summary,
        rewrittenAttributes: rewrite.output.attributeSections.map(s => ({ kind: s.kind, text: s.text })),
      },
    );

    const now = new Date().toISOString();
    const sortedPair = [winner.subjectId, loser.subjectId].sort();

    const applyInTx = async (db: GraphConnection, forUpdate: boolean) => {
      // 1. Lock both roots in deterministic sorted order to prevent deadlocks
      const lockSuffix = forUpdate ? " FOR UPDATE" : "";
      const locked = await db.rows(
        `SELECT subject_id FROM graph_subjects WHERE ns=$1 AND subject_id IN ($2,$3) ORDER BY subject_id${lockSuffix}`,
        [nsKey, sortedPair[0], sortedPair[1]],
      );
      if (locked.length !== 2) throw new Error("Merge root subject missing");

      // 2. Re-verify neither root is already redirected (prevents concurrent race & cycles)
      const existingRedirects = await db.rows(
        `SELECT subject_id, canonical_subject_id FROM graph_subject_redirects
         WHERE ns=$1 AND subject_id IN ($2,$3) AND active=${active}`,
        [nsKey, sortedPair[0], sortedPair[1]],
      );
      if (existingRedirects.length > 0) {
        throw new Error("Merge aborted: one of the subjects was concurrently redirected");
      }

      // 3. Re-verify both sides still have live source-backed aliases
      for (const sid of [winner.subjectId, loser.subjectId]) {
        const live = await db.rows(
          `SELECT 1 FROM graph_subject_aliases a
           JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
           WHERE a.ns=$1 AND a.subject_id=$2 AND NOT d.deleted LIMIT 1`,
          [nsKey, sid],
        );
        if (!live.length) throw new Error(`Merge aborted: subject ${sid} has no live sources`);
      }

      // 4. Find all current active members of loser (for flat redirect update)
      const currentLoserMembers = await db.rows(
        `SELECT subject_id FROM graph_subject_redirects WHERE ns=$1 AND canonical_subject_id=$2 AND active=${active}`,
        [nsKey, loser.subjectId],
      );
      const toRedirect = [...new Set([loser.subjectId, ...currentLoserMembers.map(r => String(r.subject_id))])];
      if (toRedirect.includes(winner.subjectId)) {
        throw new Error("Redirect cycle detected during merge commit");
      }

      // 5. Persist committed merge decision record
      const committedRecord: MergeDecisionRecord = {
        ...decision,
        winnerSubjectId: winner.subjectId,
        loserSubjectId: loser.subjectId,
        status: "committed",
        mergedMembers: toRedirect,
        updatedAt: now,
      };
      await db.rows(
        `INSERT INTO graph_merge_decisions
         (ns,decision_id,pair_key,left_subject_id,right_subject_id,winner_subject_id,loser_subject_id,left_revision,right_revision,decision,status,score,verifier_fingerprint,data,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (ns,decision_id) DO UPDATE SET status=excluded.status, data=excluded.data, updated_at=excluded.updated_at`,
        [
          nsKey, committedRecord.decisionId, committedRecord.pairKey,
          committedRecord.leftSubjectId, committedRecord.rightSubjectId,
          winner.subjectId, loser.subjectId,
          committedRecord.leftRevision, committedRecord.rightRevision,
          committedRecord.decision, "committed", committedRecord.score,
          committedRecord.verifierFingerprint, JSON.stringify(committedRecord),
          committedRecord.createdAt, now,
        ],
      );

      // 6. Atomically upsert flat redirects for loser and all of loser's existing members
      for (const memberId of toRedirect) {
        await db.rows(
          `INSERT INTO graph_subject_redirects (ns,subject_id,canonical_subject_id,merge_decision_id,active,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (ns,subject_id) DO UPDATE SET
             canonical_subject_id=excluded.canonical_subject_id,
             merge_decision_id=excluded.merge_decision_id,
             active=excluded.active,
             updated_at=excluded.updated_at`,
          [nsKey, memberId, winner.subjectId, committedRecord.decisionId, activeVal, now],
        );
      }

      // 7. Invalidate loser's active identity embedding so it never appears in candidate search
      await db.rows(
        `DELETE FROM graph_wiki_identity_embeddings WHERE ns=$1 AND subject_id=$2`,
        [nsKey, loser.subjectId],
      );
    };

    // Execute Wiki page publication + redirect/decision commit in ONE atomic transaction
    if (isSqlite) {
      const wiki = this.store.wiki as WikiStore;
      const runSync = () => {
        const db = sqliteGraphConnection(wiki.db);
        // sqliteGraphConnection executes synchronously inside async wrapper; use wiki.db directly for strict sync tx
        const locked = wiki.db.prepare(
          `SELECT subject_id FROM graph_subjects WHERE ns=? AND subject_id IN (?,?) ORDER BY subject_id`,
        ).all(nsKey, sortedPair[0], sortedPair[1]);
        if (locked.length !== 2) throw new Error("Merge root subject missing");

        const existingRedirects = wiki.db.prepare(
          `SELECT subject_id FROM graph_subject_redirects WHERE ns=? AND subject_id IN (?,?) AND active=1`,
        ).all(nsKey, sortedPair[0], sortedPair[1]);
        if (existingRedirects.length > 0) throw new Error("Merge aborted: one of the subjects was concurrently redirected");

        for (const sid of [winner.subjectId, loser.subjectId]) {
          const live = wiki.db.prepare(
            `SELECT 1 FROM graph_subject_aliases a
             JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
             WHERE a.ns=? AND a.subject_id=? AND NOT d.deleted LIMIT 1`,
          ).all(nsKey, sid);
          if (!live.length) throw new Error(`Merge aborted: subject ${sid} has no live sources`);
        }

        const currentLoserMembers = wiki.db.prepare(
          `SELECT subject_id FROM graph_subject_redirects WHERE ns=? AND canonical_subject_id=? AND active=1`,
        ).all(nsKey, loser.subjectId);
        const toRedirect = [...new Set([loser.subjectId, ...currentLoserMembers.map((r: any) => String(r.subject_id))])];
        if (toRedirect.includes(winner.subjectId)) throw new Error("Redirect cycle detected during merge commit");

        const committedRecord: MergeDecisionRecord = {
          ...decision,
          winnerSubjectId: winner.subjectId,
          loserSubjectId: loser.subjectId,
          status: "committed",
          mergedMembers: toRedirect,
          updatedAt: now,
        };
        wiki.db.prepare(
          `INSERT INTO graph_merge_decisions
           (ns,decision_id,pair_key,left_subject_id,right_subject_id,winner_subject_id,loser_subject_id,left_revision,right_revision,decision,status,score,verifier_fingerprint,data,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT (ns,decision_id) DO UPDATE SET status=excluded.status, data=excluded.data, updated_at=excluded.updated_at`,
        ).run(
          nsKey, committedRecord.decisionId, committedRecord.pairKey,
          committedRecord.leftSubjectId, committedRecord.rightSubjectId,
          winner.subjectId, loser.subjectId,
          committedRecord.leftRevision, committedRecord.rightRevision,
          committedRecord.decision, "committed", committedRecord.score,
          committedRecord.verifierFingerprint, JSON.stringify(committedRecord),
          committedRecord.createdAt, now,
        );

        const upsertRedirect = wiki.db.prepare(
          `INSERT INTO graph_subject_redirects (ns,subject_id,canonical_subject_id,merge_decision_id,active,updated_at)
           VALUES (?,?,?,?,1,?)
           ON CONFLICT (ns,subject_id) DO UPDATE SET
             canonical_subject_id=excluded.canonical_subject_id,
             merge_decision_id=excluded.merge_decision_id,
             active=1,
             updated_at=excluded.updated_at`,
        );
        for (const memberId of toRedirect) {
          upsertRedirect.run(nsKey, memberId, winner.subjectId, committedRecord.decisionId, now);
        }
        wiki.db.prepare(`DELETE FROM graph_wiki_identity_embeddings WHERE ns=? AND subject_id=?`).run(nsKey, loser.subjectId);
        void db;
      };
      if (rendered) wiki.import(ns, [rendered], runSync);
      else wiki.transaction(runSync);
    } else {
      const wiki = this.store.wiki as PostgresWikiStore;
      const runPg = async (client: PoolClient) => applyInTx(postgresGraphConnection(client), true);
      if (rendered) await wiki.import(ns, [rendered], runPg);
      else await wiki.transaction(ns, runPg);
    }
  }

  /** Controlled undo of a committed merge decision: deactivates its redirects and clears stale identity vectors. */
  async undoMerge(ns: Namespace, decisionId: string): Promise<boolean> {
    const nsKey = namespaceKey(ns);
    const isSqlite = this.store.wiki instanceof WikiStore;
    const inactiveVal = isSqlite ? 0 : false;
    const now = new Date().toISOString();

    return this.store.connection(async db => {
      const rows = await db.rows(
        `SELECT winner_subject_id, loser_subject_id, status FROM graph_merge_decisions WHERE ns=$1 AND decision_id=$2`,
        [nsKey, decisionId],
      );
      if (!rows.length || rows[0].status !== "committed") return false;
      const winnerId = rows[0].winner_subject_id ? String(rows[0].winner_subject_id) : undefined;
      const loserId = rows[0].loser_subject_id ? String(rows[0].loser_subject_id) : undefined;

      await db.rows(
        `UPDATE graph_subject_redirects SET active=$3, updated_at=$4 WHERE ns=$1 AND merge_decision_id=$2`,
        [nsKey, decisionId, inactiveVal, now],
      );
      await db.rows(
        `UPDATE graph_merge_decisions SET status='reverted', updated_at=$3 WHERE ns=$1 AND decision_id=$2`,
        [nsKey, decisionId, now],
      );
      for (const sid of [winnerId, loserId].filter(Boolean) as string[]) {
        await db.rows(`DELETE FROM graph_wiki_identity_embeddings WHERE ns=$1 AND subject_id=$2`, [nsKey, sid]);
      }
      return true;
    });
  }
}
