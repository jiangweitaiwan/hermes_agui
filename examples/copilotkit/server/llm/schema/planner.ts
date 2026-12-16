import { z } from "zod";

export const PlannerOutputSchema = z.object({
  retrieve: z.boolean(),
  query: z.string().trim().min(1).max(2048).optional(),
}).strict().superRefine((v, ctx) => {
  if (v.retrieve && !v.query) ctx.addIssue({ code: "custom", path: ["query"], message: "query required when retrieve is true" });
  if (!v.retrieve && v.query !== undefined) ctx.addIssue({ code: "custom", path: ["query"], message: "query must be omitted when retrieve is false" });
});

export type PlannerResult =
  | { retrieve: false }
  | { retrieve: true; query: string };
