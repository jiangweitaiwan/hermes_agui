import { z } from "zod";
import { SubjectSchema, AttributeSchema } from "../../graph/graph-types";
import { parserText as text, parserRef as ref } from "../../graph/time-expression";

const quote = z.object({ quote: z.string().min(1).max(1000), position: z.number().int().nonnegative() });
const certainty = z.enum(["reported", "inferred", "disputed"]);
const propertyName = z.string().trim().min(1).max(120).regex(/^[a-z][a-z0-9_]{0,119}$/);

export const V5WikiAttributeParsedSchema = quote.extend({
  kind: AttributeSchema.shape.kind,
  text,
}).strict();

export const V5WikiStateParsedSchema = quote.extend({
  property: propertyName,
  value: text,
  scope: z.string().trim().min(1).max(120).optional(),
  timeText: z.string().max(100),
  certainty,
  narrativeRef: ref,
}).strict();

export const V5WikiDraftParsedSchema = quote.extend({
  ref,
  name: text,
  type: SubjectSchema.shape.type,
  identity: text.optional(),
  aliases: z.array(text).max(20),
  parentRef: ref.optional(),
  attributes: z.array(V5WikiAttributeParsedSchema).max(64),
  states: z.array(V5WikiStateParsedSchema).max(64),
}).strict();

export const V5NarrativeParsedSchema = quote.extend({
  ref,
  eventRef: ref,
  text,
  subjectRefs: z.array(ref).min(1).max(12),
  timeText: z.string().max(100),
  anchorRef: ref.optional(),
}).strict();

export const V5EventDraftSchema = z.object({ ref, title: text, summary: text }).strict();

export const V5ParsedSchema = z.object({
  events: z.array(V5EventDraftSchema).max(96),
  wikis: z.array(V5WikiDraftParsedSchema).max(96),
  narratives: z.array(V5NarrativeParsedSchema).max(96),
}).strict();

/** Provider contract: positions and defaults are resolved by code. */
export const V5ParserLLMOutputSchema = z.object({
  events: z.array(V5EventDraftSchema).max(96),
  wikis: z.array(
    V5WikiDraftParsedSchema.omit({ position: true }).extend({
      aliases: z.array(text).max(20).optional(),
      attributes: z.array(V5WikiAttributeParsedSchema.omit({ position: true }).strict()).max(64),
      states: z.array(
        V5WikiStateParsedSchema.omit({ position: true }).extend({
          timeText: z.string().max(100).optional(),
        }).strict(),
      ).max(64),
    }).strict(),
  ).max(96),
  narratives: z.array(
    V5NarrativeParsedSchema.omit({ position: true }).extend({
      timeText: z.string().max(100).optional(),
    }).strict(),
  ).max(96),
}).strict().describe(
  "events: [{ref,title,summary}] (complete grounded event descriptions, each with at least one narrative). wikis: ref,name,type,identity?,aliases?,parentRef?,quote,attributes:[{kind,text,quote}],states:[{property,value,scope?,timeText?,quote,certainty,narrativeRef}]. narratives: ref,eventRef,text,subjectRefs,timeText?,anchorRef?,quote. All top-level arrays required. Exact continuous source quotes only. No positions, reasoning, UTC timestamps or DB IDs.",
);

export type V5Parsed = z.infer<typeof V5ParsedSchema>;
export type V5ParserLLMOutput = z.infer<typeof V5ParserLLMOutputSchema>;
