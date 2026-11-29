/** Dedicated Cloud Run service, operated separately from the deployment principal.
 * Deploy may invoke it but cannot update it, its policy, image or service account.
 * The only mutation is adding two fixed, resource-conditioned project bindings.
 */
import { createHash } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { z } from "zod";
import { readFile } from "node:fs/promises";

export const BrokerPolicy=z.object({project:z.literal("copilotkit-agui"),region:z.literal("asia-east1"),
  instance:z.string().regex(/^[a-z][a-z0-9-]+$/),queues:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/)).length(2),
  prefix:z.string().regex(/^[a-z][a-z0-9-]{3,10}$/),audience:z.string().url(),
  caller:z.string().regex(/^[a-zA-Z0-9._-]+@copilotkit-agui\.iam\.gserviceaccount\.com$/),
}).strict();
export type BrokerPolicy=z.infer<typeof BrokerPolicy>;
interface Binding {role:string;members:string[];condition?:{expression:string;title:string}}
export function generationGrants(policy:BrokerPolicy,operation:string):Binding[] {
  if(!/^[0-9]{1,20}$/.test(operation)) throw new Error("Invalid generation");
  const account=`${policy.prefix}-${operation}@${policy.project}.iam.gserviceaccount.com`;
  return [
    {role:"roles/cloudsql.client",members:[`serviceAccount:${account}`],condition:{title:"hermes-sql-generation",expression:`resource.name == 'projects/${policy.project}/instances/${policy.instance}'`}},
    {role:"roles/cloudtasks.enqueuer",members:[`serviceAccount:${account}`],condition:{title:"hermes-queues-generation",expression:policy.queues.map(q=>`resource.name == 'projects/${policy.project}/locations/${policy.region}/queues/${q}'`).join(" || ")}},
  ];
}
export function mergeGrants(existing:Binding[],requested:Binding[]) {
  const bindings=structuredClone(existing);
  for(const next of requested) {
    const found=bindings.find(b=>b.role===next.role && b.condition?.expression===next.condition?.expression && b.condition?.title===next.condition?.title);
    if(found) found.members=[...new Set([...found.members,...next.members])];else bindings.push(next);
  }
  return bindings;
}
export function broker(policy:BrokerPolicy) {
  const app=new Hono();
  const verifier=new OAuth2Client();
  app.post("/grant",async c=>{
    try {
      const header=c.req.header("X-Hermes-Broker-Authorization")??"";
      if(!header.startsWith("Bearer "))return c.json({error:"Unauthorized"},401);
      const claims=(await verifier.verifyIdToken({idToken:header.slice(7),audience:policy.audience})).getPayload();
      if(!claims?.email_verified || claims.email!==policy.caller)return c.json({error:"Forbidden"},403);
      const {operation,policyHash}=z.object({operation:z.string().regex(/^[0-9]{1,20}$/),policyHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(await c.req.json());
      const actualHash=createHash("sha256").update(JSON.stringify(policy,Object.keys(policy).sort())).digest("hex");
      if(policyHash!==actualHash)return c.json({error:"Broker policy drift"},409);
      const grants=generationGrants(policy,operation);
      const cloud=await new GoogleAuth({scopes:["https://www.googleapis.com/auth/cloud-platform"]}).getClient();
      const email=grants[0].members[0].slice("serviceAccount:".length);
      const sa=await cloud.request<{displayName:string;disabled?:boolean}>({url:`https://iam.googleapis.com/v1/projects/${policy.project}/serviceAccounts/${email}`});
      if(sa.data.disabled || sa.data.displayName!==`Hermes generation ${operation}`)return c.json({error:"Generation identity mismatch"},409);
      const base=`https://cloudresourcemanager.googleapis.com/v1/projects/${policy.project}`;
      const current=await cloud.request<{version:number;etag:string;bindings:Binding[]}>({url:base+":getIamPolicy",method:"POST",data:{options:{requestedPolicyVersion:3}}});
      if(!current.data.etag)throw new Error("IAM CAS unavailable");
      const bindings=mergeGrants(current.data.bindings??[],grants);
      await cloud.request({url:base+":setIamPolicy",method:"POST",data:{policy:{...current.data,version:3,bindings}}});
      const readback=await cloud.request<{bindings:Binding[]}>({url:base+":getIamPolicy",method:"POST",data:{options:{requestedPolicyVersion:3}}});
      for(const grant of grants) {
        if(!readback.data.bindings.some(b=>b.role===grant.role && b.condition?.expression===grant.condition?.expression && b.members.includes(grant.members[0])))throw new Error("IAM read-back mismatch");
      }
      return c.json({status:"GRANTED",operation,account:email,policyHash});
    } catch {return c.json({error:"Grant failed; no unconditioned fallback"},409);}
  });
  return app;
}
if(process.argv[1]?.endsWith("identity-broker.ts")) {
  const policy=BrokerPolicy.parse(JSON.parse(await readFile(process.env.DEPLOYMENT_IDENTITY_POLICY??"/etc/hermes/identity-policy.json","utf8")));
  serve({fetch:broker(policy).fetch,hostname:"0.0.0.0",port:Number(process.env.PORT??8080)});
}
