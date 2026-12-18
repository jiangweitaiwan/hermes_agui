import { promptFor } from "../llm/prompts/registry";
import { outputSchema } from "../llm/schema/registry";
import { V5VerifierOutputSchema, type V5VerifierOutput } from "../llm/schema/v5-dreaming";
import type { CompilerLLM } from "./compiler";
import type { Attribute, Subject } from "./graph-types";
import type { WikiStateClaim } from "./graph-types";

export interface VerifierWikiSnapshot {
  subject: Subject;
  aliases: string[];
  attributes: Attribute[];
  states: WikiStateClaim[];
  revision: string;
  parentName?: string;
}

export interface VerifiedPairOutcome {
  decision: "same" | "different" | "uncertain";
  reason: string;
  supportingEvidenceRefs: string[];
  leftEvidenceRefs: string[];
  rightEvidenceRefs: string[];
  invalidCitation?: boolean;
}

/**
 * Dreaming Verifier: evaluates whether two Wiki subjects denote the SAME real-world entity.
 * Strict fail-closed validation:
 * - "same" requires valid opaque evidence refs from BOTH sides.
 * - Any hallucinated ref, single-sided ref, or schema error downgrades to "uncertain" (never auto-merges).
 */
export async function verifyWikiPair(
  llm: CompilerLLM,
  left: VerifierWikiSnapshot,
  right: VerifierWikiSnapshot,
  signal: AbortSignal,
): Promise<VerifiedPairOutcome> {
  const leftRefs = new Map<string, string>();
  const rightRefs = new Map<string, string>();

  const buildPayload = (snap: VerifierWikiSnapshot, side: "L" | "R", refMap: Map<string, string>) => {
    const evidenceItems: Array<{ ref: string; kind: string; text: string }> = [];
    const add = (id: string, kind: string, text: string) => {
      const ref = `${side}:${id}`;
      refMap.set(ref, text);
      evidenceItems.push({ ref, kind, text });
    };
    add(`name:${snap.subject.subjectId}`, "name", snap.subject.canonicalName);
    if (snap.subject.identity) add(`identity:${snap.subject.subjectId}`, "identity", snap.subject.identity);
    for (const alias of snap.aliases) add(`alias:${alias}`, "alias", alias);
    for (const attr of snap.attributes.slice(0, 24)) add(`attr:${attr.attributeId}`, attr.kind, attr.text);
    for (const st of snap.states.slice(0, 12)) {
      add(`state:${st.stateId}`, `state:${st.property}`, `${st.property}${st.scope ? `[${st.scope}]` : ""}=${st.value}`);
    }
    return {
      name: snap.subject.canonicalName,
      type: snap.subject.type,
      identity: snap.subject.identity ?? null,
      parentName: snap.parentName ?? null,
      aliases: snap.aliases,
      evidence: evidenceItems,
    };
  };

  const payload = {
    schema: outputSchema(V5VerifierOutputSchema),
    rule: promptFor("dreaming-verifier").rule,
    left: buildPayload(left, "L", leftRefs),
    right: buildPayload(right, "R", rightRefs),
  };

  let raw: unknown;
  try {
    raw = await llm.json("dreaming-verifier", payload, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    return {
      decision: "uncertain",
      reason: `Verifier failed: ${error instanceof Error ? error.message : "unknown"}`,
      supportingEvidenceRefs: [],
      leftEvidenceRefs: [],
      rightEvidenceRefs: [],
    };
  }

  const parsed = V5VerifierOutputSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      decision: "uncertain",
      reason: "Verifier output failed schema validation",
      supportingEvidenceRefs: [],
      leftEvidenceRefs: [],
      rightEvidenceRefs: [],
      invalidCitation: true,
    };
  }

  const out: V5VerifierOutput = parsed.data;
  const uniqueRefs = [...new Set(out.supportingEvidenceRefs)];
  const invalidRefs = uniqueRefs.filter(r => !leftRefs.has(r) && !rightRefs.has(r));
  const leftCited = uniqueRefs.filter(r => leftRefs.has(r));
  const rightCited = uniqueRefs.filter(r => rightRefs.has(r));

  if (invalidRefs.length > 0) {
    return {
      decision: "uncertain",
      reason: `Rejected invalid verifier citations: ${invalidRefs.join(", ")}`,
      supportingEvidenceRefs: [],
      leftEvidenceRefs: [],
      rightEvidenceRefs: [],
      invalidCitation: true,
    };
  }

  if (out.decision === "same" && (leftCited.length === 0 || rightCited.length === 0)) {
    return {
      decision: "uncertain",
      reason: "Rejected 'same' decision without authorized supporting evidence on both sides",
      supportingEvidenceRefs: uniqueRefs,
      leftEvidenceRefs: leftCited,
      rightEvidenceRefs: rightCited,
      invalidCitation: true,
    };
  }

  return {
    decision: out.decision,
    reason: out.reason,
    supportingEvidenceRefs: uniqueRefs,
    leftEvidenceRefs: leftCited,
    rightEvidenceRefs: rightCited,
  };
}
