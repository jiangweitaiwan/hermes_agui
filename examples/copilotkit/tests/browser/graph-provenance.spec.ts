import {expect,test} from "@playwright/test";
test("subject events, event sources and unavailable edge sources use real browser APIs",async({page})=>{
 const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));
 await page.goto("/");await page.getByLabel("存取金鑰").fill("owner-secret");await page.getByRole("button",{name:"登入",exact:true}).click();
 await page.getByRole("button",{name:"Graph Memory",exact:true}).click();
 const timeline=page.getByRole("region",{name:"Fact timeline",exact:true}).first();
 await expect(timeline).toContainText("FeatureHub 目前部署 v2");
 await timeline.locator("ol > li > details > summary").filter({hasText:"deployed_version"}).first().click();
 const sources=timeline.getByRole("region",{name:"Memory sources",exact:true}).first();
 await expect(sources).toContainText("Thread state");await expect(sources).toContainText("Runs: state");
 await expect(sources).toContainText("來源對話不可用");await expect(sources.getByRole("button",{name:"Open Session"})).toHaveCount(0);
 const events=timeline.getByRole("region",{name:"Related Events",exact:true}).first();
 await events.locator("details > summary").first().click();
 await expect(events.getByRole("region",{name:"Memory sources",exact:true})).toContainText("Thread state");
 await expect(events).toContainText("FeatureHub → v2");
 await timeline.getByText(/展開 Wiki 內 Subject/).click();
 await timeline.getByText("FeatureHub · system",{exact:true}).click();
 const subject=timeline.locator("details").filter({has:page.getByText("FeatureHub · system",{exact:true})}).last();
 await expect(subject.getByRole("region",{name:"Related Events",exact:true})).toContainText("11/05");
 expect(errors).toEqual([]);
});
test("Open Session selects the source thread and loads history; deleted history stays unavailable",async({page})=>{
 // UI contract: real Graph responses; availability/mapping and Host history use explicit fixtures.
 await page.route("**/api/graph/a/sources?**",async route=>{
  const response=await route.fetch(),value=await response.json();
  for(const source of value.sources)if(!("kind" in source.provenance)){source.availability="available";source.openThreadId="browser-source-thread";}
  await route.fulfill({response,json:value});
 });
 let deleted=false;const loaded:string[]=[];
 await page.route("**/api/threads/a/browser-source-thread/history",async route=>{
  loaded.push(route.request().url());
  await route.fulfill(deleted?{status:404,json:{error:"Deleted"}}:{json:{runs:[{input:{id:"source-user",role:"user",content:"Original source conversation"},status:"completed",events:[]}]}});
 });
 await page.goto("/");await page.getByLabel("存取金鑰").fill("owner-secret");await page.getByRole("button",{name:"登入",exact:true}).click();
 await page.getByRole("button",{name:"Graph Memory",exact:true}).click();
 const timeline=page.getByRole("region",{name:"Fact timeline",exact:true}).first();
 await timeline.locator("ol > li > details > summary").filter({hasText:"deployed_version"}).first().click();
 await timeline.getByRole("button",{name:"Open Session",exact:true}).first().click();
 await expect(page.getByText("Original source conversation",{exact:true})).toBeVisible();
 expect(loaded.length).toBeGreaterThanOrEqual(2);
 await page.getByRole("button",{name:"Graph Memory",exact:true}).click();
 await timeline.locator("ol > li > details > summary").filter({hasText:"deployed_version"}).first().click();
 deleted=true;await timeline.getByRole("button",{name:"Open Session",exact:true}).first().click();
 await expect(timeline.getByRole("alert")).toContainText("原始對話已刪除或無權存取");
 await expect(page.getByRole("button",{name:"Graph Memory",exact:true})).toHaveAttribute("aria-current","page");
});
