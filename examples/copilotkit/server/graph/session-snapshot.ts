import { z } from "zod";
import { NamespaceSchema } from "./types";
import { SessionMessageSchema } from "./session-messages";
import { digest } from "./wiki-store";

const id = z.string().min(1).max(512).refine(s => !s.includes("\0"));
export const SessionSnapshotSchema = z.object({
  contractVersion: z.literal(2), namespace: NamespaceSchema.extend({visibility:z.literal("bot_private")}),
  threadId: id, logicalSessionId: id, nativeSessionId: id,
  snapshotVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  profileRevision: z.string().min(1).max(200).optional(), capturedAt:z.string().datetime({offset:true}),
  admissionReason:z.enum(["idle","finalize"]),
  messages:z.array(SessionMessageSchema.omit({start:true,end:true})).min(2).max(4096),
  contentHash:z.string().regex(/^[a-f0-9]{64}$/),
}).strict().superRefine((v,ctx)=>{
  const encoded=canonicalMessages(v.messages);
  if(Buffer.byteLength(encoded)>256*1024)ctx.addIssue({code:"custom",message:"snapshot_too_large"});
  if(digest(encoded)!==v.contentHash)ctx.addIssue({code:"custom",message:"snapshot_hash_mismatch"});
  if(new Set(v.messages.map(m=>m.messageId)).size!==v.messages.length)ctx.addIssue({code:"custom",message:"duplicate_message_id"});
  if(v.messages[0]?.role!=="user" || !v.messages.some(m=>m.role==="assistant") || v.messages.some(m=>!m.content.trim()||m.content.includes("\0")))ctx.addIssue({code:"custom",message:"invalid_visible_history"});
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;
export function canonicalMessages(messages:SessionSnapshot["messages"]){
  return JSON.stringify(messages.map(m=>[m.messageId,m.role,m.timestamp??null,m.content]));
}
export type SnapshotOrigin = Omit<SessionSnapshot,"messages"|"namespace"|"contractVersion">;
/** Immutable candidate sources; visibility changes only in the graph publication transaction.
 * Superseded sources are tombstoned in the existing source liveness authority,
 * keeping every existing reader/cache/embedding authorization check fail closed.
 */
export function snapshotSchema(sqlite:boolean){
 const uuid=sqlite?"text":"uuid",bool=sqlite?"integer":"boolean",json=sqlite?"text":"jsonb";
 return `CREATE TABLE IF NOT EXISTS graph_session_snapshots (
 ns text NOT NULL, source ${uuid} NOT NULL, logical_key text NOT NULL, version bigint NOT NULL,
 content_hash text NOT NULL, metadata ${json} NOT NULL, state text NOT NULL DEFAULT 'candidate'
 CHECK(state IN ('candidate','active','superseded','revoked')), PRIMARY KEY(ns,source),
 UNIQUE(ns,logical_key,version), UNIQUE(ns,logical_key,content_hash));
 CREATE TABLE IF NOT EXISTS graph_session_heads (
 ns text NOT NULL, logical_key text NOT NULL, active_source ${uuid}, active_version bigint NOT NULL DEFAULT 0,
 revoked ${bool} NOT NULL DEFAULT ${sqlite?0:"false"}, PRIMARY KEY(ns,logical_key));
 CREATE TABLE IF NOT EXISTS graph_snapshot_repairs (
 ns text NOT NULL, subject_id text NOT NULL, generation bigint NOT NULL DEFAULT 1, PRIMARY KEY(ns,subject_id));`;
}
