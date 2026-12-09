import {afterEach,expect,test,vi} from "vitest";
import {cachedCredential,invalidateCredential,managedCredentials,type CredentialStore} from "../server/llm/credentials";
const secret="projects/test/secrets/cache-test";
afterEach(()=>{invalidateCredential(secret);vi.restoreAllMocks();});
test("fixed TTL, concurrent misses, fresh bypass and no expired fallback",async()=>{
  let now=0;vi.spyOn(performance,"now").mockImplementation(()=>now);
  let value={key:"synthetic-1",version:"v1"};
  const store:CredentialStore={read:vi.fn(async()=>value),write:async()=>{}};
  expect(await Promise.all([cachedCredential(secret,store),cachedCredential(secret,store)])).toEqual([value,value]);
  expect(store.read).toHaveBeenCalledTimes(1);
  now=59_000;await cachedCredential(secret,store);expect(store.read).toHaveBeenCalledTimes(1);
  value={key:"synthetic-2",version:"v2"};
  const provider={id:"openrouter",driver:"openai-compatible" as const,baseUrl:"https://openrouter.ai/api/v1",keyEnv:"UNUSED",capabilities:["chat" as const]};
  expect(await managedCredentials(secret,store,true)(provider)).toBe(value.key);
  expect((await cachedCredential(secret,store)).version).toBe("v1");
  now=60_000;expect((await cachedCredential(secret,store)).version).toBe("v2");
  now=120_000;vi.mocked(store.read).mockRejectedValueOnce(new Error("unavailable"));
  await expect(cachedCredential(secret,store)).rejects.toThrow("unavailable");
  expect((await cachedCredential(secret,store)).version).toBe("v2");
});
test("rotation during refresh cannot repopulate the invalidated cache",async()=>{
  let finish!:(value:{key:string;version:string})=>void;
  const store:CredentialStore={read:vi.fn(()=>new Promise<{key:string;version:string}>(resolve=>{finish=resolve;})),write:async()=>{}};
  const pending=cachedCredential(secret,store);
  invalidateCredential(secret);
  finish({key:"old",version:"v1"});await pending;
  vi.mocked(store.read).mockResolvedValue({key:"new",version:"v2"});
  expect((await cachedCredential(secret,store)).version).toBe("v2");
  expect(store.read).toHaveBeenCalledTimes(2);
});
test("successful key writes invalidate the shared resource cache; failed writes and validation preserve it",async()=>{
  const {GoogleAuth}=await import("google-auth-library");
  const {secretCredentials,updateCredential}=await import("../server/llm/credentials");
  let value={key:"synthetic-1",version:"v1"},fail=false,reads=0;
  vi.spyOn(GoogleAuth.prototype,"getClient").mockResolvedValue({request:async({method}:any)=>{
    if(method==="GET"){reads++;return {data:{name:value.version,payload:{data:Buffer.from(value.key).toString("base64")}}};}
    if(fail)throw new Error("write failure");
    value={key:"synthetic-2",version:"v2"};return {data:{}};
  }} as any);
  const store=secretCredentials(secret);
  expect((await cachedCredential(secret,store)).version).toBe("v1");
  const valid=async()=>Response.json({data:{}});
  await expect(updateCredential("invalid key",store,valid)).rejects.toThrow();
  fail=true;await expect(updateCredential("synthetic-2",store,valid)).rejects.toThrow(/unavailable/);
  expect((await cachedCredential(secret,secretCredentials(secret))).version).toBe("v1");expect(reads).toBe(1);
  fail=false;await updateCredential("synthetic-2",store,valid);
  expect((await cachedCredential(secret,secretCredentials(secret))).version).toBe("v2");expect(reads).toBe(2);
});
