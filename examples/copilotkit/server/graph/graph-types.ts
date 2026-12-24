import { z } from "zod";
const id = z.string().min(1).max(200).regex(/^[\p{L}\p{N}_-]+$/u);
const text = z.string().trim().min(1).max(1000);

export const TimeSchema = z.object({
  occurredFrom: z.string().datetime().optional(),
  occurredTo: z.string().datetime().optional(),
  timePrecision: z.enum(["instant", "day", "week", "month", "relative", "unknown"]),
  originalTimeText: text.optional(),
  timezone: z.string().max(100).optional(),
  anchor: z.string().datetime().optional(),
  confidence: z.enum(["certain", "uncertain"]),
}).strict();

export const SubjectSchema = z.object({
  subjectId: id,
  canonicalName: text,
  type: z.enum(["person", "system", "component", "concept", "role", "document", "value"]),
  wikiPageId: id,
  parentSubjectId: id.optional(),
  sectionKey: id,
  identityKey: z.string().min(1).max(512),
  identity: text.optional(),
  aliases: z.array(text).max(32),
}).strict();

export const EvidenceSchema = z.object({
  evidenceId: id.optional(),
  messageId: z.string().min(1).max(200).optional(),
  sourceId: z.string().uuid(),
  sourceVersion: z.number().int().positive(),
  quote: text,
  quoteHash: z.string().regex(/^[a-f0-9]{64}$/),
  position: z.number().int().nonnegative(),
  attribution: z.enum(["user_stated", "assistant_unverified", "document_reported"]),
}).strict();

export const EventFactSchema = z.object({
  factRef: id, fromSubjectId:id, toSubjectId:id, relation:z.string().trim().min(1).max(80), text,
  relationType:z.enum(["action","association"]).optional(), time:TimeSchema,
  certainty:z.enum(["reported","inferred","disputed"]), status:z.enum(["active","disputed","retracted"]).default("active"),
  evidenceRefs:z.array(id).min(1).max(96),
}).strict();
export const EventSchema = z.object({
  eventId:id,title:text,summary:z.string().trim().min(1).max(8000),time:TimeSchema,
  subjectIds:z.array(id).min(1).max(12),evidenceRefs:z.array(id).min(1).max(384),facts:z.array(EventFactSchema).max(96),
}).strict();

export const EdgeSchema = z.object({
  edgeId: id,
  factRef: id.optional(),
  eventId: id.optional(),
  fromSubjectId: id,
  toSubjectId: id,
  relation: z.string().trim().min(1).max(80),
  relationType: z.enum(["action", "state", "association"]).optional(),
  relationLabel: z.string().trim().min(1).max(80).optional(),
  description: text,
  factKind: z.enum(["event", "state"]).default("event"),
  stateSlotKey: z.string().min(1).max(512).optional(),
  time: TimeSchema,
  observedAt: z.string().datetime().optional(),
  recordedAt: z.string().datetime(),
  certainty: z.enum(["reported", "inferred", "disputed"]),
  status: z.enum(["active", "superseded", "disputed", "retracted"]),
  attribution: EvidenceSchema.shape.attribution,
  semanticHash: z.string().regex(/^[a-f0-9]{64}$/),
  evidence: z.array(EvidenceSchema).min(1).max(96),
}).strict().superRefine((v, ctx) => {
  if (v.factKind === "state" || v.stateSlotKey) ctx.addIssue({ code: "custom", message: "State fact edges are forbidden; store states on Wiki subjects" });
  if (v.fromSubjectId === v.toSubjectId) ctx.addIssue({ code: "custom", message: "Self-loop fact edges are forbidden" });
});

export const AttributeSchema = z.object({
  attributeId: id,
  subjectId: id,
  kind: z.enum(["background", "role", "expertise", "interest", "design", "component_property"]),
  text,
  evidence: EvidenceSchema,
  evidenceRefs: z.array(id).min(1).max(96).optional(),
}).strict();

export const WikiStateClaimSchema = z.object({
  stateId: id,
  subjectId: id,
  property: z.string().trim().min(1).max(120).regex(/^[a-z][a-z0-9_]{0,119}$/),
  value: text,
  scope: z.string().trim().max(120).optional(),
  time: TimeSchema,
  certainty: z.enum(["reported", "inferred", "disputed"]),
  status: z.enum(["active", "disputed", "retracted"]).default("active"),
  // Optional only for historical reads; compiler/publication require an Event for new claims.
  eventId: id.optional(),
  recordedAt: z.string().datetime(),
  evidence: EvidenceSchema,
  evidenceRefs: z.array(id).min(1).max(96).optional(),
}).strict();

export const EventMembershipSchema = z.object({ eventId:id, subjectId:id }).strict();

export const SubjectRedirectSchema = z.object({
  subjectId: id,
  canonicalSubjectId: id,
  mergeDecisionId: id,
  active: z.boolean(),
  updatedAt: z.string().datetime(),
}).strict().superRefine((v, ctx) => {
  if (v.subjectId === v.canonicalSubjectId) {
    ctx.addIssue({ code: "custom", message: "Self-redirect is forbidden" });
  }
});

export const MergeDecisionRecordSchema = z.object({
  decisionId: id,
  pairKey: z.string().min(1).max(512),
  leftSubjectId: id,
  rightSubjectId: id,
  winnerSubjectId: id.optional(),
  loserSubjectId: id.optional(),
  leftRevision: z.string().min(1).max(200),
  rightRevision: z.string().min(1).max(200),
  decision: z.enum(["same", "different", "uncertain"]),
  status: z.enum(["dry_run", "committed", "reverted", "failed", "skipped"]),
  score: z.number().min(-1).max(1),
  verifierFingerprint: z.string().min(1).max(200),
  reason: z.string().max(1000),
  supportingEvidenceRefs: z.array(z.string().min(1).max(200)).max(64),
  leftEvidenceRefs: z.array(z.string().min(1).max(200)).max(32),
  rightEvidenceRefs: z.array(z.string().min(1).max(200)).max(32),
  rewriterArtifact: z.unknown().optional(),
  mergedMembers: z.array(id).max(4096).optional(),
  previousRedirects: z.array(z.object({subject_id:id,canonical_subject_id:id,merge_decision_id:id,active:z.union([z.number(),z.boolean()]),updated_at:z.string()})).max(4096).optional(),
  error: z.string().max(1000).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();

export const DreamingJobSchema = z.object({
  jobKey: z.string().min(1).max(512),
  subjectId: id,
  revision: z.string().min(1).max(200),
  status: z.enum(["pending", "running", "completed", "failed"]),
  attempts: z.number().int().nonnegative(),
  leaseToken: z.string().nullable().optional(),
  leaseUntil: z.string().nullable().optional(),
  nextAttemptAt: z.string().datetime(),
  lastError: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();

export const GraphDataSchema = z.object({
  subjects: z.array(SubjectSchema).max(96),
  events: z.array(EventSchema).max(96),
  edges: z.array(EdgeSchema).max(96),
  attributes: z.array(AttributeSchema).max(96),
}).strict();

export type Subject = z.infer<typeof SubjectSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
export type MemoryEvent = z.infer<typeof EventSchema>;
export type FactEdge = z.infer<typeof EdgeSchema>;
export type Attribute = z.infer<typeof AttributeSchema>;
export type GraphData = z.infer<typeof GraphDataSchema>;
export type WikiStateClaim = z.infer<typeof WikiStateClaimSchema>;
export type EventMembership = z.infer<typeof EventMembershipSchema>;
export type SubjectRedirect = z.infer<typeof SubjectRedirectSchema>;
export type MergeDecisionRecord = z.infer<typeof MergeDecisionRecordSchema>;
export type DreamingJob = z.infer<typeof DreamingJobSchema>;

export interface GraphPublication extends GraphData {
  pages: import("./ingest-store").Publication[];
  knowledge?: import("./canonical-wiki-knowledge").CanonicalWikiKnowledge[];
  compilerVersion: "v6";
  evidence: Evidence[];
  states?: WikiStateClaim[];
  memberships?: EventMembership[];
}

export function normalizeStateProperty(property: string): string {
  const normalized = property.normalize("NFKC").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  const aliases: Record<string, string> = {
    current_version: "deployed_version",
    deployment_version: "deployed_version",
    version: "deployed_version",
  };
  return aliases[normalized] ?? normalized;
}

export function normalizeStateScope(scope?: string): string {
  if (!scope) return "";
  return scope.normalize("NFKC").trim().toLowerCase();
}
