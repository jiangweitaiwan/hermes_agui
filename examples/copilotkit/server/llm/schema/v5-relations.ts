import { z } from "zod";
import { EdgeSchema } from "../../graph/graph-types";

/** V5 Abstractor produces only cross-subject action/association edges; never self-edges or scalar state edges. */
export const V5RelationOutputSchema = z.object({
  edges: z.array(z.object({
    narrativeRef: z.string().min(1).max(100),
    fromRef: z.string().min(1).max(100),
    toRef: z.string().min(1).max(100),
    relationLabel: EdgeSchema.innerType().shape.relationLabel.unwrap(),
    description: z.string().trim().min(1).max(1000),
    relationType: z.enum(["action", "association"]),
    certainty: z.enum(["reported", "inferred", "disputed"]),
  }).strict()).max(96),
}).strict().describe(
  "edges: [{narrativeRef,fromRef,toRef,relationLabel,description,relationType('action'|'association'),certainty}]. Only cross-subject source-supported relations; never self-edges or state edges.",
);

export type V5RelationOutput = z.infer<typeof V5RelationOutputSchema>;
