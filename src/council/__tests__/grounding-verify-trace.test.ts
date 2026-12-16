/**
 * T-obs — the grounding-verify citation check is persisted on the debate state
 * (and from there on the council trace) so a run can be audited afterwards:
 * where it ran, on which model, how many rows were verified / dropped / web-only,
 * why rows were dropped, and a few examples.
 *
 * Setup mirrors debate-verify-before-eval.test.ts (S1c).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamChunk } from "../../types/index.js";

interface Row {
  id: string;
  tier?: "fast" | "balanced" | "premium";
  nativeWebResearch?: boolean;
}
const catalog: Row[] = [
  { id: "lead", tier: "premium", nativeWebResearch: true },
  { id: "mid", tier: "balanced", nativeWebResearch: true },
];
vi.mock("../../models/registry.js", () => ({
  getModelInfo: (id: string) => catalog.find((m) => m.id === id),
  getWebResearchModel: (reachable?: ReadonlySet<string>) =>
    catalog.find((m) => m.nativeWebResearch === true && (!reachable || reachable.has(m.id))),
}));
vi.mock("../../mcp/mcp-keychain.js", () => ({ hasTavilyKey: async () => false }));

const { runDebate } = await import("../debate.js");
const { summarizeGroundingVerify } = await import("../citation-validate.js");

import type { ClarifiedSpec, CouncilConfig, CouncilLLM, CouncilParticipant, DebateState } from "../types.js";

let cwd: string;
beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), "tobs-gv-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "cache.ts"), Array.from({ length: 40 }, (_, i) => `// ${i + 1}`).join("\n"));
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
beforeEach(() => {
  delete process.env.MUONROI_COUNCIL_GROUNDING_VERIFY;
});

const REAL_ROW = "- cache invalidation is write-through [CONFIRMED via src/cache.ts:12]";
const FAKE_ROW = "- a retry queue exists [CONFIRMED via src/retry-queue.ts:88]";
const PAST_END_ROW = "- the cache has a TTL [REFUTED via src/cache.ts:400]";
const WEB_ROW = "- the vendor caps at 4096 tokens [CONFIRMED via https://example.com/limits]";
// One row, two unresolvable citations: counts as ONE dropped row (fix round 1, M5).
const TWO_BAD_ROW = "- both stores agree [CONFIRMED via src/a-missing.ts:3, src/b-missing.ts:4]";
const GV_OUTPUT = `## Grounding Check\n${REAL_ROW}\n${FAKE_ROW}\n${PAST_END_ROW}\n${TWO_BAD_ROW}\n${WEB_ROW}\n- latency budget unknown [UNVERIFIED]`;

const EVAL_JSON = JSON.stringify({
  allCriteriaMet: true,
  criteriaStatus: [],
  unresolvedPoints: [],
  needsResearch: false,
  shouldContinue: false,
  reason: "done",
});

function spec(): ClarifiedSpec {
  return {
    problemStatement: "Decide the caching policy.",
    constraints: [],
    successCriteria: [],
    scope: "",
    rawQA: [],
  } as unknown as ClarifiedSpec;
}

function config(overrides: Partial<CouncilConfig> = {}): CouncilConfig {
  return {
    topic: "caching",
    conversationContext: "",
    leaderModelId: "lead",
    participants: [
      { role: "architect", model: "lead", position: "", stance: { name: "architect", lens: "design" } },
      { role: "qa", model: "mid", position: "", stance: { name: "qa", lens: "risk" } },
    ] as unknown as CouncilParticipant[],
    debatePlan: {
      intentSummary: "Pick a policy.",
      stances: [
        { name: "architect", lens: "design" },
        { name: "qa", lens: "risk" },
      ],
      outputShape: { kind: "decision", sections: [{ key: "rec", heading: "Rec", shape: "list" }], guardrails: [] },
      plannedRounds: 1,
    },
    researchSkipOverride: true,
    runId: "sess-tobs",
    cwd,
    ...overrides,
  } as unknown as CouncilConfig;
}

const llm = {
  generate: async (_model: string, system: string) => (system.includes("evaluating whether") ? EVAL_JSON : "Summary."),
  debate: async () => ({ text: "Plain debate turn with no citations.", toolCalls: [] }),
  research: async () => "findings",
} as unknown as CouncilLLM;

async function drain(gen: AsyncGenerator<StreamChunk, DebateState, unknown>): Promise<DebateState> {
  let r = await gen.next();
  while (!r.done) r = await gen.next();
  return r.value;
}

describe("T-obs — grounding-verify trace on the debate state", () => {
  it("records where it ran, the model, counts, drop reasons and examples", async () => {
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: GV_OUTPUT }));
    const state = await drain(runDebate(spec(), config({ runIsolatedTask }), llm));

    expect(runIsolatedTask).toHaveBeenCalledTimes(1);
    const gv = state.groundingVerify;
    expect(gv).toBeDefined();
    // Ran inside the round loop, before the round-1 evaluation (S1c).
    expect(gv!.ranAtRound).toBe(1);
    // F5 picks the balanced native-web model for grounding-verify.
    expect(gv!.modelId).toBe("mid");
    expect(gv!.verified).toBe(1);
    expect(gv!.outcome).toBe("ok");
    // Rows, like verified / webCount: FAKE_ROW, PAST_END_ROW, TWO_BAD_ROW.
    expect(gv!.droppedCount).toBe(3);
    expect(gv!.webCount).toBe(1);
    // Per dropped CITATION (TWO_BAD_ROW contributes two).
    expect(gv!.dropReasons).toEqual({
      "file not found under the council cwd": 3,
      "line N is outside the file (N lines)": 1,
    });
    expect(gv!.examples).toHaveLength(4);
    expect(gv!.examples.some((e) => e.includes("src/retry-queue.ts:88"))).toBe(true);
    expect(gv!.examples.some((e) => e.includes("src/cache.ts:400"))).toBe(true);
  });

  it("is undefined when grounding-verify did not run", async () => {
    process.env.MUONROI_COUNCIL_GROUNDING_VERIFY = "0";
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: GV_OUTPUT }));
    const state = await drain(runDebate(spec(), config({ runIsolatedTask }), llm));
    expect(runIsolatedTask).not.toHaveBeenCalled();
    expect(state.groundingVerify).toBeUndefined();
  });

  it('a verifier that succeeded with no output is outcome "empty"', async () => {
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: "  " }));
    const state = await drain(runDebate(spec(), config({ runIsolatedTask }), llm));
    expect(state.groundingVerify?.outcome).toBe("empty");
  });

  it('a verifier that threw is outcome "failed"', async () => {
    const runIsolatedTask = vi.fn(async () => {
      throw new Error("explore sub-agent crashed");
    });
    const state = await drain(runDebate(spec(), config({ runIsolatedTask }), llm));
    expect(state.groundingVerify?.outcome).toBe("failed");
  });

  it('records a failed verifier (success=false): outcome "failed", zero counts, no examples', async () => {
    const runIsolatedTask = vi.fn(async () => ({ success: false, output: "", error: "budget exhausted" }));
    const state = await drain(runDebate(spec(), config({ runIsolatedTask }), llm));
    expect(runIsolatedTask).toHaveBeenCalledTimes(1);
    expect(state.groundingVerify).toEqual({
      ranAtRound: 1,
      modelId: "mid",
      outcome: "failed",
      verified: 0,
      droppedCount: 0,
      webCount: 0,
      dropReasons: {},
      examples: [],
    });
  });
});

describe("T-obs — summarizeGroundingVerify", () => {
  it('keeps "post", caps examples at 5 and each at 200 chars', () => {
    const long = `src/${"x".repeat(300)}.ts:1`;
    const dropped = Array.from({ length: 7 }, (_, i) => ({
      kind: "fileline" as const,
      value: `${long}${i}`,
      // Seven dropped citations on six rows (the last two share a row).
      text: `row ${Math.min(i, 5)}`,
      citation: `${long}${i}`,
      reason:
        i % 2 === 0 ? "file not found under the council cwd" : `ambiguous: ${i + 2} files under the cwd match a${i}.ts`,
    }));
    const t = summarizeGroundingVerify(
      { text: "", verifiedRows: ["a", "b"], webRows: ["w"], dropped },
      "post",
      "model-x",
      "ok",
    );
    expect(t.ranAtRound).toBe("post");
    expect(t.outcome).toBe("ok");
    expect(t.modelId).toBe("model-x");
    expect(t.verified).toBe(2);
    expect(t.webCount).toBe(1);
    expect(t.droppedCount).toBe(6);
    expect(t.dropReasons).toEqual({
      "file not found under the council cwd": 4,
      "ambiguous: N files under the cwd match <path>": 3,
    });
    expect(t.examples).toHaveLength(5);
    for (const e of t.examples) expect(e.length).toBeLessThanOrEqual(200);
  });
});
