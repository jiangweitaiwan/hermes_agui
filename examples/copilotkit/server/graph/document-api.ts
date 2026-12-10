import { sensitive } from "./session-ingestor";
import { z } from "zod";
import { BotError } from "../bots/types";
import { sameOrigin } from "../bots/api";
import { boundedText } from "../http-body";
import type { createBotManagement } from "../bots/application";
import type { MemoryEvolution } from "./evolution";
import type { Namespace } from "./types";
import { UploadSchema } from "./ingest-queue";
import { listDocuments } from "./document-list";

const Visibility = z.enum(["bot_private", "project_shared"]);
const Upload = UploadSchema.extend({ visibility: Visibility });
const Query = z.object({ scope: z.enum(["all", "bot_private", "project_shared"]).default("all"),
  limit: z.coerce.number().int().min(1).max(100).default(50), after: z.string().max(128).default("") }).strict();
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
export function isDocumentRoute(path: string) { return /^\/api\/graph\/[^/]+\/(documents(?:\/[^/]+)?|jobs\/[^/]+\/retry)$/.test(path); }
interface Options {
  management?: ReturnType<typeof createBotManagement>; evolution?: MemoryEvolution; provider?: unknown;
  retained: (ns: Namespace, bot: string) => boolean;
}
export function createDocumentApi(options: Options) {
  return async (request: Request) => {
    try {
      if (!options.management) throw new BotError(503, "Managed authentication required");
      if (!sameOrigin(request)) throw new BotError(403, "Origin denied");
      const identity = options.management.auth.authenticate(request);
      if (!identity) throw new BotError(401, "Authentication required");
      const {url,botId,kind,id,retry} = documentRoute(request);
      await options.management.manager.sync();
      const bot = options.management.manager.owned(botId, identity), memory = bot.runtime.memory;
      if (!memory || bot.record.status !== "active" || memory.principal !== identity.principal || memory.projectId !== identity.projectId) throw new BotError(404, "Unknown Bot");
      const namespace = { principal: memory.principal, projectId: memory.projectId, botId };
      const check = () => {
        if (options.management!.manager.owned(botId, identity).record.status !== "active") throw new BotError(404,"Unknown Bot");
        if (!options.retained({...namespace,visibility:"bot_private"},botId)) throw new BotError(404,"Unknown Bot");
      };
      check();
      const evolution = options.evolution;
      if (!evolution || !options.provider) throw new BotError(503, "Graph Memory disabled");
      await evolution.reconcile();
      const {result,status} = await documentOperation(request,url,{kind,id,retry},namespace,evolution,options.retained);
      await options.management.manager.sync(); check();
      return json(result,status);
    } catch (error) {
      return documentError(error);
    }
  };
}
async function body(request: Request) {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw new BotError(415,"JSON required");
  // Worst case JSON escapes each source byte as six bytes, plus bounded metadata.
  let text: string | undefined;
  try { text = await boundedText(request,6*1048576+8192,true); }
  catch { throw new BotError(400,"Invalid UTF-8 request"); }
  if (text === undefined) throw new BotError(413,"Request body too large");
  return JSON.parse(text);
}

function documentRoute(request: Request) {
  const url = new URL(request.url), match = url.pathname.match(/^\/api\/graph\/([a-z][a-z0-9_-]{0,63})\/(documents|jobs)(?:\/([a-f0-9-]{36})(\/retry)?)?$/);
  if (!match) throw new BotError(400, "Invalid document route");
  const [,botId,kind,id,retry] = match;
  if (id) z.string().uuid().parse(id);
  return {url,botId,kind,id,retry};
}

async function documentPage(queue: MemoryEvolution["queue"], namespace: Omit<Namespace,"visibility">, url: URL, retained: Options["retained"]) {
    if (new Set(url.searchParams.keys()).size !== [...url.searchParams].length) throw new BotError(400,"Duplicate query parameter");
    const query = Query.parse(Object.fromEntries(url.searchParams));
    if (query.after && !/^(bot_private|project_shared):[a-f0-9-]{36}$/.test(query.after)) throw new BotError(400,"Invalid cursor");
    const scopes = query.scope === "all" ? ["bot_private","project_shared"] as const : [query.scope];
    const documents = (await Promise.all(scopes.map(async visibility => {
      const prefix = `${visibility}:`;
      if (query.after && query.after > prefix && !query.after.startsWith(prefix)) return [];
      return listDocuments(queue,{...namespace,visibility},query.after.startsWith(prefix) ? query.after.slice(prefix.length) : "",query.limit+1);
    }))).flat().filter(doc => retained({...namespace,visibility:doc.visibility},doc.ownerBotId))
      .sort((a,b) => `${a.visibility}:${a.sourceId}`.localeCompare(`${b.visibility}:${b.sourceId}`));
    const page = documents.slice(0,query.limit), last = page.at(-1);
    return { documents: page, ...(documents.length>query.limit && last ? {nextCursor:`${last.visibility}:${last.sourceId}`} : {}) };
}

async function uploadInput(request: Request) {
    const input = Upload.parse(await body(request));
    if (!input.content.trim() || input.content.includes("\0") || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(input.content)) throw new BotError(400,"Invalid UTF-8 document text");
    if (Buffer.byteLength(input.content)>1048576) throw new BotError(413,"Document exceeds 1 MiB");
    if (sensitive(input.title + "\n" + input.content)) throw new BotError(400,"Sensitive document rejected");
    if (!/\.(txt|md|markdown)$/i.test(input.title)) throw new BotError(400,"Unsupported file type");
  return input;
}

function noQuery(url: URL) { if (url.search) throw new BotError(400,"Unexpected query"); }

async function documentOperation(request: Request, url: URL, target: {kind: string; id?: string; retry?: string}, namespace: Omit<Namespace,"visibility">, evolution: MemoryEvolution, retained: Options["retained"]) {
  const {kind,id,retry} = target;
  let result: unknown, status = 200;
  if (kind === "documents" && !id && request.method === "GET") {
    result = await documentPage(evolution.queue,namespace,url,retained);
  } else if (kind === "documents" && !id && request.method === "POST") {
    noQuery(url);
    const input = await uploadInput(request);
    const {visibility,...upload} = input, ns = {...namespace,visibility};
    const jobId = await evolution.queue.enqueue(ns,upload,undefined,true), job = await evolution.queue.status(ns,jobId);
    result = {jobId,sourceId:job.source,version:job.version,visibility,status:"accepted"}; status = 202;
  } else if (kind === "documents" && id && !retry && request.method === "DELETE") {
    const query = z.object({visibility:Visibility}).strict().parse(Object.fromEntries(url.searchParams));
    await evolution.queue.revoke({...namespace,visibility:query.visibility},id,true);
    result = {status:"revoked"};
  } else if (kind === "jobs" && id && retry && request.method === "POST") {
    noQuery(url);
    const input = z.object({visibility:Visibility}).strict().parse(await body(request));
    await evolution.queue.retry({...namespace,visibility:input.visibility},id,true);
    result = {jobId:id,status:"pending"}; status = 202;
  } else throw new BotError(405,"Method not allowed");
  return {result,status};
}

function documentError(error: unknown) {
  if (error instanceof BotError) return json({error:error.message},error.status);
  if (error instanceof z.ZodError || error instanceof SyntaxError) return json({error:"Invalid document request"},400);
  const message = error instanceof Error ? error.message : "";
  if (message === "Incompatible Graph job embedding identity") return json({
    error:"Job uses a previous embedding configuration. Import a new document or update its content to ingest with current settings.",
    code:"job_embedding_conflict",
  },409);
  const conflicts = ["Idempotency conflict","Source revoked","Job is not retryable","Session completion is immutable"];
  if (conflicts.includes(message)) return json({error:message},409);
  if (["Source outside owning scope","Unknown source in namespace","Unknown job in namespace"].includes(message)) return json({error:"Document or job unavailable"},404);
  return json({error:"Graph temporarily unavailable"},503);
}
