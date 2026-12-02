/** Only reviewed constants enter logs; third-party messages and payloads never do. */
const reasons:Record<string,string>={
  "42501":"Insufficient PostgreSQL privilege", "28P01":"PostgreSQL authentication failed",
  "3D000":"PostgreSQL database missing", "23505":"PostgreSQL uniqueness conflict",
  "P0001":"PostgreSQL deployment safety check rejected the operation",
  "ECONNREFUSED":"Connection refused", "ETIMEDOUT":"Connection timed out", "ENOTFOUND":"Host lookup failed",
};
const safeReasons=new Set([
  "Application login can assume schema owner",
  "Cannot resume before migrations complete",
  "Concurrent schema migration",
  "Database OID mismatch",
  "Deployment fence state missing",
  "Existing clean generation requires new reviewed identity-isolation provisioning; legacy provisioning cannot reset it again",
  "Generation login has active sessions",
  "Generation role authority drift",
  "Host/Runtime epoch mismatch",
  "Invalid credential generation",
  "Invalid new application logins",
  "Invalid reset owner",
  "Old DB logins are not isolated",
  "Old DB sessions still exist",
  "Old and new logins overlap",
  "Old login inventory required",
  "Release activation requires closed admission fences",
  "Release preparation requires latest schemas",
  "Reset DSN does not match trusted Cloud SQL binding",
  "Reset DSNs must target the same database",
  "Reset cannot own extension schemas",
  "Reset commit marker incomplete",
  "Reset database mismatch",
  "Reset has dependent objects outside fixed schema allowlist",
  "Reset operation epoch mismatch",
  "Runtime grants contract missing",
  "Runtime migration incomplete",
  "Schema owner mismatch",
  "Schema recreation privilege missing",
  "Unknown application alias",
  "Unknown application login can inherit Hermes privileges",
  "Unregistered generation login",
  "Untrusted application capability",
  "Untrusted old login",

  "Ambiguous PostgreSQL credential URI overrides are forbidden",
  "Missing generation Secret","Generation credential target mismatch","Committed credential is missing",
  "Generation login mismatch","Credential inventory mismatch","Preparation owner required","Owner target mismatch",
  "Concurrent credential preparation","Credential receipt mismatch","Old credential inventory mismatch",
  "Unknown schema contract format","Database-aware deployment requires managed control","Migration owner bindings required",
  "Control admin and Runtime destinations must match","Concurrent database preparation",
  "PostgreSQL 17 schema contract required","Invalid schema contract targets","Unknown database preparation command",
]);
export function diagnostic(error:unknown,event:string,stage:string,logicalRole?:string) {
  const e=error as {name?:unknown;code?:unknown;message?:unknown;response?:{status?:unknown}}|null;
  const code=typeof e?.code==="string" && /^(?:[0-9A-Z]{5}|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET)$/.test(e.code)?e.code:null;
  const status=typeof e?.response?.status==="number" && Number.isInteger(e.response.status) && e.response.status>=400 && e.response.status<=599?e.response.status:null;
  const errorType=["Error","DatabaseError","SyntaxError","ZodError","GaxiosError","TypeError"].includes(String(e?.name))?String(e?.name):"UnknownError";
  const reason=typeof e?.message==="string" && safeReasons.has(e.message)?e.message:
    errorType==="ZodError"?"Request schema validation failed":errorType==="SyntaxError"?"Invalid JSON":
    (stage==="validate_database_url" || stage==="validate_old_credentials"?"Invalid PostgreSQL credential URL":null) ||
    (code && reasons[code]) || (status?`Google API request failed (HTTP ${status})`:"Operation failed; inspect stage and safe error code");
  return {event,stage,logicalRole:logicalRole??null,errorType,errorCode:code,httpStatus:status,reason,recoveryRequired:true};
}
