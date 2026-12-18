import type { GraphConnection } from "./graph-store";

export function activeFlag(isSqlite: boolean): string {
  return isSqlite ? "1" : "true";
}

/**
 * Resolve any original subjectId to its active canonical root in ns.
 * Uses flat redirect mapping with a defensive bounded hop check against cycles.
 */
export async function resolveCanonicalSubject(
  db: GraphConnection,
  nsKey: string,
  subjectId: string,
  isSqlite: boolean,
): Promise<string> {
  const active = activeFlag(isSqlite);
  let current = subjectId;
  const visited = new Set<string>([current]);
  for (let hop = 0; hop < 8; hop++) {
    const rows = await db.rows(
      `SELECT canonical_subject_id FROM graph_subject_redirects WHERE ns=$1 AND subject_id=$2 AND active=${active}`,
      [nsKey, current],
    );
    if (!rows.length) return current;
    const next = String(rows[0].canonical_subject_id);
    if (visited.has(next)) throw new Error(`Redirect cycle detected for subject ${subjectId}`);
    visited.add(next);
    current = next;
  }
  throw new Error(`Redirect depth exceeded for subject ${subjectId}`);
}

/**
 * Return the canonical root and all active original member subject IDs redirected to it.
 */
export async function membersOf(
  db: GraphConnection,
  nsKey: string,
  subjectId: string,
  isSqlite: boolean,
): Promise<{ canonicalId: string; memberIds: string[] }> {
  const canonicalId = await resolveCanonicalSubject(db, nsKey, subjectId, isSqlite);
  const active = activeFlag(isSqlite);
  const rows = await db.rows(
    `SELECT subject_id FROM graph_subject_redirects WHERE ns=$1 AND canonical_subject_id=$2 AND active=${active} ORDER BY subject_id`,
    [nsKey, canonicalId],
  );
  const memberIds = [...new Set([canonicalId, ...rows.map(r => String(r.subject_id))])];
  return { canonicalId, memberIds };
}

/**
 * Load all active redirects in a namespace for consistent snapshot canonicalization.
 */
export async function loadRedirectMap(
  db: GraphConnection,
  nsKey: string,
  isSqlite: boolean,
): Promise<Map<string, string>> {
  const active = activeFlag(isSqlite);
  const rows = await db.rows(
    `SELECT subject_id, canonical_subject_id FROM graph_subject_redirects WHERE ns=$1 AND active=${active}`,
    [nsKey],
  );
  const map = new Map<string, string>();
  for (const r of rows) {
    map.set(String(r.subject_id), String(r.canonical_subject_id));
  }
  return map;
}

export function resolveFromMap(redirects: Map<string, string>, subjectId: string): string {
  let current = subjectId;
  const seen = new Set<string>([current]);
  while (redirects.has(current)) {
    const next = redirects.get(current)!;
    if (seen.has(next)) throw new Error(`Redirect cycle detected for ${subjectId}`);
    seen.add(next);
    current = next;
  }
  return current;
}
