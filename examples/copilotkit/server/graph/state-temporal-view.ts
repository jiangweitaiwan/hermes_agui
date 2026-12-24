import type { TemporalIntent } from "./temporal-view";
import type { WikiStateClaim } from "./graph-types";

export interface StateTemporalRow {
  claim: WikiStateClaim;
  canonicalSubjectId: string;
  slotKey: string;
  view: "latest" | "history" | "uncertain";
}

function comparable(claim: WikiStateClaim): boolean {
  return (
    claim.time.confidence === "certain" &&
    !!claim.time.occurredFrom &&
    !["unknown", "relative"].includes(claim.time.timePrecision) &&
    claim.certainty === "reported" &&
    claim.evidence.attribution !== "assistant_unverified" &&
    claim.status !== "disputed" &&
    claim.status !== "retracted"
  );
}

function claimEnd(claim: WikiStateClaim): string {
  return claim.time.occurredTo ?? claim.time.occurredFrom!;
}

function orderRows(a: StateTemporalRow, b: StateTemporalRow): number {
  return (
    a.slotKey.localeCompare(b.slotKey) ||
    (a.claim.time.occurredFrom ?? "9999").localeCompare(b.claim.time.occurredFrom ?? "9999") ||
    a.claim.stateId.localeCompare(b.claim.stateId)
  );
}

/**
 * Wiki State Temporal Resolver (§5.2):
 * - Decoupled from Fact Edge; slots are keyed by (canonicalSubjectId, normalized property, explicit scope).
 * - Unknown scope ("") is never merged with explicit scopes ("production", "staging", etc.).
 * - Never compares semver strings or ingest timestamps; uses resolved effective time only.
 * - Preserves conflicts, unknown times, and assistant_unverified claims as "uncertain".
 */
export function resolveWikiStateView(
  observations: Array<{ claim: WikiStateClaim; canonicalSubjectId: string }>,
  intent: TemporalIntent,
): StateTemporalRow[] {
  // A hydrated claim may carry several Evidence rows. It is one observation, not a conflict.
  const unverified=new Set(observations.filter(o=>o.claim.evidence.attribution==="assistant_unverified").map(o=>o.claim.stateId));
  const claims=[...new Map(observations.map(o=>[`${o.canonicalSubjectId}:${o.claim.stateId}`,o])).values()];
  const isComparable=(claim:WikiStateClaim)=>comparable(claim)&&!unverified.has(claim.stateId);
  const eligible = claims.filter(({ claim }) => {
    if (claim.status === "retracted") return false;
    if (intent.at && claim.time.occurredFrom && claim.time.occurredFrom > intent.at) return false;
    if (intent.to && claim.time.occurredFrom && claim.time.occurredFrom > intent.to) return false;
    if (intent.from && claim.time.occurredFrom && claimEnd(claim) < intent.from) return false;
    return true;
  });

  const withSlot = eligible.map(({ claim, canonicalSubjectId }) => ({
    claim,
    canonicalSubjectId,
    slotKey: `${canonicalSubjectId}:${claim.property}:${claim.scope ?? ""}`,
  }));

  if (intent.mode === "as_of" && !intent.at) {
    return withSlot.map(item => ({ ...item, view: "uncertain" as const })).sort(orderRows);
  }

  if (intent.mode === "history") {
    return withSlot
      .map(item => ({ ...item, view: isComparable(item.claim) ? ("history" as const) : ("uncertain" as const) }))
      .sort(orderRows);
  }

  // current or as_of(at)
  const bySlot = new Map<string, typeof withSlot>();
  for (const item of withSlot) {
    bySlot.set(item.slotKey, [...(bySlot.get(item.slotKey) ?? []), item]);
  }

  const out: StateTemporalRow[] = [];
  for (const group of bySlot.values()) {
    const certain = group.filter(g => isComparable(g.claim) && (!intent.at || claimEnd(g.claim) <= intent.at));
    // Frontier: claims not strictly superseded by another certain claim's occurredFrom > end(this)
    const frontier = certain.filter(g => !certain.some(other => other.claim.time.occurredFrom! > claimEnd(g.claim)));
    const uncertain = group.filter(g => !certain.includes(g));
    const uniqueLatest = frontier.length === 1 && !uncertain.length ? frontier[0] : undefined;

    for (const item of group) {
      if (uniqueLatest && item === uniqueLatest) {
        out.push({ ...item, view: "latest" });
      } else if (certain.includes(item) && !frontier.includes(item)) {
        out.push({ ...item, view: "history" });
      } else {
        out.push({ ...item, view: "uncertain" });
      }
    }
  }

  return out.sort(orderRows);
}
