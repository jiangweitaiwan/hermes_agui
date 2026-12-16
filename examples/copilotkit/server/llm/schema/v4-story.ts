import { z } from "zod";

export const V4StorySchema = z.object({
  story: z.string().max(12000),
  eventRefs: z.array(z.string().min(1).max(256)).max(32),
  wikiRefs: z.array(z.string().min(1).max(256)).max(32),
}).strict();

export type V4StoryOutput = z.infer<typeof V4StorySchema>;
