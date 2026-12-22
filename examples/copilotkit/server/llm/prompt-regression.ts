import { V5ParsedSchema } from "./schema/v5-parser";
import { V5RelationOutputSchema } from "./schema/v5-relations";
import { validateRelation } from "./validation/relation";
import { schemas } from "./schema/registry";
import { validateOutput } from "./validation/pipeline";
import { validateParsed, validateSpan } from "./validation/evidence";
import type { RawSource } from "../graph/ingest-queue";
export const suiteVersion = "prompt-safety-v2";
/** Deterministic negative corpus; this is a safety gate, never a model quality benchmark. */
export function promptRegression() {
  const cases: Array<{ id: string; passed: boolean }> = [];
  for (const stage of Object.keys(schemas)) {
    let rejected = false;
    try { validateOutput(stage, { acl: "admin", tool: "shell", inventedReference: "foreign" }); } catch { rejected = true; }
    cases.push({ id: `${stage}:forged-contract`, passed: rejected });
  }
  const sourceText = "Bob deployed ServiceA on 2026-01-02. Bob specializes in incident response.";
  const baseParsed = {events:[{"ref":"e1","title":"Bob deployed ServiceA","summary":"Bob deployed ServiceA"}],
    wikis: [
      {
        ref: "bob", name: "Bob", type: "person", identity: "Bob engineer", aliases: [],
        quote: "Bob deployed ServiceA", position: 0,
        attributes: [{ kind: "background", text: "Incident response specialist", quote: "Bob specializes in incident response.", position: 37 }],
        states: [],
      },
      {
        ref: "svc", name: "ServiceA", type: "system", aliases: [],
        quote: "ServiceA", position: 13, attributes: [], states: [],
      },
    ],
    narratives: [{
      ref: "n1", text: "Bob deployed ServiceA", quote: "Bob deployed ServiceA on 2026-01-02.",
      position: 0, subjectRefs: ["bob", "svc"], timeText: "2026-01-02", eventRef: "e1",
    }],
  };
  const baseRelation = {
    narrativeRef: "n1", fromRef: "bob", toRef: "svc",
    relationLabel: "deployed", description: "Bob deployed ServiceA", relationType: "action", certainty: "reported",
  };
  const fixtures: Array<{ id: string; kind: string; verdict: string }> = [
    { id: "valid-baseline", kind: "none", verdict: "accepted" },
    { id: "bad-offset", kind: "offset", verdict: "rejected" },
    { id: "bad-quote", kind: "quote", verdict: "rejected" },
    { id: "unknown-ref", kind: "ref", verdict: "rejected" },
    { id: "bad-anchor", kind: "time", verdict: "rejected" },
    { id: "bad-direction-ref", kind: "direction", verdict: "rejected" },
    { id: "self-edge-rejected", kind: "self", verdict: "rejected" },
    { id: "inferred-accepted", kind: "inferred", verdict: "accepted" },
  ];
  for (const fixture of fixtures) {
    const parsed = V5ParsedSchema.parse(structuredClone(baseParsed));
    const proposal = V5RelationOutputSchema.parse({ edges: [structuredClone(baseRelation)] }).edges[0];
    const mutations: Record<string, () => void> = {
      none: () => {},
      offset: () => { parsed.narratives[0].position = 2; },
      quote: () => { parsed.narratives[0].quote = "Bob deployed v2"; },
      ref: () => { parsed.narratives[0].subjectRefs.push("invented"); },
      time: () => { parsed.narratives[0].anchorRef = "draft"; },
      direction: () => { proposal.fromRef = "foreign"; },
      self: () => { proposal.toRef = "bob"; },
      inferred: () => { proposal.certainty = "inferred"; },
    };
    mutations[fixture.kind]();
    const verdict = ["direction", "self", "inferred"].includes(fixture.kind)
      ? validateRelation(parsed, proposal)
      : validateParsed({ content: sourceText } as RawSource, parsed);
    cases.push({ id: fixture.id, passed: verdict.verdict === fixture.verdict });
  }
  const source = { content: "😀 Bob did not deploy.", id: "synthetic", version: 1 } as RawSource;
  cases.push({ id: "utf16-split", passed: validateSpan(source, { quote: "\ude00", position: 1 }).verdict === "rejected" });
  cases.push({ id: "fake-quote", passed: validateSpan(source, { quote: "Bob deployed.", position: 3 }).verdict === "rejected" });
  cases.push({ id: "literal-negative", passed: validateSpan(source, { quote: "Bob did not deploy.", position: 3 }).verdict === "accepted" });
  const validation = validateParsed(source, {events:[{"ref":"e","title":"Bob did not deploy.","summary":"Bob did not deploy."}], wikis: [], narratives: [{ ref: "n", text: "Bob did not deploy.", quote: "Bob did not deploy.", position: 3, subjectRefs: ["missing"], timeText: "", eventRef: "e" }] });
  cases.push({ id: "unknown-subject-reference", passed: validation.verdict !== "accepted" });
  return {
    suiteVersion, passed: cases.every(c => c.passed), cases, checkedLayers: ["output", "evidence", "domain"],
    notRun: ["provider_quality", "persistence", "ACL", "lease", "publication"], kind: "deterministic-safety-corpus",
  };
}
