import { GoogleAuth } from "google-auth-library";
import type { ProviderConfig } from "./config";
import { isOpenRouter } from "./config";
import { executionRelease } from "./execution-release";
import { ControlError } from "./control-contract";
import { managedTransport } from "./managed-transport";
import { responseJSON } from "./providers/http";

export interface SecretValue { key:string; version:string }
export interface CredentialStore {
  read():Promise<SecretValue>;
  write(key:string):Promise<void>;
}
const TTL_MS=60_000;
interface Entry { value?:SecretValue; expiresAt:number; pending?:Promise<SecretValue> }
const cache=new Map<string,Entry>();
export function invalidateCredential(secret:string){cache.delete(secret);}
/** Fresh management reads deliberately bypass both the cache and pending refresh. */
export async function cachedCredential(secret:string,store:CredentialStore):Promise<SecretValue>{
  let entry=cache.get(secret);
  if(entry?.value && performance.now()<entry.expiresAt)return entry.value;
  if(entry?.pending)return entry.pending;
  entry={expiresAt:0};cache.set(secret,entry);
  const current=entry;
  const pending=store.read().then(value=>{
    if(cache.get(secret)===current){current.value=value;current.expiresAt=performance.now()+TTL_MS;}
    return value;
  }).finally(()=>{if(cache.get(secret)===current){current.pending=undefined;if(!current.value)cache.delete(secret);}});
  entry.pending=pending;
  return pending;
}
/** Raw Secret Manager access, used by management operations. */
export function secretCredentials(secret?:string):CredentialStore {
  const auth=new GoogleAuth({scopes:["https://www.googleapis.com/auth/cloud-platform"]});
  async function request(method:"GET"|"POST",suffix:string,data?:unknown):Promise<any>{
    if(!secret || !/^projects\/[a-zA-Z0-9-]+\/secrets\/[a-zA-Z0-9_-]+$/.test(secret))throw new ControlError(503,"OpenRouter credential storage is not configured");
    try {
      const client=await auth.getClient();
      return (await client.request({url:`https://secretmanager.googleapis.com/v1/${secret}${suffix}`,method,data,timeout:5000,retry:false})).data;
    }catch{throw new ControlError(503,"OpenRouter credential storage unavailable");}
  }
  return {
    async read(){
      const value=await request("GET","/versions/latest:access");
      const key=Buffer.from(value?.payload?.data??"","base64").toString("utf8");
      if(!validKey(key) || typeof value?.name!=="string")throw new ControlError(503,"OpenRouter credential unavailable");
      return {key,version:value.name};
    },
    async write(key){await request("POST",":addVersion",{payload:{data:Buffer.from(key).toString("base64")}});if(secret)invalidateCredential(secret);},
  };
}
export const validKey=(key:string)=>key.length>0 && key.length<=4096 && /^[\x21-\x7e]+$/.test(key);
export type CredentialResolver=(provider:ProviderConfig)=>Promise<string>;
export function managedCredentials(secret?:string,store=secretCredentials(secret),fresh=false):CredentialResolver {
  return async provider=>{
    if(isOpenRouter(provider))return (await (fresh || !secret?store.read():cachedCredential(secret,store))).key;
    return environmentCredentials(provider);
  };
}
export async function resolveCredential(provider:ProviderConfig){
  const release=executionRelease();
  if(release)return managedCredentials(release.credentialSecret)(provider);
  return environmentCredentials(provider);
}
export async function environmentCredentials(provider:ProviderConfig){
  if(provider.driver!=="openai-compatible" || !process.env[provider.keyEnv])throw new ControlError(503,"Provider credential unavailable");
  return process.env[provider.keyEnv]!;
}
export async function verifyCredential(key:string,transport:typeof fetch=managedTransport){
  if(!validKey(key))throw new ControlError(422,"Invalid OpenRouter API key");
  try {
    const body=await responseJSON(await transport("https://openrouter.ai/api/v1/key",{headers:{Authorization:`Bearer ${key}`},redirect:"error",signal:AbortSignal.timeout(5000)}));
    if(!body?.data || typeof body.data!=="object")throw new Error("Invalid response");
  }catch{throw new ControlError(422,"OpenRouter API key validation failed");}
}
export async function updateCredential(key:string,store:CredentialStore,transport:typeof fetch=managedTransport){
  await verifyCredential(key,transport);
  await store.write(key);
  return {providerId:"openrouter",configured:true};
}
