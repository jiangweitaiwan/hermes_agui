import { WikiStore } from "./wiki-store";
import { LocalRetrievalStore, type RetrievalStore } from "./retrieval-store";

export class WikiRetriever {
  readonly storage: RetrievalStore;
  constructor(store: WikiStore | RetrievalStore, readonly timeoutMs = 2000) {
    this.storage = store instanceof WikiStore ? new LocalRetrievalStore(store) : store;
  }
}
