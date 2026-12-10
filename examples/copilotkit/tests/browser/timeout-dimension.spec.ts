import { test, expect } from "@playwright/test";
test("Runtime budgets stay read-only and locked embedding permits timeout edits",async({page})=>{
  const models=[{alias:"graph_embedding",provider:"test",model:"model",timeoutMs:30000,retries:0,maxTokens:1024,fallback:[],dimension:2048,version:"v1"}];
  await page.route("**/api/admin/llm/**",async route=>{
    const path=new URL(route.request().url()).pathname.split("/llm/")[1];
    const payload:Record<string,unknown>={draft:{config:{version:1,providers:[],models},revision:1,generation:1,release_id:"test"},
      providers:[{id:"test",driver:"vertex",models:["model"],modelsByRole:{graph_embedding:["model"]},credentialAvailable:true}],
      releases:{releases:[],events:[],next:null},tasks:{mode:"managed",roles:["graph_embedding"],embedding:{editable:false,reason:"Graph vectors already exist"},
        active:{release_id:"test",snapshot:{tasks:{}}},pipelineBudgets:{compilerTimeoutMs:490001,ingestEmbeddingDeadlineMs:31001,retrieveEmbeddingDeadlineMs:801}}};
    await route.fulfill({json:payload[path]});
  });
  await page.goto("/tests/fixtures/llm-control-browser.html");
  const budgets=page.getByRole("region",{name:"Pipeline Budgets"});
  await expect(budgets).toContainText("490001 ms");await expect(budgets).toContainText("31001 ms");await expect(budgets).toContainText("801 ms");
  await expect(budgets.locator("input, select, button")).toHaveCount(0);
  const embedding=page.getByRole("group",{name:"graph_embedding",exact:true});
  await expect(embedding.getByRole("combobox",{name:"Provider",exact:true})).toBeDisabled();
  await expect(embedding.getByRole("combobox",{name:"Model",exact:true})).toBeDisabled();
  await embedding.getByRole("spinbutton",{name:"timeoutMs",exact:true}).fill("32000");
  await expect(embedding.getByRole("spinbutton",{name:"timeoutMs",exact:true})).toHaveValue("32000");
});
