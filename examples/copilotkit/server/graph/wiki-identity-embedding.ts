import { EmbeddingBudgets, type EmbeddingBudgetValues } from "./budgets";
import { digest, namespaceKey } from "./wiki-store";
import { boundedEmbedding, validVector, type Encoder } from "./embedding";
import { cosine } from "./event-embedding";
import { decode, type V2RetrievalStore } from "./graph-retrieval-store";
import { AttributeSchema, SubjectSchema, type Attribute, type Subject } from "./graph-types";
import type { Namespace } from "./types";

/**
 * Identity text for Wiki Identity Embedding:
 * Includes name, type, aliases, stable identity, and enduring attributes.
 * Explicitly excludes mutable versions, state history, and event narratives.
 */
export function wikiIdentityText(subject: Subject, attributes: Attribute[], aliases: string[] = []): string {
  const allAliases = [...new Set([...subject.aliases, ...aliases].filter(a => a && a !== subject.canonicalName))].sort();
  const attrLines = [...new Map(attributes.map(a => [a.attributeId, a])).values()]
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.text.localeCompare(b.text))
    .slice(0, 16)
    .map(a => `${a.kind}: ${a.text}`);
  const parts = [
    `name: ${subject.canonicalName}`,
    `type: ${subject.type}`,
    subject.identity ? `identity: ${subject.identity}` : "",
    allAliases.length ? `aliases: ${allAliases.join(", ")}` : "",
    attrLines.length ? `attributes: ${attrLines.join(" | ")}` : "",
  ].filter(Boolean);
  return parts.join("\n").slice(0, 4000);
}

export interface WikiIdentityCandidate {
  subject: Subject;
  score: number;
  revision: string;
  exactNameMatch: boolean;
}

export interface WikiIdentityReadiness {
  eligible: number;
  ready: number;
  missing: number;
  stale: number;
  failed: number;
}

const LIVE_CANONICAL = `EXISTS (
  SELECT 1 FROM graph_subject_aliases a
  JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
  WHERE a.ns=s.ns AND a.subject_id=s.subject_id AND NOT d.deleted
) AND NOT EXISTS (
  SELECT 1 FROM graph_subject_redirects r
  WHERE r.ns=s.ns AND r.subject_id=s.subject_id AND r.active = 1
)`;

/** Scope-safe Wiki Identity Vector Index for Dreaming candidate search. */
export class WikiIdentityVectorIndex {
  readonly metrics = { indexed: 0, failures: 0, searches: 0 };
  constructor(
    readonly store: V2RetrievalStore,
    readonly encoder: Encoder,
    readonly budgets: EmbeddingBudgetValues = EmbeddingBudgets.parse({}),
  ) {}

  get key(): string {
    return JSON.stringify([
      this.encoder.fingerprint ?? JSON.stringify([this.encoder.model, this.encoder.dimension, this.encoder.version]),
      "wiki-identity-v5",
    ]);
  }

  private async liveCanonicalSQL(): Promise<string> {
    // Postgres uses boolean true, SQLite uses integer 1
    return this.store.local ? LIVE_CANONICAL : LIVE_CANONICAL.replace("r.active = 1", "r.active = true");
  }

  async loadIdentityInputs(ns: Namespace, subjectId: string): Promise<{ subject: Subject; attributes: Attribute[]; aliases: string[]; revision: string } | undefined> {
    const nsKey = namespaceKey(ns);
    const activeCheck = this.store.local ? "active = 1" : "active = true";
    return this.store.connection(async db => {
      const subRows = await db.rows(`SELECT data FROM graph_subjects WHERE ns=$1 AND subject_id=$2`, [nsKey, subjectId]);
      if (!subRows.length) return undefined;
      const redirected = await db.rows(
        `SELECT canonical_subject_id FROM graph_subject_redirects WHERE ns=$1 AND subject_id=$2 AND ${activeCheck}`,
        [nsKey, subjectId],
      );
      if (redirected.length) return undefined;

      // Include all active redirected member IDs when computing canonical cluster identity
      const memberRows = await db.rows(
        `SELECT subject_id FROM graph_subject_redirects WHERE ns=$1 AND canonical_subject_id=$2 AND ${activeCheck}`,
        [nsKey, subjectId],
      );
      const memberIds = [subjectId, ...memberRows.map(r => String(r.subject_id))];
      const placeholders = memberIds.map((_, i) => `$${i + 2}`).join(",");

      const aliasRows = await db.rows(
        `SELECT DISTINCT a.alias_normalized, a.source_id, a.source_version FROM graph_subject_aliases a
         JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
         WHERE a.ns=$1 AND a.subject_id IN (${placeholders}) AND NOT d.deleted
         ORDER BY a.alias_normalized, a.source_id, a.source_version LIMIT 256`,
        [nsKey, ...memberIds],
      );
      if (!aliasRows.length) return undefined;

      const attrRows = await db.rows(
        `SELECT a.data FROM graph_subject_attribute_evidence a
         JOIN document_sources d ON d.ns=a.ns AND d.id=a.source_id AND d.version=a.source_version
         WHERE a.ns=$1 AND a.subject_id IN (${placeholders}) AND NOT d.deleted
         ORDER BY a.attribute_id LIMIT 256`,
        [nsKey, ...memberIds],
      );
      const subject = SubjectSchema.parse(decode(subRows[0].data));
      const attributes = attrRows.map(r => AttributeSchema.parse(decode(r.data)));
      const aliases = [...new Set(aliasRows.map(r => String(r.alias_normalized)))];
      const revision = digest(JSON.stringify({
        members: memberIds.sort(),
        aliases,
        attrs: attributes.map(a => a.attributeId).sort(),
        name: subject.canonicalName,
        identity: subject.identity ?? "",
      })).slice(0, 32);
      return { subject, attributes, aliases, revision };
    });
  }

  /** Index or refresh a single active canonical subject's Wiki Identity vector. */
  async indexSubject(ns: Namespace, subjectId: string, signal: AbortSignal): Promise<{ vector: number[]; revision: string; contentHash: string } | undefined> {
    signal.throwIfAborted();
    const input = await this.loadIdentityInputs(ns, subjectId);
    if (!input) return undefined;
    const text = wikiIdentityText(input.subject, input.attributes, input.aliases);
    const contentHash = digest(text);
    const nsKey = namespaceKey(ns);

    const existing = await this.store.connection(db =>
      db.rows(
        `SELECT vector, content_hash, dimension, revision FROM graph_wiki_identity_embeddings WHERE ns=$1 AND subject_id=$2 AND model=$3`,
        [nsKey, subjectId, this.key],
      ),
    );
    if (existing.length) {
      const row = existing[0];
      const vec = decode(row.vector);
      if (
        Number(row.dimension) === this.encoder.dimension &&
        row.content_hash === contentHash &&
        row.revision === input.revision &&
        validVector(vec, this.encoder.dimension)
      ) {
        return { vector: vec, revision: input.revision, contentHash };
      }
    }

    try {
      const vectors = await boundedEmbedding(this.encoder, [text], signal, this.budgets.ingestDeadlineMs, "ingest");
      if (vectors.length !== 1 || !validVector(vectors[0], this.encoder.dimension)) {
        throw new Error("Invalid wiki identity vector");
      }
      const now = new Date().toISOString();
      await this.store.connection(db =>
        db.rows(
          `INSERT INTO graph_wiki_identity_embeddings (ns,subject_id,model,dimension,vector,content_hash,revision,indexed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (ns,subject_id,model) DO UPDATE SET
             vector=excluded.vector,dimension=excluded.dimension,content_hash=excluded.content_hash,revision=excluded.revision,indexed_at=excluded.indexed_at`,
          [nsKey, subjectId, this.key, this.encoder.dimension, JSON.stringify(vectors[0]), contentHash, input.revision, now],
        ),
      );
      this.metrics.indexed++;
      return { vector: vectors[0], revision: input.revision, contentHash };
    } catch {
      this.metrics.failures++;
      signal.throwIfAborted();
      return undefined;
    }
  }

  /** Index any unindexed/stale active canonical subjects in ns (bounded batch). */
  async update(ns: Namespace, signal: AbortSignal, limit = 32): Promise<number> {
    signal.throwIfAborted();
    const nsKey = namespaceKey(ns);
    const liveSql = await this.liveCanonicalSQL();
    const rows = await this.store.connection(db =>
      db.rows(
        `SELECT s.subject_id FROM graph_subjects s WHERE s.ns=$1 AND ${liveSql} ORDER BY s.subject_id LIMIT $2`,
        [nsKey, Math.max(1, Math.min(limit, 256))],
      ),
    );
    let count = 0;
    for (const row of rows) {
      signal.throwIfAborted();
      const res = await this.indexSubject(ns, String(row.subject_id), signal);
      if (res) count++;
    }
    return count;
  }

  /** Remove identity vector for a redirected or revoked subject. */
  async removeSubject(ns: Namespace, subjectId: string): Promise<void> {
    await this.store.connection(db =>
      db.rows(`DELETE FROM graph_wiki_identity_embeddings WHERE ns=$1 AND subject_id=$2`, [namespaceKey(ns), subjectId]),
    );
  }

  /**
   * Nearest-neighbor candidate search within the SAME namespace, returning only active canonical subjects
   * with fresh, dimension-matched vectors above threshold (plus exact name/alias matches, bounded by topK).
   */
  async searchCandidates(
    ns: Namespace,
    targetSubjectId: string,
    targetVector: number[],
    topK = 5,
    threshold = 0.75,
  ): Promise<WikiIdentityCandidate[]> {
    this.metrics.searches++;
    const nsKey = namespaceKey(ns);
    const liveSql = await this.liveCanonicalSQL();
    const targetInput = await this.loadIdentityInputs(ns, targetSubjectId);
    if (!targetInput) return [];
    const targetNames = new Set([
      targetInput.subject.canonicalName.normalize("NFKC").toLowerCase(),
      ...targetInput.aliases,
    ]);

    const rows = await this.store.connection(db =>
      db.rows(
        `SELECT s.subject_id, s.data, v.vector, v.dimension, v.content_hash, v.revision
         FROM graph_subjects s
         LEFT JOIN graph_wiki_identity_embeddings v
           ON v.ns=s.ns AND v.subject_id=s.subject_id AND v.model=$2
         WHERE s.ns=$1 AND s.subject_id <> $3 AND ${liveSql}
         ORDER BY s.subject_id LIMIT 2048`,
        [nsKey, this.key, targetSubjectId],
      ),
    );

    const scored: WikiIdentityCandidate[] = [];
    for (const row of rows) {
      const subject = SubjectSchema.parse(decode(row.data));
      const candidateInput = await this.loadIdentityInputs(ns, subject.subjectId);
      if (!candidateInput) continue;
      const expectedHash = digest(wikiIdentityText(candidateInput.subject, candidateInput.attributes, candidateInput.aliases));
      const exactNameMatch = [
        subject.canonicalName.normalize("NFKC").toLowerCase(),
        ...candidateInput.aliases,
      ].some(name => targetNames.has(name));

      let score = -1;
      if (
        row.vector != null &&
        Number(row.dimension) === this.encoder.dimension &&
        row.content_hash === expectedHash &&
        row.revision === candidateInput.revision
      ) {
        const vec = decode(row.vector);
        if (validVector(vec, this.encoder.dimension)) {
          score = cosine(targetVector, vec);
        }
      }

      if (score >= threshold || exactNameMatch) {
        scored.push({
          subject,
          score: score >= -1 ? Math.max(score, exactNameMatch ? 0 : score) : 0,
          revision: candidateInput.revision,
          exactNameMatch,
        });
      }
    }

    scored.sort((a, b) =>
      b.score - a.score ||
      Number(b.exactNameMatch) - Number(a.exactNameMatch) ||
      a.subject.subjectId.localeCompare(b.subject.subjectId),
    );
    return scored.slice(0, topK);
  }

  async readiness(ns: Namespace): Promise<WikiIdentityReadiness> {
    const nsKey = namespaceKey(ns);
    const liveSql = await this.liveCanonicalSQL();
    const rows = await this.store.connection(db =>
      db.rows(
        `SELECT s.subject_id, v.dimension, v.content_hash, v.revision
         FROM graph_subjects s
         LEFT JOIN graph_wiki_identity_embeddings v
           ON v.ns=s.ns AND v.subject_id=s.subject_id AND v.model=$2
         WHERE s.ns=$1 AND ${liveSql}
         ORDER BY s.subject_id LIMIT 10000`,
        [nsKey, this.key],
      ),
    );
    const out: WikiIdentityReadiness = { eligible: rows.length, ready: 0, missing: 0, stale: 0, failed: this.metrics.failures };
    for (const row of rows) {
      if (row.content_hash == null) {
        out.missing++;
        continue;
      }
      const input = await this.loadIdentityInputs(ns, String(row.subject_id));
      if (!input) continue;
      const expectedHash = digest(wikiIdentityText(input.subject, input.attributes, input.aliases));
      if (Number(row.dimension) !== this.encoder.dimension || row.content_hash !== expectedHash || row.revision !== input.revision) {
        out.stale++;
      } else {
        out.ready++;
      }
    }
    return out;
  }
}
