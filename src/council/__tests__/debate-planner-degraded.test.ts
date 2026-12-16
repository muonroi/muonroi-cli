/**
 * F3 — the debate planner reports when the debate runs on FALLBACK_PLAN.
 *
 * Council probes 1/2: plan_debate failed and the debate ran on
 * "(planner unavailable — using generic stances)" with nothing marking the run
 * as degraded. planDebate keeps returning the fallback plan (unchanged
 * behaviour) and now also hands a `plan_debate` entry to the caller's sink.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CouncilDegradedStep } from "../types.js";

const SPEC = { problemStatement: "test", constraints: [], successCriteria: [], scope: "test", rawQA: [] };
const VALID_PLAN = {
  intentSummary: "Test intent",
  stances: [
    { name: "Analyst", lens: "Analyse the problem" },
    { name: "Critic", lens: "Challenge assumptions" },
  ],
  outputShape: {
    kind: "decision",
    sections: [{ key: "result", heading: "Result", prompt: "findings", shape: "text" as const }],
    guardrails: [],
  },
};

function mockCommon(generateObject: ReturnType<typeof vi.fn>, retry: () => AsyncGenerator<unknown, string>) {
  vi.doMock("ai", () => ({ generateObject, generateText: vi.fn() }));
  vi.doMock("../../providers/runtime.js", () => ({
    detectProviderForModel: vi.fn().mockReturnValue("openai"),
    resolveModelRuntime: vi.fn().mockReturnValue({ model: {}, providerOptions: undefined }),
  }));
  vi.doMock("../prompts.js", () => ({
    buildDebatePlanPrompt: vi.fn().mockReturnValue({ system: "sys", prompt: "prompt" }),
  }));
  vi.doMock("../llm.js", () => ({
    ensureCouncilFactory: vi.fn().mockResolvedValue(undefined),
    tracedGenerate: vi.fn().mockImplementation(retry),
  }));
}

async function plan(): Promise<{ stances: string[]; degraded: CouncilDegradedStep[] }> {
  const { planDebate } = await import("../debate-planner.js");
  const degraded: CouncilDegradedStep[] = [];
  const gen = planDebate(
    SPEC,
    "leader-model",
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (step) => degraded.push(step),
  );
  let r = await gen.next();
  while (!r.done) r = await gen.next();
  return { stances: r.value.stances.map((s) => s.name), degraded };
}

describe("F3 — planDebate degraded reporting", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("reports plan_debate with the retry's reason when both attempts throw", async () => {
    mockCommon(
      vi.fn().mockRejectedValue(new Error("structured call failed")),
      // biome-ignore lint/correctness/useYield: mocks a generator that fails before its first chunk
      async function* () {
        throw new Error("Incorrect API key provided: oauth");
      },
    );
    const { stances, degraded } = await plan();
    expect(stances).toEqual(["Primary Analyst", "Critical Reviewer"]);
    expect(degraded).toEqual([
      { phase: "plan_debate", reason: expect.stringContaining("Incorrect API key"), severity: "degraded" },
    ]);
  });

  it("reports plan_debate when the retry answers with no usable plan", async () => {
    mockCommon(
      vi.fn().mockRejectedValue(new Error("structured call failed")),
      // biome-ignore lint/correctness/useYield: mock returns immediately
      async function* () {
        return "not json at all";
      },
    );
    const { stances, degraded } = await plan();
    expect(stances).toEqual(["Primary Analyst", "Critical Reviewer"]);
    expect(degraded).toHaveLength(1);
    expect(degraded[0]!.phase).toBe("plan_debate");
    expect(degraded[0]!.reason).toContain("structured call failed");
  });

  it("reports nothing when the leader plans the debate", async () => {
    mockCommon(
      vi.fn().mockResolvedValue({ object: VALID_PLAN }),
      // biome-ignore lint/correctness/useYield: never called on the happy path
      async function* () {
        return "";
      },
    );
    const { stances, degraded } = await plan();
    expect(stances).toContain("Analyst");
    expect(degraded).toEqual([]);
  });
});
