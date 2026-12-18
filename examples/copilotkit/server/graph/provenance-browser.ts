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
    let member="",attribute="0=1",edge="0=1";
    if(q.eventId) member=`m.event_id=${bind(q.eventId)}`;
    if(q.subjectId) {
      member=`EXISTS (SELECT 1 FROM graph_event_edge_evidence x JOIN graph_fact_edges xf ON xf.ns=x.ns AND xf.edge_id=x.edge_id
        JOIN document_sources xd ON xd.ns=x.ns AND xd.id=x.source_id AND xd.version=x.source_version
        WHERE x.ns=m.ns AND x.event_id=m.event_id AND NOT xd.deleted
        AND xf.data${this.store.local ? " ->> '$.status'":"->>'status'"}<>'retracted'
        AND (xf.from_subject_id=${bind(q.subjectId)} OR xf.to_subject_id=${bind(q.subjectId)}))`;
      attribute=`a.subject_id=${bind(q.subjectId)}`;
    }
    if(q.edgeId) edge=`e.edge_id=${bind(q.edgeId)}`;
    const select=member ? `SELECT m.source_id,m.source_version FROM graph_event_edge_evidence m
      JOIN graph_fact_edges f ON f.ns=m.ns AND f.edge_id=m.edge_id
      WHERE m.ns=$1 AND ${member} AND f.data${this.store.local ? " ->> '$.status'":"->>'status'"}<>'retracted'` :
      `SELECT e.source_id,e.source_version FROM graph_edge_evidence e JOIN graph_fact_edges f ON f.ns=e.ns AND f.edge_id=e.edge_id
       WHERE e.ns=$1 AND ${edge} AND f.data${this.store.local ? " ->> '$.status'":"->>'status'"}<>'retracted'`;
    const attrNs=bind(namespaceKey(ns));
    return {args,sql:`${select} UNION SELECT a.source_id,a.source_version FROM graph_subject_attribute_evidence a WHERE a.ns=${attrNs} AND ${attribute}`};
  }
  async sources(binding:string):Promise<SourcesResult> {
    const cursor=pagination(this.query,binding),sources:SourceReference[]=[];
    let last=cursor.after,partial=false,scanned=0;
    for(const ns of this.namespaces) {
      if(!await this.store.enabled(ns))continue;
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
        WHERE s.ns=${bind(namespaceKey(ns))} AND NOT s.deleted ${sourceAfter}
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
      const filter=this.query.subjectId ? `(f.from_subject_id=${bind(this.query.subjectId)} OR f.to_subject_id=${bind(this.query.subjectId)})`:
        this.query.edgeId ? `f.edge_id=${bind(this.query.edgeId)}`:"1=1";
      const after=cursor.after.startsWith(ns.visibility+":")?cursor.after.slice(ns.visibility.length+1):"";
      const sql=`SELECT DISTINCT ev.event_id,ev.data FROM graph_events ev JOIN graph_event_edge_evidence m ON m.ns=ev.ns AND m.event_id=ev.event_id
        JOIN graph_fact_edges f ON f.ns=m.ns AND f.edge_id=m.edge_id
        JOIN document_sources s ON s.ns=m.ns AND s.id=m.source_id AND s.version=m.source_version
        WHERE ev.ns=$1 AND ${filter} AND f.data${this.store.local ? " ->> '$.status'":"->>'status'"}<>'retracted' AND NOT s.deleted AND ev.event_id>${bind(after)} ORDER BY ev.event_id LIMIT 301`;
      const read=async()=>{
        const candidates=await this.store.connection(db=>db.rows(sql,args));
        if(!candidates.length)return [];
        const owners=await this.store.connection(db=>db.rows(`SELECT DISTINCT m.event_id,${this.store.local ? "v.bot":"s.bot"} AS bot
          FROM graph_event_edge_evidence m JOIN document_sources s ON s.ns=m.ns AND s.id=m.source_id AND s.version=m.source_version
          ${this.store.local ? "JOIN source_versions v ON v.ns=s.ns AND v.source=s.id AND v.version=s.version":""}
          WHERE m.ns=$1 AND NOT s.deleted AND m.event_id IN (${candidates.map((_,i)=>`$${i+2}`).join(",")}) LIMIT 10001`,
          [namespaceKey(ns),...candidates.map(r=>r.event_id)]));
        if(owners.length>10000)throw new BotError(503,"Event source budget exceeded");
        return candidates.map(row=>({event_id:String(row.event_id),data:row.data,allowed:owners.some(o=>o.event_id===row.event_id && this.owner(ns,o.bot))}));
      };
      const rows=await this.remember(read);
      for(const row of rows) {
        if(scanned>=300 || events.length>=this.query.limit){partial=true;break;}
        scanned++;
        last=`${ns.visibility}:${row.event_id}`;
        if(row.allowed)events.push({...EventSchema.parse(decode(row.data)),visibility:ns.visibility});
      }
      if(partial)break;
    }
    return {events,nextCursor:partial && last!==cursor.after?cursor.encode(last):null,partial};
  }
}
