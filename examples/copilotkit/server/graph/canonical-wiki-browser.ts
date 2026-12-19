import type { WikiStore } from "./wiki-store";
import { namespaceKey } from "./wiki-store";
import type { PostgresWikiStore } from "./postgres-wiki-store";
import type { Namespace, Page } from "./types";
import { V2RetrievalStore } from "./graph-retrieval-store";
import { readCanonicalKnowledge } from "./canonical-wiki-knowledge";
import { renderCanonicalWiki, sourceProvenance } from "./wiki-renderer";

export async function canonicalPage(wiki: WikiStore | PostgresWikiStore, ns: Namespace, pageId: string, page?: Page) {
  const store = new V2RetrievalStore(wiki);
  const subjects = await store.connection(db => db.rows(`SELECT subject_id FROM graph_subjects WHERE ns=$1 AND wiki_page_id=$2`,[namespaceKey(ns),pageId]));
  if (!subjects.length) return pageId; // Standalone imported non-Graph Wiki pages retain their existing contract.
  const loaded = await readCanonicalKnowledge(store,ns,String(subjects[0].subject_id));
  if (!loaded) return;
  const k = loaded.knowledge;
  if (page) {
    if (page.id !== k.wikiPageId) return;
    const sources = [...new Map([...loaded.sources.values()].map(raw => {const p = sourceProvenance(raw,ns); return [JSON.stringify(p),p] as const;})).values()];
    if (renderCanonicalWiki(k,loaded.snapshot.root,loaded.snapshot.states,sources,{page,revision:"validation"})) return;
  }
  return k.wikiPageId;
}
