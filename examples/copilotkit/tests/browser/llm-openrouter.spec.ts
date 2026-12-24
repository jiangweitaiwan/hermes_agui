import { test,expect } from "@playwright/test";
test("provider key form, manual model and existing Vertex selectors",async({page})=>{
  const llm={version:1,providers:[{id:"vertex",driver:"vertex",capabilities:["chat","structured_output","embedding"]}],models:
    ["agent_primary","graph_parser","graph_matcher","graph_query","graph_story","graph_embedding"].map(alias=>({alias,provider:"vertex",model:alias==="graph_embedding"?"gemini-embedding-001":"gemini-2.5-flash",timeoutMs:2000,retries:0,maxTokens:1024,fallback:[]}))};
  const openrouter={id:"openrouter",driver:"openai-compatible",baseUrl:"https://openrouter.ai/api/v1",keyEnv:"OPENROUTER_API_KEY",capabilities:["chat","structured_output"]};
  let configured=false,saved:any;
  await page.route("**/api/**",async route=>{
    const path=new URL(route.request().url()).pathname.split("/api/admin/llm/")[1];
    let body:any={};
    if(path==="draft"){
      if(route.request().method()==="PATCH"){saved=route.request().postDataJSON().config;body={revision:2};}
      else body={config:{...llm,providers:[...llm.providers,openrouter]},revision:1,generation:1,release_id:"old"};
    }else if(path==="providers")body=[{...llm.providers[0],models:["gemini-2.5-flash"],modelsByRole:Object.fromEntries(llm.models.map(m=>[m.alias,[m.model]])),modelInputMode:"select",credentialAvailable:null},
      {...openrouter,models:[],modelsByRole:{},modelInputMode:"manual",supportedRoles:llm.models.filter(m=>m.alias!=="graph_embedding").map(m=>m.alias),credentialAvailable:configured}];
    else if(path==="tasks")body={mode:"managed",roles:llm.models.map(m=>m.alias),active:{release_id:"old",release_fingerprint:"fixture",snapshot:{tasks:{}}}};
    else if(path==="releases")body={releases:[],events:[],next:null};
    else if(path==="providers/openrouter/credential"){expect(route.request().postDataJSON()).toEqual({apiKey:"synthetic-only"});configured=true;body={providerId:"openrouter",configured:true};}
    else if(path==="validate")body={candidateHash:"f".repeat(64),revision:2,generation:1,diff:[],issues:[]};
    await route.fulfill({json:body});
  });
  await page.goto("/tests/fixtures/llm-control-browser.html");
  const parser=page.getByRole("group",{name:"graph_parser",exact:true});
  await expect(parser.getByRole("combobox",{name:"Model",exact:true})).toHaveJSProperty("tagName","SELECT");
  await page.getByRole("button",{name:"Providers",exact:true}).click();
  const key=page.getByLabel("OpenRouter API Key");await expect(key).toHaveAttribute("type","password");
  await key.fill("synthetic-only");await page.getByRole("button",{name:"Save API Key",exact:true}).click();await expect(key).toHaveValue("");
  await page.getByRole("button",{name:"Tasks",exact:true}).click();
  await parser.getByRole("combobox",{name:"Provider",exact:true}).selectOption("openrouter");
  await parser.getByLabel("Model Name",{exact:true}).fill("vendor/new-model");
  await parser.getByLabel("timeoutMs",{exact:true}).fill("600000");
  await parser.getByRole("combobox",{name:"Reasoning Effort",exact:true}).selectOption("low");
  const embedding=page.getByRole("group",{name:"graph_embedding",exact:true});await expect(embedding.getByRole("combobox",{name:"Provider",exact:true})).toBeDisabled();
  await page.getByRole("button",{name:"儲存草稿",exact:true}).click();
  await expect(page.getByText("草稿已儲存，尚未發布。",{exact:true})).toBeVisible();expect(saved.models.find((m:any)=>m.alias==="graph_parser")).toMatchObject({provider:"openrouter",model:"vendor/new-model",timeoutMs:600000,reasoning:{effort:"low"}});
  await page.getByRole("button",{name:"驗證已儲存草稿",exact:true}).click();await expect(page.getByRole("button",{name:"發布",exact:true})).toBeVisible();
  await parser.getByLabel("Model Name",{exact:true}).fill("vendor/changed-model");await expect(page.getByRole("button",{name:"發布",exact:true})).toHaveCount(0);
});

for(const editable of [true,false])test(`Graph Embedding ${editable?"editable with manual model":"locked for nonempty graph"}`,async({page})=>{
 const model={alias:"graph_embedding",provider:"vertex",model:"gemini-embedding-001",dimension:768,version:"v1",timeoutMs:2000,retries:0,maxTokens:1024,fallback:[]};
 let saved:any;
 await page.route("**/api/**",async route=>{
  const path=new URL(route.request().url()).pathname.split("/api/admin/llm/")[1];let body:any={};
  if(path==="draft"){
   if(route.request().method()==="PATCH"){saved=route.request().postDataJSON().config;body={revision:2};}
   else body={config:{version:1,providers:[],models:[model]},revision:1,generation:1,release_id:"old"};
  }else if(path==="providers")body=[{id:"vertex",models:[model.model],modelsByRole:{graph_embedding:[model.model]},modelInputMode:"select",credentialAvailable:null},
   {id:"openrouter",models:[],modelsByRole:{},modelInputMode:"manual",supportedRoles:["graph_embedding"],credentialAvailable:true}];
  else if(path==="tasks")body={mode:"managed",roles:["graph_embedding"],embedding:{editable,reason:editable?null:"Graph vectors already exist"},active:{release_id:"old",snapshot:{tasks:{}}}};
  else if(path==="releases")body={releases:[],events:[],next:null};
  else if(path==="validate")body={candidateHash:"f".repeat(64),revision:2,generation:1,diff:[],issues:[]};
  await route.fulfill({json:body});
 });
 await page.goto("/tests/fixtures/llm-control-browser.html");
 const embedding=page.getByRole("group",{name:"graph_embedding",exact:true}),select=embedding.getByRole("combobox",{name:"Provider",exact:true});
 await expect(embedding.getByText(/Dimensions（唯讀） 768/)).toBeVisible();
 await expect(embedding.locator('input[type="number"]')).toHaveCount(3);
 if(!editable){await expect(select).toBeDisabled();await expect(embedding.getByText(/Locked — Graph vectors already exist/)).toBeVisible();return;}
 await expect(select).toBeEnabled();await select.selectOption("openrouter");
 await embedding.getByLabel("Model Name",{exact:true}).fill("openai/text-embedding-3-small");
 await page.getByRole("button",{name:"儲存草稿",exact:true}).click();await expect(page.getByText("草稿已儲存，尚未發布。",{exact:true})).toBeVisible();
 expect(saved.models[0]).toMatchObject({provider:"openrouter",model:"openai/text-embedding-3-small",dimension:768});
 await page.getByRole("button",{name:"驗證已儲存草稿",exact:true}).click();await expect(page.getByRole("button",{name:"發布",exact:true})).toBeVisible();
 await embedding.getByLabel("Model Name",{exact:true}).fill("vendor/new");await expect(page.getByRole("button",{name:"發布",exact:true})).toHaveCount(0);
});
