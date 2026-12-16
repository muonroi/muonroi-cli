/**
 * FC3 (R38b) — isolated sub-agent work (research, grounding-verify) is attributed to the
 * council's cost and seen by its budget guard.
 *
 * Those steps run in `runIsolatedTask` sub-agents, outside the council's own LLM, so their
 * spend never reached `stats.cost` (~35% of a plan review in live probe 9). The sub-agent
 * runner already recorded the usage to the session; its result now carries the same figures
 * (`ToolResult.usage`) and runDebate adds them to the council cost — never recording twice.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { StreamChunk, ToolResult } from "../../types/index.js";

const catalog = [
  { id: "lead", tier: "premium", nativeWebResearch: true, inputPrice: 1, outputPrice: 2, cachedInputPrice: 0.1 },
  { id: "mid", tier: "balanced", nativeWebResearch: true, inputPrice: 1, outputPrice: 2, cachedInputPrice: 0.1 },
  { id: "iso", tier: "balanced", nativeWebResearch: true, inputPrice: 1, outputPrice: 2, cachedInputPrice: 0.1 },
];
vi.mock("../../models/registry.js", () => ({
  getModelInfo: (id: string) => catalog.find((m) => m.id === id),
  getWebResearchModel: (reachable?: ReadonlySet<string>) =>
    catalog.find((m) => m.nativeWebResearch === true && (!reachable || reachable.has(m.id))),
}));
vi.mock("../../mcp/mcp-keychain.js", () => ({ hasTavilyKey: async () => false }));

const { runDebate } = await import("../debate.js");

import type {
  ClarifiedSpec,
  CouncilConfig,
  CouncilLLM,
  CouncilParticipant,
  CouncilStats,
  DebateState,
} from "../types.js";

let cwd: string;
beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), "fc3-iso-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "a.ts"), "// a\n");
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

const spec = (): ClarifiedSpec =>
  ({
    problemStatement: "Decide the caching policy.",
    constraints: [],
    successCriteria: [],
    scope: "",
    rawQA: [],
  }) as never;

function config(overrides: Partial<CouncilConfig> = {}): CouncilConfig {
  return {
    topic: "caching",
    conversationContext: "",
    leaderModelId: "lead",
    participants: [
      { role: "architect", model: "lead", position: "", stance: { name: "Architect", lens: "design" } },
      { role: "qa", model: "mid", position: "", stance: { name: "Skeptic", lens: "risk" } },
    ] as unknown as CouncilParticipant[],
    debatePlan: {
      intentSummary: "Pick a policy.",
      stances: [
        { name: "Architect", lens: "design" },
        { name: "Skeptic", lens: "risk" },
      ],
      outputShape: { kind: "decision", sections: [{ key: "rec", heading: "Rec", shape: "list" }], guardrails: [] },
      plannedRounds: 1,
    },
    runId: "fc3-iso",
    cwd,
    ...overrides,
  } as unknown as CouncilConfig;
}

async function drain(gen: AsyncGenerator<StreamChunk, DebateState, unknown>) {
  let r = await gen.next();
  while (!r.done) r = await gen.next();
  return r.value;
}

const evalJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    allCriteriaMet: true,
    criteriaStatus: [],
    unresolvedPoints: [],
    needsResearch: false,
    shouldContinue: false,
    reason: "r",
    ...over,
  });

function makeLLM(stats: CouncilStats | undefined, evalOver: Record<string, unknown> = {}) {
  const research = vi.fn(async () => "in-process findings");
  const llm = {
    ...(stats ? { councilStats: stats } : {}),
    generate: async (_m: string, system: string) =>
      system.includes("evaluating whether") ? evalJson(evalOver) : "Summary bullet.",
    debate: async () => ({ text: "Plain debate turn with no citations.", toolCalls: [] }),
    research,
  } as unknown as CouncilLLM;
  return { llm, research };
}

const usage = { modelId: "iso", inputTokens: 2_000_000, outputTokens: 0, cachedInputTokens: 1_000_000 };
// (1M non-cached * $1 + 1M cached * $0.1) / 1M = $1.10
const isolated = (output: string, withUsage = true) =>
  vi.fn(async (): Promise<ToolResult> => ({ success: true, output, ...(withUsage ? { usage } : {}) }));
const fresh = (): CouncilStats => ({ calls: 0, startMs: 0, phases: [] });

describe("isolated sub-agent spend is part of the council's cost", () => {
  it("isolated research is billed to stats.cost (priced from the catalog) and not run in-process", async () => {
    vi.stubEnv("MUONROI_COUNCIL_GROUNDING_VERIFY", "0");
    const stats = fresh();
    const runIsolatedTask = isolated("## Research Findings\n- x (src/a.ts:1)");
    const { llm, research } = makeLLM(stats);
    await drain(runDebate(spec(), config({ runIsolatedTask, leaderNeedsResearch: true }), llm));
    expect(runIsolatedTask).toHaveBeenCalled();
    expect(research).not.toHaveBeenCalled();
    expect(stats.cost?.usd).toBeCloseTo(1.1, 8);
    expect(stats.cost?.byPhase.research_isolated).toMatchObject({ calls: 1 });
    expect(stats.cost?.cachedInputTokens).toBe(1_000_000);
  });

  it("the grounding-verify pass is billed too, under its own phase key", async () => {
    const stats = fresh();
    const runIsolatedTask = isolated("## Grounding Check\n- cache is write-through [CONFIRMED via src/a.ts:1]");
    const { llm } = makeLLM(stats);
    await drain(runDebate(spec(), config({ runIsolatedTask, researchSkipOverride: true }), llm));
    expect(runIsolatedTask).toHaveBeenCalledTimes(1);
    expect(stats.cost?.byPhase.grounding_verify).toMatchObject({ calls: 1 });
    expect(stats.cost?.usd).toBeCloseTo(1.1, 8);
  });

  it("the budget guard SEES that spend: after isolated research passes the budget, optional work is skipped", async () => {
    vi.stubEnv("MUONROI_COUNCIL_MAX_USD", "1");
    const stats = fresh();
    const runIsolatedTask = isolated("## Research Findings\n- x (src/a.ts:1)");
    const { llm, research } = makeLLM(stats, { needsResearch: true, researchQuery: "q" });
    const state = await drain(runDebate(spec(), config({ runIsolatedTask, leaderNeedsResearch: true }), llm));
    // Initial research ($1.10) is not optional work and ran; the mid-debate research was declined.
    expect(runIsolatedTask).toHaveBeenCalledTimes(1);
    expect(research).not.toHaveBeenCalled();
    expect(state.budgetStop?.skipped).toContain("mid_research");
    expect(state.budgetStop?.atUsd).toBeCloseTo(1.1, 8);
  });

  it("a result without usage adds nothing, and a mock llm without stats bills nothing", async () => {
    const stats = fresh();
    await drain(
      runDebate(
        spec(),
        config({ runIsolatedTask: isolated("## Research Findings\n- x", false), leaderNeedsResearch: true }),
        makeLLM(stats).llm,
      ),
    );
    expect(stats.cost).toBeUndefined();

    const untracked = fresh();
    await drain(
      runDebate(
        spec(),
        config({ runIsolatedTask: isolated("## Research Findings\n- x"), leaderNeedsResearch: true }),
        makeLLM(undefined).llm,
      ),
    );
    expect(untracked.cost).toBeUndefined();
  });
});
