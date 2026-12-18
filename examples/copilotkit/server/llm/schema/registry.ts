import { z } from "zod";
import { QueryPlanSchema } from "./query";
import { PlannerOutputSchema } from "./planner";
import { V4StorySchema } from "./v4-story";
import { V5ParserLLMOutputSchema } from "./v5-parser";
import { V5RelationOutputSchema } from "./v5-relations";
import { V5VerifierOutputSchema, V5RewriterOutputSchema } from "./v5-dreaming";
export const schemas: Record<string, z.ZodTypeAny> = {
  "ingest-parser": V5ParserLLMOutputSchema,
  "ingest-abstractor": V5RelationOutputSchema,
  "retrieve-planner": PlannerOutputSchema,
  "retrieve-parser": QueryPlanSchema,
  "retrieve-storyteller": V4StorySchema,
  "dreaming-verifier": V5VerifierOutputSchema,
  "dreaming-rewriter": V5RewriterOutputSchema,
};
/** Explicit subset; unsupported types fail at startup. Refinements remain server-side. */
export function outputSchema(schema:z.ZodTypeAny): Record<string,unknown> {
  const d=schema._def;
  if(schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion)return {anyOf:d.options.map((s:z.ZodTypeAny)=>outputSchema(s))};
  if(schema instanceof z.ZodEffects)return outputSchema(d.schema);
  if(schema instanceof z.ZodOptional || schema instanceof z.ZodDefault)return outputSchema(d.innerType);
  if(schema instanceof z.ZodObject){
    const properties:Record<string,unknown>={},required:string[]=[];
    for(const [key,value] of Object.entries(schema.shape) as [string,z.ZodTypeAny][]){
      properties[key]=outputSchema(value);if(!value.isOptional())required.push(key);
    }
    return {type:"object",properties,required,additionalProperties:false};
  }
  if(schema instanceof z.ZodArray)return {type:"array",items:outputSchema(d.type),...(d.minLength?{minItems:d.minLength.value}:{}),...(d.maxLength?{maxItems:d.maxLength.value}:{})};
  if(schema instanceof z.ZodEnum)return {type:"string",enum:d.values};
  if(schema instanceof z.ZodLiteral)return {type:typeof d.value,enum:[d.value]};
  if(schema instanceof z.ZodBoolean)return {type:"boolean"};
  return scalarSchema(schema);
}
function scalarSchema(schema:z.ZodTypeAny):Record<string,unknown>{
  const d=schema._def;
  if(schema instanceof z.ZodString){
    const out:Record<string,unknown>={type:"string"};
    for(const c of d.checks){if(c.kind==="min")out.minLength=c.value;if(c.kind==="max")out.maxLength=c.value;}
    return out;
  }
  if(schema instanceof z.ZodNumber){
    const out:Record<string,unknown>={type:"number"};
    for(const c of d.checks){if(c.kind==="int")out.type="integer";if(c.kind==="min")out.minimum=c.value;if(c.kind==="max")out.maximum=c.value;}
    return out;
  }
  throw new Error("Unsupported output schema type");
}
