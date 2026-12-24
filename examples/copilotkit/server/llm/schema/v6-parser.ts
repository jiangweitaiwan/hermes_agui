import { z } from "zod";
import { SubjectSchema, AttributeSchema } from "../../graph/graph-types";
import { parserText as text, parserRef as ref } from "../../graph/time-expression";
const evidenceRefs = z.array(ref).min(1).max(96);
const certainty = z.enum(["reported", "inferred", "disputed"]);
const temporal = { timeText: z.string().trim().min(1).max(100).optional(), anchorRef: ref.optional() };
export const EvidenceDraftSchema = z.object({ ref, messageId: z.string().min(1).max(200).optional(), quote: z.string().min(1).max(1000) }).strict();
export const FactDraftSchema = z.object({ ref, fromRef: ref, toRef: ref, relation: z.string().trim().min(1).max(80), text, relationType: z.enum(["action", "association"]).optional(), certainty, ...temporal, evidenceRefs }).strict();
export const EventDraftSchema = z.object({ ref, title: text, summary: z.string().trim().min(1).max(8000), subjectRefs: z.array(ref).min(1).max(12), ...temporal, evidenceRefs, facts: z.array(FactDraftSchema).max(96) }).strict();
export const WikiDraftSchema = z.object({ ref, name: text, type: SubjectSchema.shape.type, identity: text.optional(), aliases: z.array(text).max(20).default([]), parentRef: ref.optional(), evidenceRefs,
  attributes: z.array(z.object({kind: AttributeSchema.shape.kind,text,evidenceRefs}).strict()).max(64),
  states: z.array(z.object({property:z.string().trim().min(1).max(120).regex(/^[a-z][a-z0-9_]{0,119}$/),value:text,scope:z.string().trim().min(1).max(120).optional(),eventRef:ref,...temporal,certainty,evidenceRefs}).strict()).max(64),
}).strict();
export const V6ParserOutputSchema = z.object({ evidence: z.array(EvidenceDraftSchema).max(384), events: z.array(EventDraftSchema).max(96), wikis: z.array(WikiDraftSchema).max(96) }).strict().describe("evidence:[{ref,messageId? (required for message-aware sessions),quote}]; events:[{ref,title,summary,subjectRefs,timeText?,anchorRef?,evidenceRefs,facts:[{ref,fromRef,toRef,relation,text,relationType?:action|association,certainty,timeText?,anchorRef?,evidenceRefs}]}]; wikis:[{ref,name,type,identity?,aliases?,parentRef?,evidenceRefs,attributes:[{kind,text,evidenceRefs}],states:[{property,value,scope?,eventRef,timeText?,anchorRef?,certainty,evidenceRefs}]}]. No narratives, positions, IDs, hashes or generated UTC timestamps. Empty top-level arrays are legal.");
export const V6ParsedSchema = V6ParserOutputSchema.extend({ evidence: z.array(EvidenceDraftSchema.extend({position:z.number().int().nonnegative()}).strict()).max(384) });
export type V6ParserOutput = z.infer<typeof V6ParserOutputSchema>;
export type V6Parsed = z.infer<typeof V6ParsedSchema>;
