import { z } from "zod";
import { SubjectSchema } from "../../graph/v2-types";
import { parserText as text, parserRef as ref } from "../../graph/time-expression";
const quote = z.object({ quote: z.string().min(1).max(1000), position: z.number().int().nonnegative() });
export const ParsedSchema = z.object({
  subjects: z.array(quote.extend({ ref, name: text, type: SubjectSchema.shape.type, identity: text.optional(),
    aliases: z.array(text).max(20), parentRef: ref.optional(), grouping: z.enum(["independent", "component-of"]),
  }).strict()).max(96),
  narratives: z.array(quote.extend({ ref, text, subjectRefs: z.array(ref).min(1).max(12), timeText: z.string().max(100),
    anchorRef: ref.optional(), eventRef: ref,
  }).strict()).max(96),
  stableAttributes: z.array(quote.extend({ subjectRef: ref, kind: z.enum(["background", "role", "expertise", "interest", "design", "component_property"]), text }).strict()).max(96),
}).strict();

/** Provider contract: identifiers, positions and defaults are resolved by code. */
export const ParserLLMOutputSchema = z.object({
  subjects: z.array(ParsedSchema.shape.subjects.element.omit({ position: true, grouping: true })
    .extend({ aliases: z.array(text).max(20).optional() }).strict()).max(96),
  narratives: z.array(ParsedSchema.shape.narratives.element.omit({ position: true })
    .extend({ timeText: z.string().max(100).optional() }).strict()).max(96),
  stableAttributes: z.array(ParsedSchema.shape.stableAttributes.element.omit({ position: true }).strict()).max(96),
}).strict().describe("Subjects: ref,name,type,identity?,aliases?,parentRef?,quote. Narratives: ref,text,subjectRefs,eventRef,timeText?,anchorRef?,quote. stableAttributes: subjectRef,kind,text,quote. All arrays required. Quotes are exact continuous source spans; use sufficient context to identify a unique occurrence. No positions, grouping, timestamps or timeExpression.");
