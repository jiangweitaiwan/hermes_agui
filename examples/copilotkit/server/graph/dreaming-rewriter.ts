import { promptFor } from "../llm/prompts/registry";
import { outputSchema } from "../llm/schema/registry";
import { V5RewriterOutputSchema, type V5RewriterOutput } from "../llm/schema/v5-dreaming";
import type { CompilerLLM } from "./compiler";
import type { Attribute, Subject } from "./graph-types";

export interface RewriteMergeInput {
  winner: Subject;
  loser: Subject;
  attributes: Attribute[];
  aliases: string[];
  evidenceFingerprint?: string;
}

export interface ValidatedRewrite {
  output: V5RewriterOutput;
  canonicalName: string;
  aliases: string[];
  evidenceFingerprint?: string;
}

/**
 * Dreaming Rewriter: consolidates merged Wiki attributes/summary while preserving all original claimRefs.
 * - Deterministic exact-dedup of attributes before LLM call.
 * - Validates canonicalName against supplied names/aliases.
 * - Validates every claimRef exists and no input claim is silently dropped.
 * - State History is NEVER rewritten by LLM (unioned deterministically during commit).
 */
export async function rewriteMergedWiki(
  llm: CompilerLLM,
  input: RewriteMergeInput,
  signal: AbortSignal,
): Promise<ValidatedRewrite> {
  // Deterministic exact semantic dedup (same kind + normalized text keeps all original claimIds)
  const deduped = new Map<string, { claimIds: string[]; kind: Attribute["kind"]; text: string }>();
  const allClaimIds = new Set<string>();
  for (const attr of input.attributes) {
    allClaimIds.add(attr.attributeId);
    const key = `${attr.kind}:${attr.text.normalize("NFKC").trim().toLowerCase()}`;
    const existing = deduped.get(key);
    if (existing) {
      if (!existing.claimIds.includes(attr.attributeId)) existing.claimIds.push(attr.attributeId);
    } else {
      deduped.set(key, { claimIds: [attr.attributeId], kind: attr.kind, text: attr.text });
    }
  }

  const allowedNames = new Set(
    [input.winner.canonicalName, input.loser.canonicalName, ...input.aliases].map(n => n.normalize("NFKC").trim().toLowerCase()),
  );
  const allAliases = [...new Set([input.winner.canonicalName, input.loser.canonicalName, ...input.aliases].filter(Boolean))].sort();

  const payload = {
    schema: outputSchema(V5RewriterOutputSchema),
    rule: promptFor("dreaming-rewriter").rule,
    winner: { name: input.winner.canonicalName, type: input.winner.type, identity: input.winner.identity ?? null },
    loser: { name: input.loser.canonicalName, type: input.loser.type, identity: input.loser.identity ?? null },
    aliases: allAliases,
    claims: [...deduped.values()].map(d => ({
      claimRef: d.claimIds[0],
      allClaimRefs: d.claimIds,
      kind: d.kind,
      text: d.text,
    })),
  };

  if (Buffer.byteLength(JSON.stringify(payload)) > 65536) throw new Error("Canonical rewrite input budget exceeded");
  const raw = await llm.json("dreaming-rewriter", payload, signal);
  const parsed = V5RewriterOutputSchema.parse(raw);

  // Verify canonicalName is grounded in supplied names/aliases
  if (!allowedNames.has(parsed.canonicalName.normalize("NFKC").trim().toLowerCase())) {
    throw new Error(`Rewriter invented unsupported canonicalName: ${parsed.canonicalName}`);
  }

  // Verify every cited claimRef is valid
  const cited = new Set<string>();
  for (const section of parsed.attributeSections) {
    for (const ref of section.claimRefs) {
      if (!allClaimIds.has(ref)) {
        throw new Error(`Rewriter cited unknown claimRef: ${ref}`);
      }
      cited.add(ref);
    }
  }

  // Verify every deduped semantic group has at least one claimRef preserved (no silent evidence drop)
  for (const group of deduped.values()) {
    if (!group.claimIds.some(id => cited.has(id))) {
      throw new Error(`Rewriter dropped required claim group: ${group.claimIds[0]}`);
    }
  }

  if (parsed.aliases.some(a => !allowedNames.has(a.normalize("NFKC").trim().toLowerCase()))) throw new Error("Rewriter invented unsupported alias");
  // Expand representatives to every original ID in each exact-dedup group.
  parsed.attributeSections = parsed.attributeSections.map(section => ({...section,claimRefs:[...new Set([...deduped.values()].filter(g => g.claimIds.some(id => section.claimRefs.includes(id))).flatMap(g => g.claimIds))].sort()}));

  // Preserve all supplied aliases unioned with any verified aliases
  const finalAliases = [...new Set([...allAliases, ...parsed.aliases.filter(a => allowedNames.has(a.normalize("NFKC").trim().toLowerCase()))])].filter(
    a => a.normalize("NFKC").trim().toLowerCase() !== parsed.canonicalName.normalize("NFKC").trim().toLowerCase(),
  );

  return {
    evidenceFingerprint: input.evidenceFingerprint,
    output: parsed,
    canonicalName: parsed.canonicalName,
    aliases: finalAliases,
  };
}
