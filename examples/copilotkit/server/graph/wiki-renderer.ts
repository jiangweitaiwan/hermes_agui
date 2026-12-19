import type { CanonicalWikiKnowledge } from "./canonical-wiki-knowledge";
import { stringify } from "yaml";
import type { Attribute, Subject } from "./graph-types";
import type { WikiStateClaim } from "./graph-types";
import type { Namespace, Page } from "./types";
import type { RawSource } from "./ingest-queue";
import type { Publication } from "./ingest-store";
import { parsePage } from "./markdown";

export function sourceProvenance(source: RawSource, ns: Namespace): Page["sources"][number] {
  return source.provenance ?? { kind: "document", botId: source.botId ?? ns.botId, sourceId: source.id, version: source.version, hash: source.hash, title: source.title };
}

export interface V5WikiRenderOptions {
  knowledgeRevision?: string;
  summary?: string;
  rewrittenAttributes?: Array<{ kind: Attribute["kind"]; text: string }>;
  canonicalName?: string;
  aliases?: string[];
}

/**
 * Deterministic V5 Wiki renderer: one independent Wiki page per canonical Subject.
 * Renders Identity, Attributes, and States (history + known effective time/scope).
 * Initial ingest requires no Rewriter LLM; Dreaming merge may pass validated rewritten summary/attributes.
 */
export function renderV5Wiki(
  subject: Subject,
  attributes: Attribute[],
  states: WikiStateClaim[],
  sources: Page["sources"],
  current?: { page: Page; revision: string },
  options: V5WikiRenderOptions = {},
): Publication | undefined {
  const title = options.canonicalName ?? subject.canonicalName;
  const aliases = [...new Set([...(options.aliases ?? subject.aliases)].filter(a => a && a !== title))].sort();

  const identityLines: string[] = [`- Type: ${subject.type}`];
  if (subject.identity) identityLines.push(`- Identity: ${subject.identity}`);
  if (aliases.length) identityLines.push(`- Aliases: ${aliases.join(", ")}`);
  if (options.summary) identityLines.push(`- Summary: ${options.summary}`);

  const attrRows = options.rewrittenAttributes
    ? options.rewrittenAttributes
    : [...new Map(attributes.map(a => [a.attributeId, a])).values()]
        .sort((a, b) => a.kind.localeCompare(b.kind) || a.attributeId.localeCompare(b.attributeId))
        .map(a => ({ kind: a.kind, text: a.text }));

  const stateRows = [...new Map(states.map(s => [s.stateId, s])).values()]
    .filter(s => s.status !== "retracted")
    .sort((a, b) =>
      a.property.localeCompare(b.property) ||
      (a.scope ?? "").localeCompare(b.scope ?? "") ||
      (a.time.occurredFrom ?? "9999").localeCompare(b.time.occurredFrom ?? "9999") ||
      a.stateId.localeCompare(b.stateId),
    );

  const blocks: string[] = [
    `## ${title}`,
    `<!-- ${subject.sectionKey} -->`,
    "",
    "### Identity",
    ...identityLines,
  ];

  if (attrRows.length) {
    blocks.push("", "### Attributes", ...attrRows.map(a => `- [${a.kind}] ${a.text}`));
  }

  if (stateRows.length) {
    blocks.push(
      "",
      "### States",
      ...stateRows.map(s => {
        const scopeTag = s.scope ? ` [${s.scope}]` : "";
        const timeTag = s.time.occurredFrom
          ? ` (${s.time.occurredFrom.slice(0, 10)})`
          : s.time.originalTimeText
            ? ` (${s.time.originalTimeText})`
            : " (unknown time)";
        const certTag = s.certainty !== "reported" ? ` [${s.certainty}]` : "";
        return `- ${s.property}${scopeTag}: ${s.value}${timeTag}${certTag}`;
      }),
    );
  }

  const body = `# ${title}\n\n${options.knowledgeRevision ? `<!-- canonical-knowledge: ${options.knowledgeRevision} -->\n\n` : ""}${blocks.join("\n")}`;
  if (current?.page.body === body) return undefined;

  const now = new Date().toISOString();
  const uniqueSources = [...new Map(sources.map(s => [JSON.stringify(s), s])).values()];
  if (!uniqueSources.length) throw new Error("Missing V5 Wiki provenance");

  const metadata = {
    id: subject.wikiPageId,
    title,
    type: "entity",
    sources: uniqueSources.slice(0, 20),
    tags: [],
    related: [],
    created: current?.page.created ?? now,
    updated: now,
    verification: "unverified",
  };
  const markdown = `---\n${stringify(metadata)}---\n${body}\n`;
  parsePage(markdown);
  return { markdown, expectedRevision: current?.revision ?? null };
}

/** Human view of the authoritative projection; State evidence remains immutable. */
export function renderCanonicalWiki(knowledge: CanonicalWikiKnowledge, subject: Subject, states: WikiStateClaim[], sources: Page["sources"], current?: {page: Page; revision: string}) {
  if (sources.length > 20) throw new Error("Canonical Wiki provenance budget exceeded");
  return renderV5Wiki({...subject, identity: knowledge.identity}, [], states.filter(s => knowledge.stateRefs.includes(s.stateId)), sources, current, {
    knowledgeRevision: knowledge.revision, canonicalName: knowledge.canonicalName, aliases: knowledge.aliases, summary: knowledge.summary,
    rewrittenAttributes: knowledge.attributes.map(a => ({kind:a.kind,text:a.text})),
  });
}
