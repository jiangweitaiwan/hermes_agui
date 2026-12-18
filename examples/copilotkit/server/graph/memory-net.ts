import type { Namespace } from "./types";
import type { Evidence, FactEdge, MemoryEvent, Subject } from "./graph-types";
import type { Provenance } from "./provenance";
import type { MemoryQueryPlan, QueryTime } from "./query-types";
import type { MatchedSubject, MatchKind } from "./keyword-matcher";

export interface NetProvenance { ref: string; namespace: Namespace; source: Provenance; evidence?: Evidence }
export interface NetSubject extends Subject { namespace: Namespace }

export interface ActivationPath {
  namespace: Namespace;
  fromSubjectId: string;
  toSubjectId: string;
  eventId: string;
  edgeId: string;
  depth: number;
}

export interface ActivatedEvent {
  namespace: Namespace;
  eventId: string;
  /** Namespace-scoped opaque reference for Storyteller citations (prevents cross-namespace collisions). */
  ref: string;
  title: string;
  narrative: string;
  time: MemoryEvent["time"];
  activationScore: number;
  /** 1-indexed hop depth where the event was first activated (seed subjects are depth 0). */
  depth: number;
  activatedBySubjectId: string;
  matchedNarrativeIndex: number;
  edgeIds: string[];
  evidenceRefs: string[];
}

export interface V4NetEdge extends Omit<FactEdge, "evidence"> {
  namespace: Namespace;
  eventId: string;
  evidenceRefs: string[];
  view: "event" | "history" | "latest" | "uncertain";
}

export interface V4WikiSection {
  ref: string;
  pageId: string;
  sectionKey: string;
  revision: string;
  subjectIds: string[];
  text: string;
  namespace: Namespace;
  evidenceRefs: string[];
  isSeed: boolean;
}

export interface V4WikiAttribute {
  ref: string;
  attributeId: string;
  subjectId: string;
  subjectName: string;
  kind: string;
  text: string;
  namespace: Namespace;
  evidenceRefs: string[];
  isSeed: boolean;
}

export interface V4WikiState {
  ref: string;
  stateId: string;
  subjectId: string;
  subjectName: string;
  property: string;
  value: string;
  scope?: string;
  time: MemoryEvent["time"];
  certainty: "reported" | "inferred" | "disputed";
  view: "latest" | "history" | "uncertain";
  namespace: Namespace;
  evidenceRefs: string[];
  isSeed: boolean;
}

export interface V4RetrievalStats {
  querySubjectCount: number;
  matchedSeedCount: number;
  matchKinds: Record<MatchKind, number>;
  depthCandidates: number[];
  missingVectorEvents: number;
}

export interface V4MemoryNet {
  query: MemoryQueryPlan;
  temporal: QueryTime;
  seeds: MatchedSubject[];
  subjects: NetSubject[];
  events: ActivatedEvent[];
  edges: V4NetEdge[];
  wikiSections: V4WikiSection[];
  wikiAttributes?: V4WikiAttribute[];
  wikiStates?: V4WikiState[];
  provenance: NetProvenance[];
  activationPaths: ActivationPath[];
  truncated: boolean;
  truncationReasons: string[];
  stats: V4RetrievalStats;
}

export type V4NetResult =
  | { status: "ok"; net: V4MemoryNet }
  | { status: "empty"; reason: string; warnings: string[] }
  | { status: "unavailable" | "disabled" }
  | { status: "rejected"; reason: "unauthorized" | "invalid_request" };
