import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CompilerLLM } from "./compiler";
import type { Namespace } from "./types";
import { digest, namespaceKey } from "./wiki-store";
import { decode, type V2RetrievalStore } from "./graph-retrieval-store";
import { WikiIdentityVectorIndex } from "./wiki-identity-embedding";
import { verifyWikiPair, type VerifierWikiSnapshot } from "./dreaming-verifier";
import { rewriteMergedWiki, type ValidatedRewrite } from "./dreaming-rewriter";
import { SubjectSchema, AttributeSchema, type Subject, type Attribute } from "./graph-types";
import { WikiStateClaimSchema, type WikiStateClaim, type MergeDecisionRecord } from "./graph-types";
import { taskFingerprint } from "../llm/config";

export const DreamingConfigSchema = z.object({
  enabled: z.boolean().default(false),
  apply: z.boolean().default(false),
  topK: z.number().int().min(1).max(20).default(5),
  similarityThreshold: z.number().min(0).max(1).default(0.75),
  maxVerifiersPerJob: z.number().int().min(1).max(20).default(5),
  leaseMs: z.number().int().min(1000).max(300000).default(30000),
  maxAttempts: z.number().int().min(1).max(10).default(3),
}).strict();

export type DreamingConfig = z.infer<typeof DreamingConfigSchema>;

export interface MergeCommitHandler {
  commitMerge(
    ns: Namespace,
    decision: MergeDecisionRecord,
    winner: Subject,
    loser: Subject,
    rewrite: ValidatedRewrite,
  ): Promise<void>;
}

export interface DreamingHealth {
  pending: number;
  running: number;
  completed: number;
  failed: number;
  decisions: { same: number; different: number; uncertain: number; committed: number; dryRun: number };
}

/**
 * Durable Dreaming Worker:
 * 1. Claims pending/expired-lease dreaming jobs in a single namespace.
 * 2. Computes Wiki Identity Embedding for the active canonical subject.
 * 3. Runs bounded in-namespace candidate search (topK, threshold).
 * 4. Checks pair-revision cache and invokes Verifier (bounded by maxVerifiersPerJob).
 * 5. On "same": runs Rewriter and either records dry_run proposal (apply=false) or delegates to atomic MergeCommitHandler (apply=true).
 */
export class DreamingWorker {
  readonly config: DreamingConfig;
  constructor(
    readonly store: V2RetrievalStore,
    readonly identityIndex: WikiIdentityVectorIndex,
    readonly llm: CompilerLLM,
    config: Partial<DreamingConfig> = {},
    readonly commitHandler?: MergeCommitHandler,
  ) {
    this.config = DreamingConfigSchema.parse(config);
  }

  private activeSql(): string {
    return this.store.local ? "active = 1" : "active = true";
  }

  private async loadSnapshot(ns: Namespace, subjectId: string, revision: string): Promise<VerifierWikiSnapshot | undefined> {
    const nsKey = namespaceKey(ns);
    const active = this.activeSql();
    return this.store.connection(async db => {
      const subRows = await db.rows(`SELECT data FROM graph_subjects WHERE ns=$1 AND subject_id=$2`, [nsKey, subjectId]);
      if (!subRows.length) return undefined;
      const subject = SubjectSchema.parse(decode(subRows[0].data));

      const memberRows = await db.rows(
        `SELECT subject_id FROM graph_subject_redirects WHERE ns=$1 AND canonical_subject_id=$2 AND ${active}`,
        [nsKey, subjectId],
      );
      const memberIds = [subjectId, ...memberRows.map(r => String(r.subject_id))];
      const ph = memberIds.map((_, i) => `$${i + 2}`).join(",");

      const aliasRows = await db.rows(
        `SELECT DISTINCT a.alias_normalized FROM graph_subject_aliases a
         JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
         WHERE a.ns=$1 AND a.subject_id IN (${ph}) AND NOT d.deleted ORDER BY a.alias_normalized LIMIT 64`,
        [nsKey, ...memberIds],
      );
      if (!aliasRows.length) return undefined;

      const attrRows = await db.rows(
        `SELECT a.data FROM graph_subject_attribute_evidence a
         JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
         WHERE a.ns=$1 AND a.subject_id IN (${ph}) AND NOT d.deleted ORDER BY a.attribute_id LIMIT 128`,
        [nsKey, ...memberIds],
      );
      const stateRows = await db.rows(
        `SELECT s.data FROM graph_subject_state_evidence s
         JOIN document_sources d ON d.ns=s.ns AND d.id=s.source_id AND d.version=s.source_version
         WHERE s.ns=$1 AND s.subject_id IN (${ph}) AND NOT d.deleted ORDER BY s.state_id LIMIT 128`,
        [nsKey, ...memberIds],
      );
      let parentName: string | undefined;
      if (subject.parentSubjectId) {
        const pRows = await db.rows(`SELECT canonical_name FROM graph_subjects WHERE ns=$1 AND subject_id=$2`, [nsKey, subject.parentSubjectId]);
        if (pRows.length) parentName = String(pRows[0].canonical_name);
      }

      return {
        subject,
        aliases: aliasRows.map(r => String(r.alias_normalized)),
        attributes: attrRows.map(r => AttributeSchema.parse(decode(r.data))),
        states: stateRows.map(r => WikiStateClaimSchema.parse(decode(r.data))),
        revision,
        parentName,
      };
    });
  }

  /** Deterministic winner selection: earlier created_at wins, tie-broken by subject_id. LLM never selects DB IDs. */
  private async pickWinner(ns: Namespace, a: Subject, b: Subject): Promise<{ winner: Subject; loser: Subject }> {
    const rows = await this.store.connection(db =>
      db.rows(
        `SELECT subject_id, created_at FROM graph_subjects WHERE ns=$1 AND subject_id IN ($2,$3)`,
        [namespaceKey(ns), a.subjectId, b.subjectId],
      ),
    );
    const created = new Map(rows.map(r => [String(r.subject_id), String(r.created_at)]));
    const ca = created.get(a.subjectId) ?? "";
    const cb = created.get(b.subjectId) ?? "";
    const aWins = ca !== cb ? ca < cb : a.subjectId < b.subjectId;
    return aWins ? { winner: a, loser: b } : { winner: b, loser: a };
  }

  /** Claim one due pending or expired-lease dreaming job in ns. */
  async claimNext(ns: Namespace): Promise<{ jobKey: string; subjectId: string; revision: string; attempts: number; leaseToken: string } | undefined> {
    const nsKey = namespaceKey(ns);
    const now = new Date().toISOString();
    const leaseUntil = new Date(Date.now() + this.config.leaseMs).toISOString();
    const token = randomUUID();

    return this.store.connection(async db => {
      const due = await db.rows(
        `SELECT job_key, subject_id, revision, attempts FROM graph_dreaming_jobs
         WHERE ns=$1 AND ((status='pending' AND next_attempt_at <= $2) OR (status='running' AND lease_until <= $3))
         ORDER BY created_at ASC, job_key ASC LIMIT 1`,
        [nsKey, now, now],
      );
      if (!due.length) return undefined;
      const row = due[0];
      const nextAttempts = Number(row.attempts) + 1;
      await db.rows(
        `UPDATE graph_dreaming_jobs SET status='running', attempts=$3, lease_token=$4, lease_until=$5, updated_at=$6
         WHERE ns=$1 AND job_key=$2 AND ((status='pending' AND next_attempt_at <= $7) OR (status='running' AND lease_until <= $8))`,
        [nsKey, row.job_key, nextAttempts, token, leaseUntil, now, now, now],
      );
      const check = await db.rows(
        `SELECT lease_token FROM graph_dreaming_jobs WHERE ns=$1 AND job_key=$2`,
        [nsKey, row.job_key],
      );
      if (!check.length || check[0].lease_token !== token) return undefined;
      return {
        jobKey: String(row.job_key),
        subjectId: String(row.subject_id),
        revision: String(row.revision),
        attempts: nextAttempts,
        leaseToken: token,
      };
    });
  }

  /** Run a single dreaming job in ns. Returns true if a job was processed. */
  async runNext(ns: Namespace, signal = new AbortController().signal): Promise<boolean> {
    signal.throwIfAborted();
    const job = await this.claimNext(ns);
    if (!job) return false;
    const nsKey = namespaceKey(ns);

    try {
      // 1. Ensure target and existing canonical subjects have fresh identity vectors
      await this.identityIndex.update(ns, signal, 64);
      const indexed = await this.identityIndex.indexSubject(ns, job.subjectId, signal);
      if (!indexed) {
        // Subject was already merged/redirected or revoked -> mark job completed
        await this.finishJob(nsKey, job.jobKey, job.leaseToken, "completed");
        return true;
      }

      // 2. Candidate search (in-namespace, active canonical only)
      const candidates = await this.identityIndex.searchCandidates(
        ns,
        job.subjectId,
        indexed.vector,
        this.config.topK,
        this.config.similarityThreshold,
      );

      const verifierFp = taskFingerprint();
      let verifierCalls = 0;

      for (const candidate of candidates) {
        signal.throwIfAborted();
        if (verifierCalls >= this.config.maxVerifiersPerJob) break;

        // Re-check target is still canonical (may have merged on an earlier candidate)
        const targetSnap = await this.loadSnapshot(ns, job.subjectId, indexed.revision);
        const candSnap = await this.loadSnapshot(ns, candidate.subject.subjectId, candidate.revision);
        if (!targetSnap || !candSnap) continue;

        const [leftSnap, rightSnap] =
          targetSnap.subject.subjectId < candSnap.subject.subjectId ? [targetSnap, candSnap] : [candSnap, targetSnap];
        const pairKey = `${leftSnap.subject.subjectId}::${rightSnap.subject.subjectId}`;

        // 3. Pair-revision cache lookup (avoid repeated LLM spend for unchanged revisions)
        const cached = await this.store.connection(db =>
          db.rows(
            `SELECT decision, status FROM graph_merge_decisions
             WHERE ns=$1 AND pair_key=$2 AND left_revision=$3 AND right_revision=$4 AND verifier_fingerprint=$5
             ORDER BY created_at DESC LIMIT 1`,
            [nsKey, pairKey, leftSnap.revision, rightSnap.revision, verifierFp],
          ),
        );
        if (cached.length && cached[0].status !== "failed") continue;

        // 4. Invoke Verifier
        verifierCalls++;
        const verified = await verifyWikiPair(this.llm, leftSnap, rightSnap, signal);
        const now = new Date().toISOString();
        const decisionId = `merge_${digest(JSON.stringify([nsKey, pairKey, leftSnap.revision, rightSnap.revision, verifierFp, now])).slice(0, 32)}`;

        if (verified.decision !== "same") {
          const record: MergeDecisionRecord = {
            decisionId,
            pairKey,
            leftSubjectId: leftSnap.subject.subjectId,
            rightSubjectId: rightSnap.subject.subjectId,
            leftRevision: leftSnap.revision,
            rightRevision: rightSnap.revision,
            decision: verified.decision,
            status: "skipped",
            score: candidate.score,
            verifierFingerprint: verifierFp,
            reason: verified.reason,
            supportingEvidenceRefs: verified.supportingEvidenceRefs,
            leftEvidenceRefs: verified.leftEvidenceRefs,
            rightEvidenceRefs: verified.rightEvidenceRefs,
            createdAt: now,
            updatedAt: now,
          };
          await this.saveDecision(nsKey, record);
          continue;
        }

        // 5. Verified "same": deterministic winner + Rewriter
        const { winner, loser } = await this.pickWinner(ns, leftSnap.subject, rightSnap.subject);
        const mergedAttrs: Attribute[] = [...leftSnap.attributes, ...rightSnap.attributes];
        const mergedAliases = [...new Set([...leftSnap.aliases, ...rightSnap.aliases])];

        let rewrite: ValidatedRewrite;
        try {
          rewrite = await rewriteMergedWiki(this.llm, { winner, loser, attributes: mergedAttrs, aliases: mergedAliases }, signal);
        } catch (err) {
          const record: MergeDecisionRecord = {
            decisionId,
            pairKey,
            leftSubjectId: leftSnap.subject.subjectId,
            rightSubjectId: rightSnap.subject.subjectId,
            winnerSubjectId: winner.subjectId,
            loserSubjectId: loser.subjectId,
            leftRevision: leftSnap.revision,
            rightRevision: rightSnap.revision,
            decision: "same",
            status: "failed",
            score: candidate.score,
            verifierFingerprint: verifierFp,
            reason: verified.reason,
            supportingEvidenceRefs: verified.supportingEvidenceRefs,
            leftEvidenceRefs: verified.leftEvidenceRefs,
            rightEvidenceRefs: verified.rightEvidenceRefs,
            error: err instanceof Error ? err.message : "Rewriter failed",
            createdAt: now,
            updatedAt: now,
          };
          await this.saveDecision(nsKey, record);
          continue;
        }

        const record: MergeDecisionRecord = {
          decisionId,
          pairKey,
          leftSubjectId: leftSnap.subject.subjectId,
          rightSubjectId: rightSnap.subject.subjectId,
          winnerSubjectId: winner.subjectId,
          loserSubjectId: loser.subjectId,
          leftRevision: leftSnap.revision,
          rightRevision: rightSnap.revision,
          decision: "same",
          status: this.config.apply && this.commitHandler ? "committed" : "dry_run",
          score: candidate.score,
          verifierFingerprint: verifierFp,
          reason: verified.reason,
          supportingEvidenceRefs: verified.supportingEvidenceRefs,
          leftEvidenceRefs: verified.leftEvidenceRefs,
          rightEvidenceRefs: verified.rightEvidenceRefs,
          rewriterArtifact: rewrite.output,
          createdAt: now,
          updatedAt: now,
        };

        if (this.config.apply && this.commitHandler) {
          await this.commitHandler.commitMerge(ns, record, winner, loser, rewrite);
          // Re-index winner identity vector and remove loser vector
          await this.identityIndex.removeSubject(ns, loser.subjectId);
          await this.identityIndex.indexSubject(ns, winner.subjectId, signal);
          // Stop iterating if target became the loser
          if (loser.subjectId === job.subjectId) break;
        } else {
          await this.saveDecision(nsKey, record);
        }
      }

      await this.finishJob(nsKey, job.jobKey, job.leaseToken, "completed");
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : "dreaming_failed";
      const now = new Date();
      const nextStatus = job.attempts >= this.config.maxAttempts ? "failed" : "pending";
      const backoffMs = Math.min(60000, Math.pow(2, job.attempts) * 1000);
      await this.store.connection(db =>
        db.rows(
          `UPDATE graph_dreaming_jobs SET status=$3, lease_token=NULL, lease_until=NULL, next_attempt_at=$4, last_error=$5, updated_at=$6
           WHERE ns=$1 AND job_key=$2 AND lease_token=$7`,
          [nsKey, job.jobKey, nextStatus, new Date(now.getTime() + backoffMs).toISOString(), msg.slice(0, 1000), now.toISOString(), job.leaseToken],
        ),
      );
      return true;
    }
  }

  /** Drain all due dreaming jobs in ns (bounded). */
  async drain(ns: Namespace, signal = new AbortController().signal, maxJobs = 64): Promise<number> {
    let processed = 0;
    while (processed < maxJobs && (await this.runNext(ns, signal))) processed++;
    return processed;
  }

  private async saveDecision(nsKey: string, r: MergeDecisionRecord) {
    await this.store.connection(db =>
      db.rows(
        `INSERT INTO graph_merge_decisions
         (ns,decision_id,pair_key,left_subject_id,right_subject_id,winner_subject_id,loser_subject_id,left_revision,right_revision,decision,status,score,verifier_fingerprint,data,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (ns,decision_id) DO UPDATE SET status=excluded.status, data=excluded.data, updated_at=excluded.updated_at`,
        [
          nsKey, r.decisionId, r.pairKey, r.leftSubjectId, r.rightSubjectId,
          r.winnerSubjectId ?? null, r.loserSubjectId ?? null,
          r.leftRevision, r.rightRevision, r.decision, r.status, r.score,
          r.verifierFingerprint, JSON.stringify(r), r.createdAt, r.updatedAt,
        ],
      ),
    );
  }

  private async finishJob(nsKey: string, jobKey: string, token: string, status: "completed" | "failed") {
    await this.store.connection(db =>
      db.rows(
        `UPDATE graph_dreaming_jobs SET status=$3, lease_token=NULL, lease_until=NULL, updated_at=$4
         WHERE ns=$1 AND job_key=$2 AND lease_token=$5`,
        [nsKey, jobKey, status, new Date().toISOString(), token],
      ),
    );
  }

  async health(ns: Namespace): Promise<DreamingHealth> {
    const nsKey = namespaceKey(ns);
    const [jobRows, decRows] = await this.store.connection(async db => [
      await db.rows(`SELECT status, count(*) AS cnt FROM graph_dreaming_jobs WHERE ns=$1 GROUP BY status`, [nsKey]),
      await db.rows(`SELECT decision, status, count(*) AS cnt FROM graph_merge_decisions WHERE ns=$1 GROUP BY decision, status`, [nsKey]),
    ]);
    const h: DreamingHealth = {
      pending: 0, running: 0, completed: 0, failed: 0,
      decisions: { same: 0, different: 0, uncertain: 0, committed: 0, dryRun: 0 },
    };
    for (const r of jobRows) {
      const s = String(r.status) as keyof Pick<DreamingHealth, "pending" | "running" | "completed" | "failed">;
      if (s in h) h[s] = Number(r.cnt);
    }
    for (const r of decRows) {
      const cnt = Number(r.cnt);
      const d = String(r.decision) as "same" | "different" | "uncertain";
      if (d in h.decisions) h.decisions[d] += cnt;
      if (r.status === "committed") h.decisions.committed += cnt;
      if (r.status === "dry_run") h.decisions.dryRun += cnt;
    }
    return h;
  }
}
