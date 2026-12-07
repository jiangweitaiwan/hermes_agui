import { expect, test, vi } from "vitest";
import { Pool } from "pg";
import { GoogleAuth } from "google-auth-library";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PostgresWikiStore } from "../server/graph/postgres-wiki-store";
import { PostgresDocumentIngestor } from "../server/graph/postgres-ingest-queue";
import { FilesystemGraphObjects } from "../server/graph/objects";
import { WikiGraphProvider } from "../server/graph/provider";
import { MemoryEvolution } from "../server/graph/evolution";
import { CloudTasksDelivery, TasksSchema } from "../server/graph/tasks";
import { workerHandler } from "../server/worker-http";
import { ControlStore } from "../server/llm/control-store";
import { controlFixture } from "./fixtures/llm-control";
import { meeting, fixtureModel } from "./fixtures/graph-v2/model";
const database=process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL;
test.skipIf(!database)("document HTTP queue contract: durable delivery recovery, restart, release pin, worker publication and indexing",async()=>{
  const admin=new Pool({connectionString:database}),name=`document_${randomUUID().replaceAll("-","")}`;
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8'`);
  const url=new URL(database!);url.pathname=`/${name}`;
  const root=mkdtempSync(join(tmpdir(),"document-delivery-"));
  const store=new PostgresWikiStore(url.href,new FilesystemGraphObjects(root)),{llm,policy}=controlFixture(),releases=new ControlStore(url.href,policy);
  let evolution:MemoryEvolution|undefined,tasks:CloudTasksDelivery|undefined;
  try {
    execFileSync(process.execPath,["--import","tsx","server/storage/migrate-cli.ts"],{env:{...process.env,AGUI_RUNTIME_DATABASE_URL:url.href},stdio:"pipe"});
    await releases.ensureInitialRelease(llm);
    const release=await releases.active(),ns={principal:"owner",projectId:"project",botId:"a",visibility:"bot_private" as const};
    const queue=new PostgresDocumentIngestor(store);queue.useReleases(releases);
    const id=await queue.enqueue(ns,{title:"Meeting.md",mime:"text/markdown",content:meeting,idempotencyKey:randomUUID()},undefined,true);
    expect((await queue.releaseForJob(await queue.status(ns,id)))!.release_id).toBe(release.release_id);
    vi.stubEnv("DOCUMENT_WORKER_TOKEN","document-worker-"+"x".repeat(32));
    tasks=new CloudTasksDelivery(store.pool,TasksSchema.parse({project:"test-project",location:"asia-east1",queue:"graph",workerUrl:"https://worker.run.app",serviceAccount:"worker@test-project.iam.gserviceaccount.com",tokenEnv:"DOCUMENT_WORKER_TOKEN"}));
    let unavailable=true;
    const delivery=tasks;
    const mock=vi.spyOn(GoogleAuth.prototype,"getClient").mockResolvedValue({request:async(value:any)=>{
      if(unavailable)throw new Error("Fixture dispatch outage");
      const payload=JSON.parse(Buffer.from(value.data.task.httpRequest.body,"base64").toString());
      expect(payload.jobId).toBe(id);
      const handle=workerHandler(evolution!,delivery,process.env.DOCUMENT_WORKER_TOKEN!);
      const response=await handle(new Request("https://worker.run.app/internal/jobs/process",{method:"POST",headers:{"Content-Type":"application/json","X-Worker-Token":process.env.DOCUMENT_WORKER_TOKEN!},body:JSON.stringify(payload)}));
      expect(response.status).toBe(200);
      return {data:{}};
    }} as any);
    expect(await tasks.reconcile()).toMatchObject({attempted:1,failed:1});
    expect((await queue.status(ns,id)).state).toBe("pending");
    // A new runtime/queue reads the same durable ledger after the acceptance process exits.
    evolution=new MemoryEvolution({provider:new WikiGraphProvider(store,10000),compiler:fixtureModel(),graphCompilerVersion:"v2"},()=>true,()=>true);
    const restored=evolution.queue as PostgresDocumentIngestor;restored.useReleases(releases);
    await restored.cancel(ns,id);await restored.retry(ns,id,true);
    expect((await restored.releaseForJob(await restored.status(ns,id)))!.release_id).toBe(release.release_id);
    unavailable=false;expect(await tasks.reconcile()).toMatchObject({attempted:1,failed:0});
    expect((await restored.status(ns,id)).state).toBe("completed");expect(await restored.graphSubjects(ns)).not.toHaveLength(0);
    const result=await evolution.options.provider.query({...ns,threadId:"new",runId:"new"},{text:"Bob",limit:10},new AbortController().signal);
    expect(result.status).toBe("ok");if(result.status==="ok")expect(result.hits.length).toBeGreaterThan(0);
    mock.mockRestore();
  } finally {
    vi.restoreAllMocks();vi.unstubAllEnvs();await evolution?.close();await tasks?.close();await releases.close();await store.close();
    await admin.query(`DROP DATABASE ${name}`);await admin.end();rmSync(root,{recursive:true,force:true});
  }
},60000);
