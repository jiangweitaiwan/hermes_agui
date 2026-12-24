import {test,expect} from "@playwright/test";
test("Inspector browses raw/usage/history and revalidates historical evidence through real API without Parser regeneration",async({page})=>{
 const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));
 await page.goto("/");await page.getByLabel("存取金鑰").fill("owner-secret");await page.getByRole("button",{name:"登入",exact:true}).click();
 await page.getByRole("button",{name:"Graph Memory",exact:true}).click();await page.getByRole("button",{name:"Ingest Jobs",exact:true}).click();
 await page.getByRole("button",{name:"Truncated.md",exact:true}).click();await page.getByRole("button",{name:/parser · failed/}).click();
 await page.getByRole("tab",{name:"Token Usage",exact:true}).click();await expect(page.getByRole("definition").filter({hasText:"7200"})).toBeVisible();await expect(page.getByText("992",{exact:true})).toBeVisible();
 await page.getByRole("tab",{name:"Raw Output",exact:true}).click();await expect(page.getByText('{"wikis":[',{exact:true})).toBeVisible();await expect(page.getByRole("button",{name:"Copy Raw Output"})).toBeEnabled();
 await page.getByRole("button",{name:"Back to jobs"}).click();await page.getByRole("button",{name:"Ambiguous.md",exact:true}).click();
 await page.getByRole("button",{name:/parser · needs_review/}).click();await page.getByLabel(/Resolve Evidence/).selectOption("6");
 await page.getByRole("button",{name:"Revalidate Evidence",exact:true}).click();await expect(page.getByRole("button",{name:"Revalidate Evidence",exact:true})).toBeDisabled();
 await page.request.post("/api/testing/ingest/tick");
 await expect(page.getByRole("button",{name:/parser · accepted/})).toBeVisible();
 await page.getByRole("button",{name:/parser · accepted/}).click();await expect(page.getByText(/Checkpoint reused/).first()).toBeVisible();
 await page.getByRole("button",{name:/wiki renderer · accepted/}).click();
 await page.getByRole("tab",{name:"Token Usage",exact:true}).click();await expect(page.getByText("Not applicable · deterministic stage",{exact:true})).toBeVisible();
 await page.getByRole("button",{name:/parser · accepted/}).click();
 await expect(page.getByLabel("Historical Attempt").locator("option")).toHaveCount(2);
 await page.getByLabel("Historical Attempt").selectOption({label:"Attempt 1 · superseded"});await page.getByRole("tab",{name:"Raw Output",exact:true}).click();await expect(page.getByRole("region",{name:"Stage Inspector"}).getByText(/"quote":"Alice"/,{exact:false})).toBeVisible();
 await page.getByRole("button",{name:"View Source",exact:true}).click();await expect(page.getByText("Alice Alice",{exact:true})).toBeVisible();
 await page.setViewportSize({width:390,height:844});await expect(page.getByRole("button",{name:"Back to jobs"})).toBeVisible();await page.getByRole("button",{name:"Back to jobs"}).click();await page.getByRole("button",{name:"Legacy.md",exact:true}).click();
 await expect(page.getByText("Stage details unavailable. This job was created before Ingest Inspector was enabled.",{exact:true})).toBeVisible();expect(errors).toEqual([]);
});

test("accepted Parser retains visible exclusion warnings and immutable provider quotes",async({page})=>{
 await page.goto("/");await page.getByLabel("存取金鑰").fill("owner-secret");await page.getByRole("button",{name:"登入",exact:true}).click();
 await page.getByRole("button",{name:"Graph Memory",exact:true}).click();await page.getByRole("button",{name:"Ingest Jobs",exact:true}).click();
 await page.getByRole("button",{name:"Warnings.md",exact:true}).click();await page.getByRole("button",{name:/parser · accepted/}).click();
 await expect(page.getByText("Accepted with warnings",{exact:true})).toBeVisible();
 await expect(page.getByText(/Evidence: .*1 excluded/)).toBeVisible();
 await page.getByRole("tab",{name:"Raw Output",exact:true}).click();await expect(page.getByRole("region",{name:"Stage Inspector"}).getByText(/missing original quote/)).toBeVisible();
 await page.getByRole("tab",{name:"Normalized JSON",exact:true}).click();await expect(page.getByRole("region",{name:"Stage Inspector"}).getByText(/missing original quote/)).toHaveCount(0);
});
