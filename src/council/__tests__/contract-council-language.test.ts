/**
 * R35 (R1 fix round 1, item F) — a contract council (caller-owned output format:
 * detached / returnOnly advice, plan review) gets a FIXED output language:
 * the councilLanguage setting when the user set one, else the language the
 * caller passed explicitly, else English. Never inferred from a machine-built
 * topic. Probe 5 flipped a plan-review verdict to Vietnamese through
 * debatePlan.intentSummary ("in the user's language") while probes 3/4/6 were
 * English for the same job — the contract rule said "Use the user's language
 * from the Problem Statement" and the model inferred it.
 *
 * Mock layout mirrors council-grounding-verify-trace.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

let councilLanguage = "auto";

vi.mock("../../storage/index", () => ({
  appendSystemMessage: vi.fn(),
  appendMessages: vi.fn(),
  loadTranscript: vi.fn().mockReturnValue([]),
  logInteraction: vi.fn(),
}));
vi.mock("../../ee/council-bridge.js", () => ({
  queryExperience: vi.fn().mockResolvedValue({ warnings: [] }),
}));
vi.mock("../../ee/intercept.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../ee/intercept.js")>();
  return { ...actual, getDefaultEEClient: () => ({ recall: async () => null }) };
});
vi.mock("../../ee/judge.js", () => ({
  judgeCouncilOutcome: vi.fn().mockResolvedValue({ confidence: 0.8, reason: "test" }),
}));
vi.mock("../../ee/phase-outcome.js", () => ({ recordCouncilOutcome: vi.fn() }));
vi.mock("../../pil/pipeline.js", () => ({
  runPipeline: vi.fn().mockResolvedValue({
    taskType: "research",
    domain: "backend",
    outputStyle: "balanced",
    grayAreas: [],
  }),
}));
vi.mock("../leader.js", () => ({
  resolveLeaderModelDetailed: vi.fn().mockResolvedValue({ modelId: "mock-leader", promotedFrom: null }),
  resolveParticipants: vi.fn(async () => [
    { role: "implement", model: "mock-bal", position: "" },
    { role: "verify", model: "mock-fast", position: "" },
  ]),
  buildCouncilCandidatePool: vi.fn().mockResolvedValue([
    { model: "mock-bal", tier: "balanced", provider: "p1", description: "balanced" },
    { model: "mock-fast", tier: "fast", provider: "p2", description: "fast" },
  ]),
  pickCouncilTaskModel: vi.fn((_task: string, leader: string) => leader),
}));
vi.mock("../debate-planner.js", () => ({
  // biome-ignore lint/correctness/useYield: mock returns immediately; consumer drains via .next()
  planDebate: vi.fn().mockImplementation(async function* () {
    return {
      // The leader writes this "in the user's language" — the probe-5 vector.
      intentSummary: "Đánh giá kế hoạch",
      stances: [
        { name: "Analyst", lens: "Analyze carefully" },
        { name: "Critic", lens: "Challenge assumptions" },
      ],
      outputShape: {
        kind: "evaluation",
        sections: [{ key: "findings", heading: "Findings", prompt: "List key findings", shape: "list" }],
        guardrails: [],
      },
      plannedRounds: 1,
    };
  }),
}));
vi.mock("../context.js", () => ({
  buildCouncilContext: vi.fn().mockReturnValue("mock context"),
  buildProjectSnapshot: vi.fn().mockResolvedValue({ snapshot: "", isEmpty: true }),
}));
vi.mock("../../utils/settings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/settings.js")>();
  return {
    ...actual,
    getCouncilLanguage: vi.fn(() => councilLanguage),
    isCouncilMultiProviderPreferred: vi.fn().mockReturnValue(false),
    getCouncilExperienceMode: vi.fn().mockReturnValue("off"),
    getRoleModels: vi.fn(() => ({})),
    loadMcpServers: vi.fn().mockReturnValue([]),
    loadUserSettings: vi.fn().mockReturnValue({
      apiKey: undefined,
      defaultModel: "mock-model",
      providers: {},
      roleModels: {},
    }),
  };
});

const { resolveContractCouncilLanguage } = await import("../contract-language.js");
const { buildSynthesisLanguageRule } = await import("../prompts.js");

async function runContract(opts: { contract?: string; outputLanguage?: string; languagePolicy?: "fixed" }) {
  const systems: string[] = [];
  const llm = {
    generate: vi.fn(async (_model: string, system: string) => {
      systems.push(system);
      if (system.includes("deciding whether a codebase research phase is needed")) {
        return JSON.stringify({ needsResearch: false, reason: "strategy" });
      }
      return '```json\n{"verdict":"revise"}\n```';
    }),
    research: vi.fn().mockResolvedValue("## Findings\n- none"),
    debate: vi.fn().mockResolvedValue({ text: "Position text", toolCalls: [] }),
  };
  const { runCouncil } = await import("../index.js");
  const gen = runCouncil(
    "Review PLAN.md for the cost-control branch",
    "mock-model",
    [],
    undefined,
    llm,
    vi.fn(async () => "save_exit"),
    vi.fn(async () => true),
    async function* () {
      yield { type: "done" };
    },
    {
      skipClarification: true,
      suppressPreDebateCards: true,
      suppressPostDebate: true,
      ...(opts.contract ? { synthesisOutputContract: opts.contract } : {}),
      ...(opts.outputLanguage ? { outputLanguage: opts.outputLanguage } : {}),
      ...(opts.languagePolicy ? { languagePolicy: opts.languagePolicy } : {}),
    },
  );
  for (let step = await gen.next(); !step.done; step = await gen.next()) {
    // drain
  }
  return {
    synthesis: systems.find((s) => s.includes("Caller-required final output") || s.includes("synthesizing")) ?? "",
    opening: systems.find((s) => s.includes("you own that chair")) ?? "",
  };
}

const CONTRACT = "Emit ONE fenced json block with a verdict.";

describe("resolveContractCouncilLanguage", () => {
  it("setting wins, then the caller's language, then English; never auto", () => {
    expect(resolveContractCouncilLanguage("vietnamese", "japanese")).toBe("vietnamese");
    expect(resolveContractCouncilLanguage("english", "japanese")).toBe("english");
    expect(resolveContractCouncilLanguage("auto", "japanese")).toBe("japanese");
    expect(resolveContractCouncilLanguage("auto", undefined)).toBe("english");
    expect(resolveContractCouncilLanguage("auto", "  auto ")).toBe("english");
    expect(resolveContractCouncilLanguage("auto", "")).toBe("english");
  });
});

describe("buildSynthesisLanguageRule — caller-owned format", () => {
  it("a fixed English names English instead of inferring from the Problem Statement", () => {
    const rule = buildSynthesisLanguageRule("english", true);
    expect(rule).toContain("Use English for free-text prose.");
    expect(rule).not.toContain("Problem Statement");
  });

  it("a pinned locale is used as before", () => {
    expect(buildSynthesisLanguageRule("vietnamese", true)).toContain("Use vietnamese for free-text prose.");
  });
});

describe("runCouncil — contract councils get a fixed output language", () => {
  beforeEach(() => {
    councilLanguage = "auto";
  });

  it("auto setting, no caller language → English everywhere, no inference", async () => {
    const { synthesis, opening } = await runContract({ contract: CONTRACT, languagePolicy: "fixed" });
    expect(synthesis).toContain("Use English for free-text prose.");
    expect(synthesis).not.toContain("the user's language from the Problem Statement");
    expect(opening).toContain("Write your ENTIRE response in English.");
  });

  it("auto setting + caller language → the caller's language", async () => {
    const { synthesis, opening } = await runContract({ contract: CONTRACT, outputLanguage: "japanese" });
    expect(synthesis).toContain("Use japanese for free-text prose.");
    expect(opening).toContain("Write your ENTIRE response in japanese.");
  });

  it("a set councilLanguage wins over the caller's language", async () => {
    councilLanguage = "vietnamese";
    const { synthesis } = await runContract({ contract: CONTRACT, outputLanguage: "japanese" });
    expect(synthesis).toContain("Use vietnamese for free-text prose.");
  });

  // Fix round 2 (N1): a TUI Agent is an orchestrator, so /council and
  // convene_council go through startCouncil, which always sets a default
  // outputContract. Those are user-requested councils: no language policy, so
  // they keep "auto" exactly as before R35.
  it("a contract council WITHOUT a language policy (user /council, convene_council) stays auto", async () => {
    const { synthesis, opening } = await runContract({ contract: CONTRACT });
    expect(opening).toContain("SAME language the user used");
    expect(synthesis).toContain("the user's language from the Problem Statement");
    expect(synthesis).not.toContain("Use English for free-text prose.");
  });

  it("a non-contract council keeps the setting (auto) unchanged", async () => {
    const { opening } = await runContract({});
    expect(opening).toContain("SAME language the user used");
  });
});
