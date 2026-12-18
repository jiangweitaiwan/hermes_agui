import type { Namespace } from "./types";
import type { Subject } from "./graph-types";
import type { MemoryQueryPlan } from "./query-types";
import type { V2RetrievalStore } from "./graph-retrieval-store";
import { namespaceKey } from "./wiki-store";

export type MatchKind = "exact" | "normalized_exact" | "partial";

export interface MatchedSubject {
  namespace: Namespace;
  subjectId: string;
  querySubjectIndex: number;
  matchedAlias: string;
  matchKind: MatchKind;
  coverage: number;
}

export interface KeywordMatchResult {
  matches: MatchedSubject[];
  subjects: Map<string, { namespace: Namespace; subject: Subject }>;
  truncated: boolean;
  warnings: string[];
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const SEP_RE = /[\s\-_./·—–•:]+/g;
const KIND_PRIORITY: Record<MatchKind, number> = { exact: 3, normalized_exact: 2, partial: 1 };

export function exactNormalize(text: string): string {
  return text.normalize("NFKC").trim().toLowerCase();
}

export function relaxedNormalize(text: string): string {
  return exactNormalize(text).replace(SEP_RE, "");
}

function minPartialLength(term: string): number {
  return CJK_RE.test(term) ? 2 : 3;
}

function isWordChar(ch: string | undefined): boolean {
  return !!ch && /[a-z0-9]/i.test(ch);
}

function hasWordBoundaryMatch(haystack: string, needle: string): boolean {
  let idx = haystack.indexOf(needle);
  while (idx >= 0) {
    const before = idx > 0 ? haystack[idx - 1] : undefined;
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length] : undefined;
    if (!isWordChar(before) && !isWordChar(after)) return true;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

interface CandidateScore {
  matchKind: MatchKind;
  wordBoundary: boolean;
  coverage: number;
  matchedLength: number;
  matchedAlias: string;
}

function scorePair(queryTerm: string, storedTerm: string): CandidateScore | undefined {
  const qExact = exactNormalize(queryTerm);
  const sExact = exactNormalize(storedTerm);
  if (!qExact || !sExact) return undefined;
  if (qExact === sExact) {
    return { matchKind: "exact", wordBoundary: true, coverage: 1, matchedLength: sExact.length, matchedAlias: storedTerm };
  }
  const qRelax = relaxedNormalize(qExact);
  const sRelax = relaxedNormalize(sExact);
  if (qRelax && sRelax && qRelax === sRelax) {
    return { matchKind: "normalized_exact", wordBoundary: true, coverage: 1, matchedLength: sRelax.length, matchedAlias: storedTerm };
  }
  // Bidirectional partial match with short-token guards (ASCII < 3 or CJK < 2 => exact-only).
  const shorterExact = qExact.length <= sExact.length ? qExact : sExact;
  const longerExact = qExact.length <= sExact.length ? sExact : qExact;
  if (shorterExact.length >= minPartialLength(shorterExact) && longerExact.includes(shorterExact)) {
    const wb = CJK_RE.test(shorterExact) ? true : hasWordBoundaryMatch(longerExact, shorterExact);
    return {
      matchKind: "partial",
      wordBoundary: wb,
      coverage: shorterExact.length / longerExact.length,
      matchedLength: shorterExact.length,
      matchedAlias: storedTerm,
    };
  }
  const shorterRelax = qRelax.length <= sRelax.length ? qRelax : sRelax;
  const longerRelax = qRelax.length <= sRelax.length ? sRelax : qRelax;
  if (shorterRelax.length >= minPartialLength(shorterRelax) && longerRelax.includes(shorterRelax)) {
    return {
      matchKind: "partial",
      wordBoundary: false,
      coverage: shorterRelax.length / longerRelax.length,
      matchedLength: shorterRelax.length,
      matchedAlias: storedTerm,
    };
  }
  return undefined;
}

function compareScores(a: CandidateScore, b: CandidateScore, aTypeMatch: boolean, bTypeMatch: boolean, aId: string, bId: string): number {
  return (
    (KIND_PRIORITY[b.matchKind] - KIND_PRIORITY[a.matchKind]) ||
    (Number(b.wordBoundary) - Number(a.wordBoundary)) ||
    (b.coverage - a.coverage) ||
    (b.matchedLength - a.matchedLength) ||
    (Number(bTypeMatch) - Number(aTypeMatch)) ||
    aId.localeCompare(bId)
  );
}

/** Keyword + alias subject matcher for V4. Never uses Subject embeddings, vector search, or an LLM. */
export class KeywordMatcher {
  constructor(readonly store: V2RetrievalStore, readonly scanLimit = 5000) {}

  async match(
    namespaces: Namespace[],
    querySubjects: MemoryQueryPlan["subjects"],
    topKPerSubject: number,
    signal: AbortSignal,
  ): Promise<KeywordMatchResult> {
    const warnings: string[] = [];
    let truncated = false;
    const bestByKey = new Map<string, { match: MatchedSubject; score: CandidateScore; typeMatch: boolean; subject: Subject }>();

    if (!querySubjects.length || !namespaces.length) {
      return { matches: [], subjects: new Map(), truncated: false, warnings };
    }

    // Load bounded live aliases once per authorized namespace.
    const nsRows: Array<{ ns: Namespace; grouped: Map<string, { subject: Subject; terms: string[] }> }> = [];
    for (const ns of namespaces) {
      signal.throwIfAborted();
      if (!await this.store.enabled(ns)) continue;
      const { rows, truncated: nsTruncated } = await this.store.subjectAliases(ns, this.scanLimit);
      if (nsTruncated) {
        truncated = true;
        if (!warnings.includes("matcher_scan_truncated")) warnings.push("matcher_scan_truncated");
      }
      const grouped = new Map<string, { subject: Subject; terms: string[] }>();
      for (const row of rows) {
        const entry = grouped.get(row.subject.subjectId) ?? { subject: row.subject, terms: [row.subject.canonicalName] };
        if (!entry.terms.includes(row.alias)) entry.terms.push(row.alias);
        grouped.set(row.subject.subjectId, entry);
      }
      nsRows.push({ ns, grouped });
    }

    for (let qIdx = 0; qIdx < querySubjects.length; qIdx++) {
      signal.throwIfAborted();
      const q = querySubjects[qIdx];
      const qTerms = [...new Set([q.name, ...(q.aliases ?? [])].map(s => s.trim()).filter(Boolean))];
      if (!qTerms.length) continue;

      const rawCandidates: Array<{ ns: Namespace; subject: Subject; score: CandidateScore; typeMatch: boolean }> = [];
      for (const { ns, grouped } of nsRows) {
        for (const { subject, terms } of grouped.values()) {
          let best: CandidateScore | undefined;
          for (const qt of qTerms) {
            for (const st of terms) {
              const s = scorePair(qt, st);
              if (!s) continue;
              if (!best || compareScores(s, best, false, false, subject.subjectId, subject.subjectId) < 0) best = s;
            }
          }
          if (best) {
            rawCandidates.push({ ns, subject, score: best, typeMatch: !!q.type && subject.type === q.type });
          }
        }
      }

      // Prefer exact matches exclusively, then normalized_exact, before partial matches (§6.6).
      const hasExact = rawCandidates.some(c => c.score.matchKind === "exact");
      const hasNormalizedExact = !hasExact && rawCandidates.some(c => c.score.matchKind === "normalized_exact");
      const filtered = hasExact
        ? rawCandidates.filter(c => c.score.matchKind === "exact")
        : hasNormalizedExact
          ? rawCandidates.filter(c => c.score.matchKind === "normalized_exact")
          : rawCandidates;
      filtered.sort((a, b) =>
        compareScores(a.score, b.score, a.typeMatch, b.typeMatch, a.subject.subjectId, b.subject.subjectId) ||
        namespaceKey(a.ns).localeCompare(namespaceKey(b.ns)),
      );

      let accepted = 0;
      for (const cand of filtered) {
        if (accepted >= topKPerSubject) break;
        signal.throwIfAborted();
        // Verify active source validity, ACL and live alias via V2RetrievalStore.subject().
        const verified = await this.store.subject(cand.ns, cand.subject.subjectId);
        if (!verified) continue;
        accepted++;
        const key = `${namespaceKey(cand.ns)}:${verified.subjectId}`;
        const match: MatchedSubject = {
          namespace: cand.ns,
          subjectId: verified.subjectId,
          querySubjectIndex: qIdx,
          matchedAlias: cand.score.matchedAlias,
          matchKind: cand.score.matchKind,
          coverage: cand.score.coverage,
        };
        const existing = bestByKey.get(key);
        if (!existing || compareScores(cand.score, existing.score, cand.typeMatch, existing.typeMatch, verified.subjectId, existing.subject.subjectId) < 0) {
          bestByKey.set(key, { match, score: cand.score, typeMatch: cand.typeMatch, subject: verified });
        }
      }
    }

    const ordered = [...bestByKey.values()].sort((a, b) =>
      a.match.querySubjectIndex - b.match.querySubjectIndex ||
      compareScores(a.score, b.score, a.typeMatch, b.typeMatch, a.subject.subjectId, b.subject.subjectId) ||
      namespaceKey(a.match.namespace).localeCompare(namespaceKey(b.match.namespace)),
    );
    const subjects = new Map<string, { namespace: Namespace; subject: Subject }>();
    for (const item of ordered) {
      subjects.set(`${namespaceKey(item.match.namespace)}:${item.subject.subjectId}`, {
        namespace: item.match.namespace,
        subject: item.subject,
      });
    }
    return { matches: ordered.map(o => o.match), subjects, truncated, warnings };
  }
}
