import { boundedText } from "../http-body";
import { SessionSnapshotSchema } from "./session-snapshot";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { IngestStore } from "./ingest-store";
import type { SessionIngestor } from "./session-ingestor";
import { NamespaceSchema } from "./types";

export function createCompletionApi(ingestor: SessionIngestor<IngestStore>, token: string, epoch: () => Promise<string|null> = async () => null) {
  if (!/^[\x21-\x7e]{32,}$/.test(token)) throw new Error("Invalid Graph completion token");
  const expected = Buffer.from(`Bearer ${token}`);
  return async (request: Request): Promise<Response> => {
    const supplied = Buffer.from(request.headers.get("authorization") ?? "");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return new Response(null, { status: 401 });
    }
    const current=await epoch();
    const suppliedEpoch=request.headers.get("x-deployment-epoch");
    if(current && suppliedEpoch!==current) {
      if(suppliedEpoch!==null && !z.string().uuid().safeParse(suppliedEpoch).success) return new Response(null,{status:400});
      return new Response(null,{status:204});
    }
    if(!current && suppliedEpoch!==null) return new Response(null,{status:409});
    const body=await boundedText(request,512*1024);
    if(body===undefined)return new Response(null,{status:413});
    let json:unknown;try{json=JSON.parse(body);}catch{return new Response(null,{status:400});}
    const value = SessionSnapshotSchema.safeParse(json);
    if (!value.success) return new Response(null, { status: 400 });
    if (!ingestor.authorized(value.data.namespace)) return new Response(null, { status: 403 });
    // Let store failures escape so the Host leaves the event eligible for redelivery.
    try { await ingestor.enqueueSnapshot(value.data); }
    catch(error) { if(error instanceof Error && error.message.startsWith("Snapshot quarantined"))return new Response(null,{status:422}); throw error; }
    return new Response(null, { status: 204 });
  };
}
