import { z } from "zod";
import { EvidenceSchema, TimeSchema } from "./v2-types";

const id = z.string().min(1).max(200).regex(/^[\p{L}\p{N}_-]+$/u);
const text = z.string().trim().min(1).max(1000);

export const WikiStateClaimSchema = z.object({
  stateId: id,
  subjectId: id,
  property: z.string().trim().min(1).max(120).regex(/^[a-z][a-z0-9_]{0,119}$/),
  value: text,
  scope: z.string().trim().max(120).optional(),
  time: TimeSchema,
  certainty: z.enum(["reported", "inferred", "disputed"]),
  status: z.enum(["active", "disputed", "retracted"]).default("active"),
  eventId: id.optional(),
  recordedAt: z.string().datetime(),
  evidence: EvidenceSchema,
}).strict();

export const EventMembershipSchema = z.object({
  eventId: id,
  subjectId: id,
  narrativeText: z.string().trim().min(1).max(2000),
  time: TimeSchema,
  evidence: EvidenceSchema,
}).strict();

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
  mergedMembers: z.array(id).max(128).optional(),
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

export type WikiStateClaim = z.infer<typeof WikiStateClaimSchema>;
export type EventMembership = z.infer<typeof EventMembershipSchema>;
export type SubjectRedirect = z.infer<typeof SubjectRedirectSchema>;
export type MergeDecisionRecord = z.infer<typeof MergeDecisionRecordSchema>;
export type DreamingJob = z.infer<typeof DreamingJobSchema>;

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
