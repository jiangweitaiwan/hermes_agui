import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
test("real document API: upload/update/shared ownership/retry/revoke and Bot switches",async({page})=>{
  test.skip(process.env.GRAPH_MEMORY_TEST!=="1","real graph fixture");
  const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));
  await page.goto("/");await page.getByLabel("存取金鑰").fill("owner-secret");await page.getByRole("button",{name:"登入",exact:true}).click();
  await page.getByRole("button",{name:"Graph Memory",exact:true}).click();await page.getByLabel("Memory Bot").selectOption("a");
  await page.getByRole("button",{name:"Documents",exact:true}).click();
  const region=page.getByRole("region",{name:"Documents",exact:true});
  const upload=async(name:string,text:string)=>{
    await region.locator('input[type="file"]').setInputFiles({name,mimeType:name.endsWith(".txt")?"text/plain":"text/markdown",buffer:Buffer.from(text)});
    await region.getByRole("button",{name:/Upload (document|new version)/}).click();
  };
  await upload("Architecture.md","The database uses PostgreSQL for durable document storage.");
  let row=region.getByRole("row").filter({hasText:"Architecture.md"});await expect(row).toContainText("completed");await expect(row).toContainText("v1");
  await row.getByRole("button",{name:"Update",exact:true}).click();await expect(region).toContainText("更新會保留歷史版本");
  await upload("Architecture.md","The database uses PostgreSQL version two for durable document storage.");await expect(row).toContainText("v2");await expect(row).toContainText("completed");
  await region.getByLabel("Visibility").selectOption("project_shared");await expect(region).toContainText("共享知識");
  await upload("Shared.txt","The project shares database architecture guidance.");
  await expect(region.getByRole("row").filter({hasText:"Shared.txt"})).toContainText("completed");
  mkdirSync("../../docs/assets/document-ingest",{recursive:true});
  await page.screenshot({path:"../../docs/assets/document-ingest/documents.png",fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await expect(region.getByRole("button",{name:"Refresh documents",exact:true})).toBeVisible();
  await page.screenshot({path:"../../docs/assets/document-ingest/documents-mobile.png",fullPage:true});
  await page.setViewportSize({width:1280,height:800});
  await page.getByLabel("Memory Bot").selectOption("b");await expect(region).not.toContainText("Architecture.md");
  const shared=region.getByRole("row").filter({hasText:"Shared.txt"});await expect(shared).toBeVisible();await expect(shared.getByRole("button")).toHaveCount(0);
  await page.getByLabel("Memory Bot").selectOption("a");
  await upload("Retry.txt","FAIL_DOCUMENT temporarily unavailable compiler test evidence.");
  const retry=region.getByRole("row").filter({hasText:"Retry.txt"});await expect(retry).toContainText("failed",{timeout:60000});
  await retry.getByRole("button",{name:"Retry",exact:true}).click();await expect(retry).toContainText("completed");
  row=region.getByRole("row").filter({hasText:"Architecture.md"});
  page.once("dialog",dialog=>dialog.accept());await row.getByRole("button",{name:"Revoke",exact:true}).click();await expect(row).toHaveCount(0);
  for (const title of ["Shared.txt","Retry.txt"]) {
    page.once("dialog",dialog=>dialog.accept());
    await region.getByRole("row").filter({hasText:title}).getByRole("button",{name:"Revoke",exact:true}).click();
    await expect(region.getByRole("row").filter({hasText:title})).toHaveCount(0);
  }
  await page.getByRole("button",{name:"Graph Explorer",exact:true}).click();await expect(page.getByRole("button",{name:"Refresh memory",exact:true})).toBeVisible();
  expect(errors).toEqual([]);
});
