import { z } from "zod";

export const V5VerifierOutputSchema = z.object({
  decision: z.enum(["same", "different", "uncertain"]),
  reason: z.string().trim().min(1).max(1000),
  supportingEvidenceRefs: z.array(z.string().trim().min(1).max(200)).max(64),
}).strict().describe(
  "decision ('same'|'different'|'uncertain'), reason, supportingEvidenceRefs (provided opaque evidence refs only; 'same' requires refs from both sides).",
);

export const V5RewriterOutputSchema = z.object({
  canonicalName: z.string().trim().min(1).max(200),
  aliases: z.array(z.string().trim().min(1).max(200)).max(32),
  summary: z.string().trim().min(1).max(2000),
  attributeSections: z.array(z.object({
    kind: z.enum(["background", "role", "expertise", "interest", "design", "component_property"]),
    text: z.string().trim().min(1).max(1000),
    claimRefs: z.array(z.string().trim().min(1).max(200)).min(1).max(32),
  }).strict()).max(96),
}).strict().describe(
  "canonicalName (from supplied names/aliases), aliases, summary, attributeSections:[{kind,text,claimRefs}]. Every rewritten statement must cite original claimRefs; never invent state/value/time or drop evidence.",
);

export type V5VerifierOutput = z.infer<typeof V5VerifierOutputSchema>;
export type V5RewriterOutput = z.infer<typeof V5RewriterOutputSchema>;
