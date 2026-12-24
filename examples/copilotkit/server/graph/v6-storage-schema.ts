/** One normalized store; hydrated SQL views are read DTOs, never parallel authoritative records. */
export function v6StorageSchema(sqlite:boolean):string {
  const ns=sqlite?"namespaces":"graph_namespaces",source=sqlite?"document_sources":"graph_sources",uuid=sqlite?"text":"uuid",json=sqlite?"text":"jsonb";
  const merge=(base:string,fields:Record<string,string>)=>sqlite?`json_set(${base},${Object.entries(fields).flatMap(([k,v])=>[`'$.${k}'`,v]).join(",")})`:`(${base} || jsonb_build_object(${Object.entries(fields).flatMap(([k,v])=>[`'${k}'`,v]).join(",")}))`;
  const object=(fields:Record<string,string>)=>`${sqlite?"json_object":"jsonb_build_object"}(${Object.entries(fields).flatMap(([k,v])=>[`'${k}'`,v]).join(",")})`;
  const raw=(s:string)=>sqlite?`json(${s})`:s;
  const get=(s:string,k:string)=>sqlite?`json_extract(${s},'$.${k}')`:`(${s}->'${k}')`;
  const text=(s:string,k:string)=>sqlite?`json_extract(${s},'$.${k}')`:`(${s}->>'${k}')`;
  const each=(s:string,alias:string)=>sqlite?`json_each(${s}) ${alias}`:`jsonb_array_elements(${s}) ${alias}(value)`;
  const elementText=(alias:string)=>sqlite?`${alias}.value`:`(${alias}.value #>> '{}')`;
  const sql = `
CREATE TABLE IF NOT EXISTS graph_evidence (
 ns text NOT NULL REFERENCES ${ns}(id), evidence_id text NOT NULL,source_id ${uuid} NOT NULL,source_version integer NOT NULL,
 message_id text,position integer NOT NULL CHECK(position>=0),quote_hash text NOT NULL,data ${json} NOT NULL,
 PRIMARY KEY(ns,evidence_id),FOREIGN KEY(ns,source_id,source_version) REFERENCES ${source}(ns,id,version));
CREATE UNIQUE INDEX IF NOT EXISTS graph_evidence_span ON graph_evidence(ns,source_id,source_version,coalesce(message_id,''),position,quote_hash);
CREATE INDEX IF NOT EXISTS graph_evidence_source ON graph_evidence(ns,source_id,source_version);
CREATE TABLE IF NOT EXISTS graph_event_evidence (
 ns text NOT NULL,event_id text NOT NULL,evidence_id text NOT NULL,PRIMARY KEY(ns,event_id,evidence_id),
 FOREIGN KEY(ns,event_id) REFERENCES graph_events(ns,event_id),FOREIGN KEY(ns,evidence_id) REFERENCES graph_evidence(ns,evidence_id));
CREATE TABLE IF NOT EXISTS graph_event_subjects (
 ns text NOT NULL,event_id text NOT NULL,subject_id text NOT NULL,PRIMARY KEY(ns,event_id,subject_id),
 FOREIGN KEY(ns,event_id) REFERENCES graph_events(ns,event_id),FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE INDEX IF NOT EXISTS graph_event_subject_lookup ON graph_event_subjects(ns,subject_id,event_id);
CREATE TABLE IF NOT EXISTS graph_fact_edges (
 ns text NOT NULL,edge_id text NOT NULL,event_id text NOT NULL,fact_ref text NOT NULL,from_subject_id text NOT NULL,to_subject_id text NOT NULL,
 relation text NOT NULL,occurred_from text,semantic_hash text NOT NULL,data ${json} NOT NULL,
 PRIMARY KEY(ns,edge_id),UNIQUE(ns,event_id,fact_ref),CHECK(from_subject_id<>to_subject_id),
 FOREIGN KEY(ns,event_id) REFERENCES graph_events(ns,event_id),FOREIGN KEY(ns,from_subject_id) REFERENCES graph_subjects(ns,subject_id),FOREIGN KEY(ns,to_subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE INDEX IF NOT EXISTS graph_fact_from ON graph_fact_edges(ns,from_subject_id);
CREATE INDEX IF NOT EXISTS graph_fact_to ON graph_fact_edges(ns,to_subject_id);
CREATE INDEX IF NOT EXISTS graph_fact_event ON graph_fact_edges(ns,event_id);
CREATE TABLE IF NOT EXISTS graph_attribute_claims (
 ns text NOT NULL,attribute_id text NOT NULL,subject_id text NOT NULL,data ${json} NOT NULL,PRIMARY KEY(ns,attribute_id),FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE TABLE IF NOT EXISTS graph_state_claims (
 ns text NOT NULL,state_id text NOT NULL,subject_id text NOT NULL,event_id text NOT NULL,property text NOT NULL,scope text NOT NULL,occurred_from text,data ${json} NOT NULL,
 PRIMARY KEY(ns,state_id),FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id),FOREIGN KEY(ns,event_id) REFERENCES graph_events(ns,event_id));
CREATE TABLE IF NOT EXISTS graph_claim_evidence (
 ns text NOT NULL,claim_id text NOT NULL,evidence_id text NOT NULL,PRIMARY KEY(ns,claim_id,evidence_id),FOREIGN KEY(ns,evidence_id) REFERENCES graph_evidence(ns,evidence_id));
CREATE VIEW IF NOT EXISTS graph_fact_evidence AS
 SELECT f.ns,f.edge_id,e.source_id,e.source_version,e.quote_hash,e.evidence_id,e.data
 FROM graph_fact_edges f JOIN graph_events v ON v.ns=f.ns AND v.event_id=f.event_id
 CROSS JOIN ${each(get("v.data","facts"),"fact")} CROSS JOIN ${each(get("fact.value","evidenceRefs"),"ref")}
 JOIN graph_evidence e ON e.ns=f.ns AND e.evidence_id=${elementText("ref")}
 JOIN graph_event_evidence ee ON ee.ns=e.ns AND ee.evidence_id=e.evidence_id AND ee.event_id=f.event_id
 WHERE ${text("fact.value","factRef")}=f.fact_ref;
CREATE VIEW IF NOT EXISTS graph_event_fact_evidence AS
 SELECT f.ns,f.event_id,f.edge_id,e.source_id,e.source_version,e.quote_hash,e.evidence_id
 FROM graph_fact_edges f JOIN graph_fact_evidence e ON e.ns=f.ns AND e.edge_id=f.edge_id;
CREATE VIEW IF NOT EXISTS graph_subject_attribute_evidence AS
 SELECT a.ns,a.attribute_id,a.subject_id,e.source_id,e.source_version,e.evidence_id,
 ${merge("a.data",{evidence:raw("e.data")})} AS data
 FROM graph_attribute_claims a JOIN graph_claim_evidence r ON r.ns=a.ns AND r.claim_id=a.attribute_id JOIN graph_evidence e ON e.ns=r.ns AND e.evidence_id=r.evidence_id;
CREATE VIEW IF NOT EXISTS graph_subject_state_evidence AS
 SELECT a.ns,a.state_id,a.subject_id,a.property,a.scope,a.occurred_from,e.source_id,e.source_version,e.quote_hash,e.evidence_id,
 ${merge("a.data",{evidence:raw("e.data")})} AS data
 FROM graph_state_claims a JOIN graph_claim_evidence r ON r.ns=a.ns AND r.claim_id=a.state_id JOIN graph_evidence e ON e.ns=r.ns AND e.evidence_id=r.evidence_id;
CREATE VIEW IF NOT EXISTS graph_event_memberships AS
 SELECT m.ns,m.event_id,m.subject_id,e.source_id,e.source_version,e.quote_hash,
 ${object({eventId:"m.event_id",subjectId:"m.subject_id",narrativeText:text("v.data","summary"),time:raw(get("v.data","time")),evidence:raw("e.data")})} AS data
 FROM graph_event_subjects m JOIN graph_events v ON v.ns=m.ns AND v.event_id=m.event_id
 JOIN graph_event_evidence r ON r.ns=m.ns AND r.event_id=m.event_id JOIN graph_evidence e ON e.ns=r.ns AND e.evidence_id=r.evidence_id;
`;
  return sqlite?sql:sql.replaceAll("CREATE VIEW IF NOT EXISTS","CREATE OR REPLACE VIEW");
}
