import type { Pool, PoolClient } from "pg";
import type { DatabaseSync } from "node:sqlite";

export const GRAPH_RESET_CONFIRM_PHRASE = "RESET_GRAPH_DERIVED_MEMORY";

const SCHEMA = "hermes_agui_runtime";

/**
 * Derived Graph tables cleared during a controlled Graph-only reset,
 * ordered strictly by FK dependency (children before parents).
 * Never includes raw sources, bot registry, thread/delegation mappings,
 * LLM control/releases, deployment fence/epoch, or migration ledgers.
 */
export const POSTGRES_GRAPH_DERIVED_TABLES = [
  "task_deliveries",
  "graph_ingest_call_budgets",
  "graph_ingest_stage_artifacts",
  "graph_ingest_keys",
  "graph_jobs",
  "graph_session_knowledge",
  "graph_dreaming_jobs",
  "graph_wiki_identity_embeddings",
  "graph_event_embeddings",
  "graph_edge_embeddings",
  "graph_embeddings",
  "graph_canonical_wiki_knowledge",
  "graph_subject_redirects",
  "graph_merge_decisions",
  // Historical physical tables are inspected only by this explicitly gated maintenance tool.
  "graph_event_edge_evidence",
  "graph_edge_evidence",
  "graph_event_memberships",
  "graph_subject_state_evidence",
  "graph_subject_attribute_evidence",
  "graph_event_subjects",
  "graph_event_evidence",
  "graph_claim_evidence",
  "graph_state_claims",
  "graph_attribute_claims",
  "graph_evidence",
  "graph_fact_tokens",
  "graph_fact_edges",
  "graph_events",
  "graph_subject_aliases",
  "graph_subjects",
  "graph_compiler_namespaces",
  "graph_revision_provenance",
  "graph_sections",
  "graph_edges",
  "graph_page_owners",
  "graph_pages",
  "graph_revisions",
] as const;

export const POSTGRES_PRESERVED_TABLES = [
  "graph_namespaces",
  "graph_sources",
  "graph_source_owners",
  "graph_session_origins",
  "graph_source_times",
  "bot_registry",
  "bot_operations",
  "thread_mappings",
  "delegation_mappings",
  "llm_releases",
  "llm_active_release",
  "llm_drafts",
  "deployment_fence",
  "deployment_epoch",
] as const;

export interface PostgresGraphResetOptions {
  apply?: boolean;
  confirmDb?: string;
  confirmPhrase?: string;
  /** Only for unit tests without deployment_fence table; production always requires closed fence. */
  requireClosedFence?: boolean;
}

export interface PostgresGraphResetReport {
  mode: "dry_run" | "applied";
  database: string;
  fenceClosed: boolean;
  jobsClosed: boolean;
  derivedCounts: Record<string, number>;
  preservedCounts: Record<string, number>;
  jobSummary: {
    pending: number;
    running: number;
    completed: number;
    failed: number;
    needsReview: number;
    cancelled: number;
    taskDeliveries: number;
    dreamingJobs: number;
  };
  gcsDerivedPrefixes: string[];
  gcsDerivedObjectCount: number;
  deletedCounts: Record<string, number>;
}

async function tableExists(client: PoolClient, table: string): Promise<boolean> {
  const { rows } = await client.query<{ present: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM pg_class WHERE oid=to_regclass($1) AND relkind IN ('r','p')) AS present`,
    [`${SCHEMA}.${table}`],
  );
  return !!rows[0]?.present;
}

async function countTable(client: PoolClient, table: string): Promise<number> {
  if (!(await tableExists(client, table))) return 0;
  const { rows } = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${SCHEMA}.${table}`);
  return Number(rows[0]?.n ?? 0);
}

/**
 * Controlled Graph-only reset for PostgreSQL:
 * - Dry-run inspects actual schema, row counts, job/delivery state, and GCS derived object prefixes without modifying anything.
 * - Apply requires explicit database name, confirmation phrase, and closed maintenance fence (closed AND jobs_closed).
 * - Preserves raw uploaded sources (including deleted/revoked flags), bot/thread/delegation records, LLM releases/drafts, and migration history.
 */
export async function resetPostgresGraphDerived(
  pool: Pool,
  options: PostgresGraphResetOptions = {},
): Promise<PostgresGraphResetReport> {
  const apply = options.apply === true;
  const requireClosedFence = options.requireClosedFence ?? true;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const dbName = String((await client.query<{ db: string }>("SELECT current_database() AS db")).rows[0]?.db ?? "");

    let fenceClosed = false;
    let jobsClosed = false;
    if (await tableExists(client, "deployment_fence")) {
      const f = (await client.query<{ closed: boolean; jobs_closed: boolean }>(
        `SELECT closed, jobs_closed FROM ${SCHEMA}.deployment_fence WHERE singleton`,
      )).rows[0];
      fenceClosed = !!f?.closed;
      jobsClosed = !!f?.jobs_closed;
    }

    const derivedCounts: Record<string, number> = {};
    for (const table of POSTGRES_GRAPH_DERIVED_TABLES) {
      derivedCounts[table] = await countTable(client, table);
    }

    const preservedCounts: Record<string, number> = {};
    for (const table of POSTGRES_PRESERVED_TABLES) {
      preservedCounts[table] = await countTable(client, table);
    }

    const jobSummary = {
      pending: 0,
      running: 0,
      completed: 0,
      failed: 0,
      needsReview: 0,
      cancelled: 0,
      taskDeliveries: derivedCounts.task_deliveries ?? 0,
      dreamingJobs: derivedCounts.graph_dreaming_jobs ?? 0,
    };
    if (await tableExists(client, "graph_jobs")) {
      const { rows } = await client.query<{ state: string; n: string }>(
        `SELECT state, count(*)::text AS n FROM ${SCHEMA}.graph_jobs GROUP BY state`,
      );
      for (const r of rows) {
        const n = Number(r.n);
        if (r.state === "pending") jobSummary.pending = n;
        else if (r.state === "running") jobSummary.running = n;
        else if (r.state === "completed") jobSummary.completed = n;
        else if (r.state === "failed") jobSummary.failed = n;
        else if (r.state === "needs_review") jobSummary.needsReview = n;
        else if (r.state === "cancelled") jobSummary.cancelled = n;
      }
    }

    // Identify Graph-only GCS object prefixes from epoch + graph_revisions (never raw uploads or whole bucket).
    const gcsDerivedPrefixes: string[] = [];
    let gcsDerivedObjectCount = 0;
    if (await tableExists(client, "deployment_epoch")) {
      const ep = (await client.query<{ epoch: string }>(
        `SELECT epoch FROM ${SCHEMA}.deployment_epoch WHERE singleton`,
      )).rows[0]?.epoch;
      gcsDerivedPrefixes.push(ep ? `epochs/${ep}/graph/` : "graph/");
    } else {
      gcsDerivedPrefixes.push("graph/");
    }
    if (await tableExists(client, "graph_revisions")) {
      gcsDerivedObjectCount = derivedCounts.graph_revisions ?? 0;
    }

    const deletedCounts: Record<string, number> = {};
    if (!apply) {
      await client.query("ROLLBACK");
      return {
        mode: "dry_run",
        database: dbName,
        fenceClosed,
        jobsClosed,
        derivedCounts,
        preservedCounts,
        jobSummary,
        gcsDerivedPrefixes,
        gcsDerivedObjectCount,
        deletedCounts,
      };
    }

    if (requireClosedFence && !(fenceClosed && jobsClosed)) {
      throw new Error("Refusing Graph-only reset: deployment_fence must have closed=true AND jobs_closed=true");
    }
    if (options.confirmDb !== dbName) {
      throw new Error(`Refusing Graph-only reset: confirmDb (${options.confirmDb ?? ""}) does not match target database (${dbName})`);
    }
    if (options.confirmPhrase !== GRAPH_RESET_CONFIRM_PHRASE) {
      throw new Error(`Refusing Graph-only reset: confirmPhrase must equal ${GRAPH_RESET_CONFIRM_PHRASE}`);
    }

    for (const table of POSTGRES_GRAPH_DERIVED_TABLES) {
      if (!(await tableExists(client, table))) continue;
      const res = await client.query(`DELETE FROM ${SCHEMA}.${table}`);
      deletedCounts[table] = res.rowCount ?? 0;
    }

    await client.query("COMMIT");
    return {
      mode: "applied",
      database: dbName,
      fenceClosed,
      jobsClosed,
      derivedCounts,
      preservedCounts,
      jobSummary,
      gcsDerivedPrefixes,
      gcsDerivedObjectCount,
      deletedCounts,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export const SQLITE_GRAPH_DERIVED_TABLES = [
  "ingest_stage_artifacts",
  "ingest_call_budgets",
  "completion_times",
  "ingest_keys",
  "ingest_jobs",
  "session_knowledge",
  "graph_dreaming_jobs",
  "graph_wiki_identity_embeddings",
  "graph_event_embeddings",
  "graph_edge_embeddings",
  "embeddings",
  "graph_canonical_wiki_knowledge",
  "graph_subject_redirects",
  "graph_merge_decisions",
  // Historical physical tables are inspected only by this explicitly gated maintenance tool.
  "graph_event_edge_evidence",
  "graph_edge_evidence",
  "graph_event_memberships",
  "graph_subject_state_evidence",
  "graph_subject_attribute_evidence",
  "graph_event_subjects",
  "graph_event_evidence",
  "graph_claim_evidence",
  "graph_state_claims",
  "graph_attribute_claims",
  "graph_evidence",
  "graph_fact_tokens",
  "graph_fact_edges",
  "graph_events",
  "graph_subject_aliases",
  "graph_subjects",
  "graph_compiler_namespaces",
  "sections",
  "edges",
  "page_owners",
  "pages",
] as const;

/**
 * Controlled Graph-only reset for local SQLite (wiki.sqlite).
 * Preserves namespaces, document_sources (including deleted flags), source_owners,
 * source_versions, session_origins, session_evidence, and graph_source_times.
 */
export function resetSqliteGraphDerived(
  db: DatabaseSync,
  options: { apply?: boolean } = {},
): { mode: "dry_run" | "applied"; derivedCounts: Record<string, number>; deletedCounts: Record<string, number> } {
  const existing = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name),
  );
  const derivedCounts: Record<string, number> = {};
  for (const table of SQLITE_GRAPH_DERIVED_TABLES) {
    if (!existing.has(table)) continue;
    const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
    derivedCounts[table] = Number(row?.n ?? 0);
  }
  const deletedCounts: Record<string, number> = {};
  if (!options.apply) {
    return { mode: "dry_run", derivedCounts, deletedCounts };
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const table of SQLITE_GRAPH_DERIVED_TABLES) {
      if (!existing.has(table)) continue;
      const res = db.prepare(`DELETE FROM ${table}`).run();
      deletedCounts[table] = Number(res.changes ?? 0);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { mode: "applied", derivedCounts, deletedCounts };
}
