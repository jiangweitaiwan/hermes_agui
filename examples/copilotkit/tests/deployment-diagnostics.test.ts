import {expect,test} from "vitest";
import {diagnostic} from "../server/storage/deployment-diagnostics";

test.each([
  [{name:"DatabaseError",code:"42501"},"42501",null,"Insufficient PostgreSQL privilege"],
  [{name:"GaxiosError",response:{status:403}},null,403,"Google API request failed (HTTP 403)"],
  [{name:"token-private",code:"private-token"},null,null,"Operation failed; inspect stage and safe error code"],
])("only reviewed error fields reach diagnostics",(fields,code,status,reason)=>{
  const value=diagnostic({...fields,message:"postgresql://owner:private-password@db/hermes",payload:"private-secret",headers:{Authorization:"Bearer private-token"}},"credential_preparation_failed","prepare_login","hermes_host");
  expect(value).toMatchObject({stage:"prepare_login",logicalRole:"hermes_host",errorCode:code,httpStatus:status,reason});
  expect(JSON.stringify(value)).not.toMatch(/private|postgresql|Authorization/);
});
