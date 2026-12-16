/**
 * CQ-10 / F9: debate-planner uses the council LLM's STREAMING structured output
 * (`llm.generateStructured`) with a one-retry fallback.
 *
 * Tests that planDebate:
 * 1. Calls llm.generateStructured on the first attempt (never a non-stream generateObject)
 * 2. Retries once via tracedGenerate when the structured attempt fails or is unavailable
 * 3. Returns FALLBACK_PLAN after both attempts fail
 * 4. Sends a schema the OpenAI strict json_schema format accepts
 */
import { zodSchema } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

const FALLBACK_STANCES = ["Primary Analyst", "Critical Reviewer"];

const SPEC = {
  problemStatement: "test",
  constraints: [],
  successCriteria: [],
  scope: "test",
  rawQA: [],
};

const VALID_OBJECT = {
  intentSummary: "Test intent",
  stances: [
    { name: "Analyst", lens: "Analyse the problem", focus: null },
    { name: "Critic", lens: "Challenge assumptions", focus: "risks" },
  ],
  outputShape: {
    kind: "decision",
    sections: [{ key: "result", heading: "Result", prompt: "findings", shape: "text" as const }],
    guardrails: [],
  },
  plannedRounds: null,
};

function mockPromptDeps(prompt = "prompt") {
  vi.doMock("../prompts.js", () => ({
    buildDebatePlanPrompt: vi.fn().mockReturnValue({ system: "sys", prompt }),
  }));
}

async function run(llm: unknown, leader = "gpt-4o") {
  const { planDebate } = await import("../debate-planner.js");
  const gen = planDebate(SPEC, leader, llm as never);
  let result = await gen.next();
  while (!result.done) {
    result = await gen.next();
  }
  return result.value;
}

describe("CQ-10: planDebate uses streaming structured output as first attempt", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("calls llm.generateStructured (not generateText) on first attempt", async () => {
    mockPromptDeps();
    const generateStructured = vi.fn().mockResolvedValue(VALID_OBJECT);
    const plan = await run({ generateStructured });

    expect(generateStructured).toHaveBeenCalledOnce();
    const [modelId, system, prompt, schema, signal] = generateStructured.mock.calls[0]!;
    expect(modelId).toBe("gpt-4o");
    expect(system).toBe("sys");
    expect(prompt).toBe("prompt");
    expect(schema).toBeDefined();
    // The deadline/abort signal rides along so Esc and the stall deadline still cancel it.
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(plan.stances.length).toBeGreaterThanOrEqual(2);
    expect(plan.intentSummary).toBe("Test intent");
  });

  it("retries once with schema error feedback when the structured attempt fails", async () => {
    const generateStructured = vi.fn().mockRejectedValue(new Error("Schema validation failed: missing stances"));

    // Capture what prompt the retry uses
    let capturedRetryPrompt: string | undefined;

    mockPromptDeps("original-prompt");
    // Mock tracedGenerate to return valid JSON on retry
    vi.doMock("../llm.js", () => ({
      tracedGenerate: vi.fn().mockImplementation(async function* (_llm: unknown, opts: { prompt: string }) {
        capturedRetryPrompt = opts.prompt;
        yield { type: "content", content: "" };
        return JSON.stringify({
          intentSummary: "Retry intent",
          stances: [
            { name: "Analyst", lens: "Analyse" },
            { name: "Critic", lens: "Challenge" },
          ],
          outputShape: {
            kind: "decision",
            sections: [{ key: "r", heading: "Result", prompt: "r", shape: "text" }],
            guardrails: [],
          },
        });
      }),
    }));

    const plan = await run({ generateStructured });

    expect(generateStructured).toHaveBeenCalledOnce();
    // Retry prompt must contain schema error feedback
    expect(capturedRetryPrompt).toContain("Schema validation failed");
    // Should return the retry-parsed plan
    expect(plan.intentSummary).toBe("Retry intent");
  });

  it("goes straight to the retry (no direct provider call) when the llm has no structured support", async () => {
    mockPromptDeps();
    let retryCalls = 0;
    vi.doMock("../llm.js", () => ({
      tracedGenerate: vi.fn().mockImplementation(async function* () {
        retryCalls++;
        yield { type: "content", content: "" };
        return JSON.stringify(VALID_OBJECT);
      }),
    }));

    const plan = await run({});

    expect(retryCalls).toBe(1);
    expect(plan.intentSummary).toBe("Test intent");
  });

  it("returns FALLBACK_PLAN after both the structured attempt and retry fail", async () => {
    mockPromptDeps();
    // tracedGenerate also fails
    vi.doMock("../llm.js", () => ({
      // biome-ignore lint/correctness/useYield: mocks a generator that fails before its first chunk
      tracedGenerate: vi.fn().mockImplementation(async function* () {
        throw new Error("Retry also failed");
      }),
    }));

    const plan = await run({ generateStructured: vi.fn().mockRejectedValue(new Error("API error")) });

    // Must be FALLBACK_PLAN — check by known stance names
    expect(plan.stances.map((s: { name: string }) => s.name)).toEqual(FALLBACK_STANCES);
  });

  it("schema error text is sliced to 200 chars in retry prompt (T-15-07 threat mitigation)", async () => {
    const longError = "x".repeat(500);
    mockPromptDeps();

    let capturedPrompt = "";
    vi.doMock("../llm.js", () => ({
      // biome-ignore lint/correctness/useYield: mocks a generator that fails before its first chunk
      tracedGenerate: vi.fn().mockImplementation(async function* (_llm: unknown, opts: { prompt: string }) {
        capturedPrompt = opts.prompt;
        throw new Error("retry fail");
      }),
    }));

    await run({ generateStructured: vi.fn().mockRejectedValue(new Error(longError)) });

    // The injected error feedback must not exceed 200 chars (T-15-07)
    // Simple check: the injected error segment is <= 200 chars
    const match = capturedPrompt.match(/Schema validation failed: (.{1,220})/);
    expect(match).toBeTruthy();
    const injected = match![1].split(".")[0]; // up to first period
    expect(injected.length).toBeLessThanOrEqual(205); // small buffer for "." suffix
  });
});

describe("F9: the planner schema is OpenAI strict json_schema compatible", () => {
  /**
   * Captured on the codex backend once the call streamed: HTTP 400
   * invalid_json_schema "'required' is required to be supplied and to be an
   * array including every key in properties. Missing 'focus'." Every object in
   * the schema the provider receives must therefore list ALL its properties as
   * required and close additionalProperties.
   */
  it("every object lists all of its properties as required", async () => {
    vi.resetModules();
    const { __testDebatePlanSchema } = await import("../debate-planner.js");
    const json = (await zodSchema(__testDebatePlanSchema).jsonSchema) as Record<string, unknown>;

    const offenders: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (!node || typeof node !== "object") return;
      const n = node as Record<string, unknown>;
      const props = n.properties as Record<string, unknown> | undefined;
      if (props) {
        const required = new Set((n.required as string[] | undefined) ?? []);
        for (const key of Object.keys(props)) {
          if (!required.has(key)) offenders.push(`${path}.${key}`);
        }
        for (const [key, child] of Object.entries(props)) walk(child, `${path}.${key}`);
      }
      if (n.items) walk(n.items, `${path}[]`);
    };
    walk(json, "$");

    expect(offenders).toEqual([]);
  });
});
