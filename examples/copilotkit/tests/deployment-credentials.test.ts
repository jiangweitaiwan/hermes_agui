import {beforeEach,expect,test,vi} from "vitest";
const state=vi.hoisted(()=>({objects:new Map<string,{body:string;generation:number}>(),secrets:new Map<string,{name:string;payload:{data:string}}>(),events:[] as string[],failWrite:false,dbError:null as unknown,googleError:null as unknown}));
vi.mock("google-auth-library",()=>({GoogleAuth:class {async getClient(){return {request:async (r:{url:string;method?:string;params?:Record<string,unknown>;data?:unknown})=>{
  if(state.googleError)throw state.googleError;
  if(r.url.includes("storage.googleapis.com")) {
    const name=String(r.params?.name??decodeURIComponent(r.url.split("/o/")[1]??"")),prior=state.objects.get(name);
    if(r.method==="POST") {
      if(Number(r.params?.ifGenerationMatch)!==(prior?.generation??0))throw new Error("CAS collision");
      state.objects.set(name,{body:String(r.data),generation:(prior?.generation??0)+1});state.events.push("receipt");
      return {data:{generation:String((prior?.generation??0)+1)}};
    }
    if(!prior)throw {response:{status:404}};
    return {data:JSON.parse(prior.body),headers:new Headers({"x-goog-generation":String(prior.generation)})};
  }
  const base=r.url.split("/versions/")[0].replace(/:addVersion$/,"");
  if(r.method==="POST") {
    state.events.push("secret-write");if(state.failWrite){state.failWrite=false;throw new Error("injected version write failure");}
    const value={name:base.replace("https://secretmanager.googleapis.com/v1/","")+"/versions/1",...(r.data as {payload:{data:string}})};
    state.secrets.set(base,value);return {data:{name:value.name}};
  }
  const value=state.secrets.get(base);if(!value)throw {response:{status:404}};return {data:value};
}};}}}));
vi.mock("pg",()=>({Pool:class {
  async connect(){return {query:async (sql:string,args?:string[])=>{
    if(sql.includes("pg_try_advisory_lock"))return {rows:[{locked:true}]};
    if(sql.includes("isolate_generation")){state.events.push("isolate");return {rows:[]};}
    if(sql.includes("prepare_login")){if(state.dbError)throw state.dbError;state.events.push("rotate");return {rows:[{login:`hg_${args![0].slice(7)}_${args![1]}`} ]};}
    throw new Error("Unexpected SQL");
  },release:()=>{}};}
  async query(){state.events.push("new-login-verified");return {rows:[]};}
  async end(){}
}}));
import {prepareCredentials} from "../server/storage/deployment-credentials";
import {LEGACY_ROLES} from "../server/storage/provision-clean";
function request(){return {operation:"123",project:"copilotkit-agui",instance:"copilotkit-agui:asia-east1:fixture",bucket:"fixture-bucket",object:"deployment-journal/credentials/123.json",configHash:"a".repeat(64),secrets:Object.fromEntries(LEGACY_ROLES.map(r=>[r,`${r}-g123`])),old:[{env:"AGUI_OLD_A_URL",role:"hermes_host",name:"old",version:"1"}]};}
beforeEach(()=>{
  state.objects.clear();state.secrets.clear();state.events.length=0;state.failWrite=false;state.dbError=null;state.googleError=null;
  process.env.AGUI_HOST_DATABASE_URL="postgresql://owner:owner-password@localhost/hermes?host=/cloudsql/copilotkit-agui:asia-east1:fixture";
  process.env.AGUI_OLD_A_URL="postgresql://hermes_host:old-password@localhost/hermes?host=/cloudsql/copilotkit-agui:asia-east1:fixture";
});
test("isolation and durable intent precede credential rotation; recovery reuses receipts",async()=>{
  expect(await prepareCredentials(request())).toEqual({status:"CREDENTIALS_PREPARED",operation:"123"});
  expect(state.events.indexOf("isolate")).toBeLessThan(state.events.indexOf("rotate"));expect(state.events[0]).toBe("receipt");
  const first=state.events.filter(e=>e==="rotate").length;await prepareCredentials(request());
  expect(state.events.filter(e=>e==="rotate")).toHaveLength(first);
  for(const {body} of state.objects.values()){expect(body).not.toContain("password");expect(body).not.toContain("postgresql:");expect(Object.keys(JSON.parse(body).versions)).toHaveLength(6);}
});
test("DB success followed by Secret failure retains intent and safely resumes",async()=>{
  state.failWrite=true;await expect(prepareCredentials(request())).rejects.toThrow("injected");
  const interrupted=JSON.parse(state.objects.get(request().object)!.body);
  expect(interrupted.intents).toEqual(["hermes_host"]);expect(interrupted.versions).toEqual({});
  await expect(prepareCredentials(request())).resolves.toEqual({status:"CREDENTIALS_PREPARED",operation:"123"});
});
test("owner alias cannot rotate any login",async()=>{
  process.env.AGUI_OLD_A_URL=process.env.AGUI_HOST_DATABASE_URL;
  await expect(prepareCredentials(request())).rejects.toThrow("inventory mismatch");expect(state.events).not.toContain("rotate");
});

test("invalid JSON and schema validation reach sanitized failure diagnostics",async()=>{
  const log=vi.spyOn(console,"error").mockImplementation(()=>{});
  try {
    await expect(prepareCredentials('{"password":"private-password"')).rejects.toThrow();
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({stage:"validate_request",reason:"Invalid JSON"});
    await expect(prepareCredentials({secret:"private-password"})).rejects.toThrow();
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({stage:"validate_request",reason:"Request schema validation failed"});
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-password");
  } finally {log.mockRestore();}
});


test.each(["postgres","google"])("%s error keeps the actual failing stage without payload",async(kind)=>{
  const log=vi.spyOn(console,"error").mockImplementation(()=>{});
  try {
    if(kind==="postgres")state.dbError=Object.assign(new Error("postgresql://owner:private-password@db/hermes"),{name:"DatabaseError",code:"42501"});
    else state.googleError={name:"GaxiosError",response:{status:403,data:"private-password"}};
    await expect(prepareCredentials(request())).rejects.toBeDefined();
    const result=JSON.parse(log.mock.calls.at(-1)![0]);
    expect(result).toMatchObject(kind==="postgres"?{stage:"prepare_login",logicalRole:"hermes_host",errorCode:"42501"}:{stage:"receipt_read",httpStatus:403});
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-password");
  } finally {log.mockRestore();}
});


test.each([
  ["postgresql://wrong:private-password@localhost/hermes?host=/cloudsql/copilotkit-agui:asia-east1:fixture",false,true,true],
  ["postgresql://hermes_host:private-password@localhost/other?host=/cloudsql/copilotkit-agui:asia-east1:fixture",true,false,true],
  ["postgresql://hermes_host:private-password@localhost/hermes?host=/cloudsql/other",true,true,false],
  ["invalid-private-password",false,false,false],
])("old credential failure reports safe match diagnostics",async(value,usernameMatch,databaseMatch,socketMatch)=>{
  const log=vi.spyOn(console,"error").mockImplementation(()=>{});
  try {
    process.env.AGUI_OLD_A_URL=String(value);
    await expect(prepareCredentials(request())).rejects.toThrow("Old credential inventory mismatch");
    const entries=log.mock.calls.map(c=>JSON.parse(c[0]));
    expect(entries).toContainEqual({event:"old_credential_inventory_failed",credentialEnv:"AGUI_OLD_A_URL",usernameMatch,databaseMatch,socketMatch});
    expect(JSON.stringify(entries)).not.toContain("private-password");
    expect(JSON.stringify(entries)).not.toContain("postgresql:");
    expect(state.events).not.toContain("isolate");
    expect(state.events).not.toContain("rotate");
    expect(state.objects.size).toBe(0);
  } finally {log.mockRestore();}
});
