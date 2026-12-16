/**
 * S1c — grounding-verify runs BEFORE the final round evaluation and its
 * validated CONFIRMED/REFUTED rows are fed to that evaluation and returned on
 * the debate state for synthesis. Council probe 3: the pass ran after the
 * rounds and only touched evidence density (debate.ts "NOT into exchangeLogs"),
 * so the leader judged transcript wording, never the verified claims.
 *
 * R29: a fabricated citation from the (cheaper) verify model is neither
 * counted toward density/tagged claims nor fed to the judge.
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
const { COUNCIL_SYSTEM_BOUNDARY } = await import("../council-brief.js");

import type { ClarifiedSpec, CouncilConfig, CouncilLLM, CouncilParticipant, DebateState } from "../types.js";

let cwd: string;
beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), "s1c-debate-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "cache.ts"), Array.from({ length: 40 }, (_, i) => `// ${i + 1}`).join("\n"));
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
beforeEach(() => {
  delete process.env.MUONROI_COUNCIL_GROUNDING_VERIFY;
});

/**
 * R1 fix round 2 (M): the system-message boundary carries a per-process nonce;
 * snapshots compare it as a fixed placeholder.
 */
function stableBoundary<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value).replaceAll(
      JSON.stringify(COUNCIL_SYSTEM_BOUNDARY).slice(1, -1),
      JSON.stringify("\n<!-- council:system-boundary -->\n").slice(1, -1),
    ),
  ) as T;
}

const REAL_ROW = "- cache invalidation is write-through [CONFIRMED via src/cache.ts:12]";
const FAKE_ROW = "- a retry queue exists [CONFIRMED via src/retry-queue.ts:88]";
const GV_OUTPUT = `## Grounding Check\n${REAL_ROW}\n${FAKE_ROW}\n- latency budget unknown [UNVERIFIED]`;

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
    runId: "sess-s1c",
    cwd,
    ...overrides,
  } as unknown as CouncilConfig;
}

function capturingLLM() {
  const evalPrompts: Array<{ system: string; prompt: string }> = [];
  const llm = {
    generate: async (_model: string, system: string, prompt: string) => {
      if (system.includes("evaluating whether")) {
        evalPrompts.push({ system, prompt });
        return EVAL_JSON;
      }
      return "Summary bullet.";
    },
    debate: async () => ({ text: "Plain debate turn with no citations.", toolCalls: [] }),
    research: async () => "findings",
  } as unknown as CouncilLLM;
  return { llm, evalPrompts };
}

async function drain(gen: AsyncGenerator<StreamChunk, DebateState, unknown>) {
  const chunks: StreamChunk[] = [];
  let r = await gen.next();
  while (!r.done) {
    chunks.push(r.value);
    r = await gen.next();
  }
  return { chunks, state: r.value };
}

function phaseStarts(chunks: StreamChunk[]): string[] {
  return chunks
    .filter((c) => c.type === "council_phase" && c.councilPhase?.state === "active")
    .map((c) => c.councilPhase!.phaseId);
}

describe("runDebate — grounding-verify before the final evaluation (S1c)", () => {
  it("runs before the final round evaluation and feeds only validated rows to it", async () => {
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: GV_OUTPUT }));
    const { llm, evalPrompts } = capturingLLM();
    const { chunks, state } = await drain(runDebate(spec(), config({ runIsolatedTask }), llm));

    expect(runIsolatedTask).toHaveBeenCalledTimes(1);
    const order = phaseStarts(chunks);
    expect(order.indexOf("phase:grounding-verify")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("phase:grounding-verify")).toBeLessThan(order.indexOf("phase:evaluation-1"));

    expect(evalPrompts).toHaveLength(1);
    const finalEval = evalPrompts[0]!.prompt;
    expect(finalEval).toContain("## Verified evidence");
    expect(finalEval).toContain(REAL_ROW);
    expect(finalEval).not.toContain("retry-queue.ts");

    // Synthesis input: the state carries the same validated rows.
    expect(state.verifiedEvidence).toContain(REAL_ROW);
    expect(state.verifiedEvidence).not.toContain("retry-queue.ts");
    // Counted: the real CONFIRMED + the UNVERIFIED tag; the fabricated one is not.
    expect(state.finalTaggedClaims).toBe(2);
    expect(state.finalEvidenceDensity).toBeCloseTo(0.5);
    // Transcript stays clean.
    expect([...state.exchangeLogs.values()].flat().join("\n")).not.toContain("Grounding Check");
  });

  it("all citations fabricated → nothing fed, nothing counted", async () => {
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: `## Grounding Check\n${FAKE_ROW}` }));
    const { llm, evalPrompts } = capturingLLM();
    const { state } = await drain(runDebate(spec(), config({ runIsolatedTask }), llm));
    expect(evalPrompts[0]!.prompt).not.toContain("## Verified evidence");
    expect(state.verifiedEvidence).toBeUndefined();
    expect(state.finalTaggedClaims).toBe(0);
  });

  it("grounding-verify does not run → evaluation prompt identical to the no-bridge baseline (golden)", async () => {
    process.env.MUONROI_COUNCIL_GROUNDING_VERIFY = "0";
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: GV_OUTPUT }));
    const a = capturingLLM();
    const { state } = await drain(runDebate(spec(), config({ runIsolatedTask }), a.llm));
    expect(runIsolatedTask).not.toHaveBeenCalled();
    expect(state.verifiedEvidence).toBeUndefined();
    expect(a.evalPrompts[0]!.prompt).not.toContain("Verified evidence");
    expect(stableBoundary(a.evalPrompts)).toMatchSnapshot();
  });
});

// Fix round 1, I1 — the pass runs before the evaluation that can STOP the
// debate (any round, once the trigger holds), at most once; the final round
// never pays for a forced mid-debate research call on the same weak-density
// signal.
function twoRoundLLM(shouldContinue: (round: number) => boolean) {
  const evalPrompts: string[] = [];
  let researchCalls = 0;
  let evalRound = 0;
  const llm = {
    generate: async (_model: string, system: string, prompt: string) => {
      if (system.includes("evaluating whether")) {
        evalRound++;
        evalPrompts.push(prompt);
        return JSON.stringify({
          allCriteriaMet: false,
          criteriaStatus: [],
          unresolvedPoints: [],
          needsResearch: false,
          shouldContinue: shouldContinue(evalRound),
          reason: "r",
        });
      }
      return "Summary bullet.";
    },
    debate: async () => ({ text: "Plain debate turn with no citations.", toolCalls: [] }),
    research: async () => {
      researchCalls++;
      return "findings";
    },
  } as unknown as CouncilLLM;
  return { llm, evalPrompts, researchCalls: () => researchCalls };
}

function twoRoundConfig(overrides: Partial<CouncilConfig> = {}): CouncilConfig {
  const base = config(overrides);
  return { ...base, debatePlan: { ...base.debatePlan!, plannedRounds: 2 } } as CouncilConfig;
}

describe("runDebate — verified evidence reaches every stopping evaluation (fix round 1, I1)", () => {
  it("a 2-round debate that stops after round 1: the round-1 evaluation sees the rows", async () => {
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: GV_OUTPUT }));
    const t = twoRoundLLM(() => false);
    const { chunks, state } = await drain(runDebate(spec(), twoRoundConfig({ runIsolatedTask }), t.llm));
    expect(state.roundCount).toBe(1);
    expect(t.evalPrompts).toHaveLength(1);
    expect(t.evalPrompts[0]).toContain("## Verified evidence");
    expect(t.evalPrompts[0]).toContain(REAL_ROW);
    const order = phaseStarts(chunks);
    expect(order.indexOf("phase:grounding-verify")).toBeLessThan(order.indexOf("phase:evaluation-1"));
  });

  it("a debate that runs both rounds: the pass runs once and both evaluations see the rows", async () => {
    const runIsolatedTask = vi.fn(async (req: { description: string }) => ({
      success: true,
      output: req.description.startsWith("Council grounding-verify") ? GV_OUTPUT : "findings",
    }));
    const t = twoRoundLLM(() => true);
    const { state } = await drain(runDebate(spec(), twoRoundConfig({ runIsolatedTask }), t.llm));
    expect(state.roundCount).toBe(2);
    const gvCalls = runIsolatedTask.mock.calls.filter((c) => c[0].description.startsWith("Council grounding-verify"));
    expect(gvCalls).toHaveLength(1);
    expect(t.evalPrompts).toHaveLength(2);
    for (const p of t.evalPrompts) expect(p).toContain(REAL_ROW);
  });

  it("no forced mid-debate research on the final round (weak density, verify off)", async () => {
    process.env.MUONROI_COUNCIL_GROUNDING_VERIFY = "0";
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: "findings" }));
    const t = twoRoundLLM(() => true);
    const { chunks, state } = await drain(runDebate(spec(), twoRoundConfig({ runIsolatedTask }), t.llm));
    expect(state.roundCount).toBe(2);
    expect(runIsolatedTask).not.toHaveBeenCalled();
    expect(t.researchCalls()).toBe(0);
    expect(phaseStarts(chunks).some((id) => id.startsWith("phase:mid-research"))).toBe(false);
  });
});

describe("runDebate — web-only verifier output (fix round 1, I3)", () => {
  it("URL rows are fed labelled unchecked and never counted", async () => {
    const WEB_ROW = "- the SDK retries 429s [CONFIRMED via web_fetch:https://example.com/sdk/retries]";
    const runIsolatedTask = vi.fn(async () => ({ success: true, output: `## Grounding Check\n${WEB_ROW}` }));
    const { llm, evalPrompts } = capturingLLM();
    const { state } = await drain(runDebate(spec(), config({ runIsolatedTask }), llm));
    expect(evalPrompts[0]!.prompt).toContain("## Verified evidence");
    expect(evalPrompts[0]!.prompt).toContain("Unchecked web evidence");
    expect(evalPrompts[0]!.prompt).toContain(WEB_ROW);
    expect(state.verifiedEvidence).toContain(WEB_ROW);
    expect(state.finalTaggedClaims).toBe(0);
    expect(state.finalEvidenceDensity).toBe(0);
  });
});
