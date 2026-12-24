import type { Namespace } from "./types";
import type { BrowserQuery } from "./browser-query";
import { pagination } from "./browser-query";
import type { V2RetrievalStore } from "./graph-retrieval-store";
import { decode } from "./graph-retrieval-store";
import { namespaceKey } from "./wiki-store";
import { EventSchema } from "./graph-types";
import { ProvenanceSchema, type Provenance } from "./provenance";
import type { EventsResult, SourcesResult, SourceReference } from "./browser-types";
import { BotError } from "../bots/types";

export type SessionAccess = (ns:Namespace,sources:Provenance[])=>Promise<(string|undefined)[]>;
/** Metadata only. Event membership binds the exact evidence key, never every source of a shared edge. */
export class ProvenanceBrowser {
  private snapshots: {read:()=>Promise<unknown>;value:string}[]=[];
  constructor(readonly store:V2RetrievalStore,readonly namespaces:Namespace[],readonly query:BrowserQuery,
    readonly owner:(ns:Namespace,bot:string)=>boolean,readonly session:SessionAccess) {}
  async revalidate() {
    for(const snapshot of this.snapshots) if(JSON.stringify(await snapshot.read())!==snapshot.value)
      throw new BotError(503,"Source evidence or access changed");
  }
  private async remember<T>(read:()=>Promise<T>):Promise<T> {
    const value=await read();this.snapshots.push({read,value:JSON.stringify(value)});return value;
  }
  private target(ns:Namespace) {
    const q=this.query,args:unknown[]=[namespaceKey(ns)];
    const bind=(v:unknown)=>{args.push(v);return `$${args.length}`;};
    let sql:string;
    if(q.edgeId)sql=`SELECT source_id,source_version FROM graph_fact_evidence WHERE ns=$1 AND edge_id=${bind(q.edgeId)}`;
    else if(q.eventId)sql=`SELECT e.source_id,e.source_version FROM graph_event_evidence r JOIN graph_evidence e ON e.ns=r.ns AND e.evidence_id=r.evidence_id WHERE r.ns=$1 AND r.event_id=${bind(q.eventId)}`;
    else if(q.subjectId){
      const sid=bind(q.subjectId),sid2=bind(q.subjectId),sid3=bind(q.subjectId);
      sql=`SELECT e.source_id,e.source_version FROM graph_event_subjects m JOIN graph_event_evidence r ON r.ns=m.ns AND r.event_id=m.event_id JOIN graph_evidence e ON e.ns=r.ns AND e.evidence_id=r.evidence_id WHERE m.ns=$1 AND m.subject_id=${sid} UNION SELECT source_id,source_version FROM graph_subject_attribute_evidence WHERE ns=$1 AND subject_id=${sid2} UNION SELECT source_id,source_version FROM graph_subject_state_evidence WHERE ns=$1 AND subject_id=${sid3}`;
    }else sql="SELECT source_id,source_version FROM graph_evidence WHERE ns=$1 AND 0=1";
    return {args,sql:`SELECT DISTINCT source_id,source_version FROM (${sql}) source_refs`};
  }

  async sources(binding:string):Promise<SourcesResult> {
    const cursor=pagination(this.query,binding),sources:SourceReference[]=[];
    let last=cursor.after,partial=false,scanned=0;
    for(const ns of this.namespaces) {
      if(!await this.store.enabled(ns))continue;
      if(this.query.eventId&&!await this.store.readEvent(ns,this.query.eventId))continue;
      if(this.query.edgeId&&!await this.store.read(ns,this.query.edgeId))continue;
      const target=this.target(ns),args=[...target.args];
      const bind=(v:unknown)=>{args.push(v);return `$${args.length}`;};
      const after=cursor.after.startsWith(ns.visibility+":")?cursor.after.slice(ns.visibility.length+1):"";
      if(cursor.after && ns.visibility<cursor.after.split(":")[0])continue;
      const parts=after ? after.split(":") : [];
      if(after && (parts.length!==2 || !/^[a-f0-9-]{36}$/.test(parts[0]) || !/^[1-9][0-9]*$/.test(parts[1])))throw new BotError(400,"Invalid cursor");
      const sourceAfter=after ? `AND (s.id>${bind(parts[0])} OR (s.id=${bind(parts[0])} AND s.version>${bind(Number(parts[1]))}))`:"";
      const sql=`SELECT s.id,s.version,s.hash,s.title,${this.store.local ? "v.bot":"s.bot"} AS bot,o.provenance
        FROM document_sources s JOIN (${target.sql}) chosen ON chosen.source_id=s.id AND chosen.source_version=s.version
        ${this.store.local ? "JOIN source_versions v ON v.ns=s.ns AND v.source=s.id AND v.version=s.version":""}
        LEFT JOIN ${this.store.local ? "session_origins":"graph_session_origins"} o ON o.ns=s.ns AND o.source=s.id
        WHERE s.ns=${bind(namespaceKey(ns))} AND NOT s.deleted AND NOT EXISTS(SELECT 1 FROM graph_session_snapshots snapshot WHERE snapshot.ns=s.ns AND snapshot.source=s.id AND snapshot.state<>'active') AND NOT EXISTS(SELECT 1 FROM document_sources newer WHERE newer.ns=s.ns AND newer.id=s.id AND newer.version>s.version) ${sourceAfter}
        ORDER BY s.id,s.version LIMIT 301`;
      const read=async()=>{
        const rows=await this.store.connection(db=>db.rows(sql,args));
        const result:(SourceReference|undefined)[]=[];
        for(const row of rows) {
          if(!this.owner(ns,row.bot)) {result.push(undefined);continue;}
          const provenance=ProvenanceSchema.parse(row.provenance ? decode(row.provenance):
            {kind:"document",botId:row.bot,sourceId:row.id,version:row.version,hash:row.hash,title:row.title});
          result.push({sourceId:row.id,sourceVersion:row.version,visibility:ns.visibility,provenance,
            availability:"unavailable"});
        }
        const allowed=result.filter((item):item is SourceReference=>!!item);
        const threads=await this.session(ns,allowed.map(item=>item.provenance));
        allowed.forEach((item,i)=>{if(threads[i]){item.openThreadId=threads[i];item.availability="available";}});
        return {rows,result};
      };
      const {rows,result}=await this.remember(read);
      for(let i=0;i<rows.length;i++) {
        if(scanned>=300 || sources.length>=this.query.limit){partial=true;break;}
        scanned++;last=`${ns.visibility}:${rows[i].id}:${rows[i].version}`;
        const item=result[i];if(item)sources.push(item);
      }
      if(partial)break;
    }
    return {sources,nextCursor:partial && last!==cursor.after?cursor.encode(last):null,partial};
  }
  async events(binding:string):Promise<EventsResult> {
    const cursor=pagination(this.query,binding),events:EventsResult["events"]=[];
    let last=cursor.after,partial=false,scanned=0;
    for(const ns of this.namespaces) {
      if(!await this.store.enabled(ns))continue;
      if(cursor.after && ns.visibility<cursor.after.split(":")[0])continue;
      const args:unknown[]=[namespaceKey(ns)],bind=(v:unknown)=>{args.push(v);return `$${args.length}`;};
      const filter=this.query.subjectId ? `EXISTS(SELECT 1 FROM graph_event_subjects m WHERE m.ns=ev.ns AND m.event_id=ev.event_id AND m.subject_id=${bind(this.query.subjectId)})`:
        this.query.edgeId ? `EXISTS(SELECT 1 FROM graph_fact_edges f WHERE f.ns=ev.ns AND f.event_id=ev.event_id AND f.edge_id=${bind(this.query.edgeId)})`:
        this.query.eventId ? `ev.event_id=${bind(this.query.eventId)}`:"1=1";
      const after=cursor.after.startsWith(ns.visibility+":")?cursor.after.slice(ns.visibility.length+1):"";
      const sql=`SELECT ev.event_id FROM graph_events ev WHERE ev.ns=$1 AND ${filter} AND ev.event_id>${bind(after)} ORDER BY ev.event_id LIMIT 301`;
      const read=async()=>{
        const candidates=await this.store.connection(db=>db.rows(sql,args));
        const rows=[];
        for(const candidate of candidates){
          const live=await this.store.readEvent(ns,String(candidate.event_id));if(!live)continue;
          if(!live.membershipEvidence?.every(e=>this.owner(ns,e.source.botId)))continue;
          rows.push({event_id:live.event.eventId,event:live.event,evidence:live.membershipEvidence.map(e=>e.evidence)});
        }
        return rows;
      };
      const rows=await this.remember(read);
      for(const row of rows) {
        if(scanned>=300 || events.length>=this.query.limit){partial=true;break;}
        scanned++;
        last=`${ns.visibility}:${row.event_id}`;
        events.push({...row.event,evidence:row.evidence,visibility:ns.visibility});
      }
      if(partial)break;
    }
    return {events,nextCursor:partial && last!==cursor.after?cursor.encode(last):null,partial};
  }
}
