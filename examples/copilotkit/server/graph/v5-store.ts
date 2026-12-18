import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { GraphConnection } from "./v2-store";
import type { GraphPublication, Evidence, Subject, FactEdge } from "./v2-types";
import { GraphDataSchema } from "./v2-types";
import { WikiStateClaimSchema, EventMembershipSchema } from "./v5-types";
import type { RawSource } from "./ingest-queue";
import { digest } from "./wiki-store";
import { terms } from "./markdown";

function* lexicalStatements(ns: string, edge: FactEdge): Generator<{ sql: string; args: unknown[] }, void, Record<string, any>[]> {
  for (const token of terms(`${edge.description} ${edge.relation}`)) {
    yield { sql: "INSERT INTO graph_fact_tokens VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", args: [ns, edge.edgeId, token] };
  }
}

/**
 * Atomic V5 graph persistence + Dreaming job outbox registration.
 * Must run inside the same transaction as Wiki page publication and ingest job completion.
 */
function* v5GraphStatements(
  ns: string,
  input: GraphPublication,
  source: RawSource,
): Generator<{ sql: string; args: unknown[] }, void, Record<string, any>[]> {
  const data = GraphDataSchema.parse({
    subjects: input.subjects,
    events: input.events,
    edges: input.edges,
    attributes: input.attributes,
  });
  const states = (input.states ?? []).map(s => WikiStateClaimSchema.parse(s));
  const memberships = (input.memberships ?? []).map(m => EventMembershipSchema.parse(m));

  const mode = yield { sql: "SELECT version FROM graph_compiler_namespaces WHERE ns=$1", args: [ns] };
  if (mode[0] && mode[0].version !== "v5") throw new Error("Namespace compiler version conflict");
  yield { sql: "INSERT INTO graph_compiler_namespaces VALUES ($1,'v5') ON CONFLICT DO NOTHING", args: [ns] };

  const checkEvidence = (e: Evidence) => {
    if (
      e.sourceId !== source.id ||
      e.sourceVersion !== source.version ||
      digest(e.quote) !== e.quoteHash ||
      source.content.slice(e.position, e.position + e.quote.length) !== e.quote
    ) {
      throw new Error("Invalid publication evidence");
    }
  };

  const now = new Date().toISOString();

  // 1. Subjects (parent-first topological insert) + Aliases
  const remaining = [...data.subjects];
  const inserted = new Set<string>();
  while (remaining.length) {
    const index = remaining.findIndex(
      s => !s.parentSubjectId || inserted.has(s.parentSubjectId) || !remaining.some(p => p.subjectId === s.parentSubjectId),
    );
    if (index < 0) throw new Error("Subject parent cycle");
    const s = remaining.splice(index, 1)[0];
    const old = yield { sql: "SELECT data FROM graph_subjects WHERE ns=$1 AND subject_id=$2", args: [ns, s.subjectId] };
    if (old[0]) {
      const prior: Subject = typeof old[0].data === "string" ? JSON.parse(old[0].data) : old[0].data;
      if (prior.identityKey !== s.identityKey || prior.wikiPageId !== s.wikiPageId || prior.sectionKey !== s.sectionKey) {
        throw new Error("Subject identity conflict");
      }
    }
    yield {
      sql: `INSERT INTO graph_subjects VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
      args: [ns, s.subjectId, s.identityKey, s.wikiPageId, s.parentSubjectId ?? null, s.sectionKey, JSON.stringify(s), s.canonicalName, s.type, now, now],
    };
    for (const alias of [s.canonicalName, ...s.aliases]) {
      yield {
        sql: `INSERT INTO graph_subject_aliases VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        args: [ns, s.subjectId, alias.normalize("NFKC").toLowerCase(), source.id, source.version],
      };
    }
    inserted.add(s.subjectId);
  }

  // 2. Events
  for (const event of data.events) {
    yield { sql: "INSERT INTO graph_events VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", args: [ns, event.eventId, JSON.stringify(event)] };
  }

  // 3. Independent Event <-> Subject Memberships (0-edge events remain live)
  for (const m of memberships) {
    checkEvidence(m.evidence);
    yield {
      sql: `INSERT INTO graph_event_memberships VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      args: [ns, m.eventId, m.subjectId, m.evidence.sourceId, m.evidence.sourceVersion, m.evidence.quoteHash, JSON.stringify(m)],
    };
  }

  // 4. Cross-subject Fact Edges (V5 invariant: no self-edges, no state edges)
  for (const edge of data.edges) {
    if (edge.fromSubjectId === edge.toSubjectId) throw new Error("V5 persistence forbids self-edge");
    if (edge.factKind === "state" || edge.relationType === "state" || edge.stateSlotKey) {
      throw new Error("V5 persistence forbids state fact edges");
    }
    for (const e of edge.evidence) checkEvidence(e);
    const { evidence: _, ...record } = edge;
    yield {
      sql: "INSERT INTO graph_fact_edges VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING",
      args: [ns, edge.edgeId, edge.eventId ?? null, edge.fromSubjectId, edge.toSubjectId, edge.relation, edge.factKind, null, edge.time.occurredFrom ?? null, edge.semanticHash, JSON.stringify(record)],
    };
    yield* lexicalStatements(ns, edge);
    for (const e of edge.evidence) {
      yield {
        sql: "INSERT INTO graph_edge_evidence VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
        args: [ns, edge.edgeId, e.sourceId, e.sourceVersion, e.quoteHash, JSON.stringify(e)],
      };
    }
    if (edge.eventId) {
      for (const e of edge.evidence) {
        yield {
          sql: "INSERT INTO graph_event_edge_evidence VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
          args: [ns, edge.eventId, edge.edgeId, e.sourceId, e.sourceVersion, e.quoteHash],
        };
      }
    }
  }

  // 5. Subject Attributes
  for (const a of data.attributes) {
    checkEvidence(a.evidence);
    yield {
      sql: "INSERT INTO graph_subject_attribute_evidence VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
      args: [ns, a.attributeId, a.subjectId, a.evidence.sourceId, a.evidence.sourceVersion, JSON.stringify(a)],
    };
  }

  // 6. Subject States
  for (const st of states) {
    checkEvidence(st.evidence);
    yield {
      sql: "INSERT INTO graph_subject_state_evidence VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING",
      args: [ns, st.stateId, st.subjectId, st.property, st.scope ?? "", st.evidence.sourceId, st.evidence.sourceVersion, st.evidence.quoteHash, st.time.occurredFrom ?? null, JSON.stringify(st)],
    };
  }

  // 7. Outbox: enqueue Dreaming jobs for newly published Subjects (idempotent by job_key)
  for (const s of data.subjects) {
    const revTag = `${source.id}:${source.version}`;
    const jobKey = `dream:${s.subjectId}:${revTag}`;
    yield {
      sql: `INSERT INTO graph_dreaming_jobs (ns,job_key,subject_id,revision,status,attempts,lease_token,lease_until,next_attempt_at,last_error,created_at,updated_at)
        VALUES ($1,$2,$3,$4,'pending',0,NULL,NULL,$5,NULL,$6,$7) ON CONFLICT (ns,job_key) DO NOTHING`,
      args: [ns, jobKey, s.subjectId, revTag, now, now, now],
    };
  }
}

export async function writeV5Graph(db: GraphConnection, ns: string, input: GraphPublication, source: RawSource) {
  const steps = v5GraphStatements(ns, input, source);
  let step = steps.next();
  while (!step.done) step = steps.next(await db.rows(step.value.sql, step.value.args));
}

export function writeV5GraphSqlite(db: DatabaseSync, ns: string, input: GraphPublication, source: RawSource) {
  const steps = v5GraphStatements(ns, input, source);
  let step = steps.next();
  while (!step.done) {
    const { sql, args } = step.value;
    const statement = db.prepare(sql.replace(/\$\d+/g, "?"));
    const rows = /^SELECT/i.test(sql) ? statement.all(...(args as SQLInputValue[])) : (statement.run(...(args as SQLInputValue[])), []);
    step = steps.next(rows);
  }
}
