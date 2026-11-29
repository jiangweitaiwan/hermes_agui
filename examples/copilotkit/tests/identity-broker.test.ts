import {expect,test} from "vitest";
import {BrokerPolicy,generationGrants,mergeGrants,broker} from "../server/storage/identity-broker";
const policy=BrokerPolicy.parse({project:"copilotkit-agui",region:"asia-east1",instance:"fixture",queues:["a","b"],prefix:"hermes-app",audience:"https://broker.run.app",caller:"deploy@copilotkit-agui.iam.gserviceaccount.com"});
test("broker has fixed grants, resource conditions, and no caller-supplied policy",()=>{
  const grants=generationGrants(policy,"123");
  expect(grants.map(g=>g.role)).toEqual(["roles/cloudsql.client","roles/cloudtasks.enqueuer"]);
  expect(grants.every(g=>g.condition?.expression && g.members[0]==="serviceAccount:hermes-app-123@copilotkit-agui.iam.gserviceaccount.com")).toBe(true);
  expect(()=>generationGrants(policy,"123' || true")).toThrow();
  const existing=[{role:"roles/viewer",members:["user:operator@example.test"]}];
  const merged=mergeGrants(existing,grants);
  expect(mergeGrants(merged,grants)).toEqual(merged);
  expect(merged[0]).toEqual(existing[0]);expect(existing).toHaveLength(1);
});
test("broker rejects unauthenticated mutation",async()=>{
  const response=await broker(policy).request("/grant",{method:"POST",body:JSON.stringify({operation:"123"})});
  expect(response.status).toBe(401);
});
