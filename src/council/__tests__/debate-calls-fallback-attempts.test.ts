/**
 * debateWithRetry's cross-provider fallback is a third, separately billed call.
 * When it fails, the turn must report three attempts and name the fallback's
 * error — before this, it reported `attempts: 2` / "both attempts failed" and the
 * fallback error survived only in a trace line.
 *
 * `zz-` ids have no catalog row and no provider prefix (detectProviderForModel
 * throws for them); `deepseek-fallback` resolves to a provider by prefix, so it
 * is the only eligible fallback.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger.js";
import { makeToolBudget } from "../debate-budget.js";
import { debateWithRetry } from "../debate-calls.js";
import type { CouncilLLM } from "../types.js";

function llmWith(debate: (model: string) => Promise<{ text: string; toolCalls: [] }>): CouncilLLM {
  return {
    generate: async () => "",
    debate: async (model: string) => debate(model),
    research: async () => "",
  } as unknown as CouncilLLM;
}

afterEach(() => {
  vi.restoreAllMocks();
});

const run = (llm: CouncilLLM, pool: string[], traces: string[] = []) =>
  debateWithRetry(llm, "zz-dead", "sys", "prompt", undefined, (t) => traces.push(t), makeToolBudget(), pool);

describe("debateWithRetry — failed cross-provider fallback", () => {
  it("counts a throwing fallback as the third attempt and names its error", async () => {
    const calls: string[] = [];
    const r = await run(
      llmWith(async (model) => {
        calls.push(model);
        if (model === "deepseek-fallback") throw new Error("fallback down");
        throw new Error(calls.length === 1 ? "first boom" : "second boom");
      }),
      ["deepseek-fallback"],
    );
    expect(calls).toEqual(["zz-dead", "zz-dead", "deepseek-fallback"]);
    expect(r.text).toBe("");
    expect(r.attempts).toBe(3);
    expect(r.failureReason).toBe(
      "all 3 attempts failed — initial: first boom; retry: second boom; fallback deepseek-fallback: fallback down",
    );
  });

  it("counts an empty fallback completion as the third attempt", async () => {
    const r = await run(
      llmWith(async () => ({ text: "  ", toolCalls: [] })),
      ["deepseek-fallback"],
    );
    expect(r.attempts).toBe(3);
    expect(r.failureReason).toBe(
      "all 3 attempts failed — initial: empty completion; retry: provider returned empty completion; " +
        "fallback deepseek-fallback: provider returned empty completion",
    );
  });

  it("keeps the two-attempt report when no fallback model is eligible", async () => {
    const r = await run(
      llmWith(async () => ({ text: "", toolCalls: [] })),
      ["zz-other"],
    );
    expect(r.attempts).toBe(2);
    expect(r.failureReason).toBe(
      "both attempts failed — initial: empty completion; retry: provider returned empty completion",
    );
  });

  it("logs (debug) the unresolvable providers it skips instead of swallowing them", async () => {
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
    await run(
      llmWith(async () => ({ text: "", toolCalls: [] })),
      ["zz-other"],
    );
    const messages = debug.mock.calls.map((c) => [c[1], (c[2] as { model?: string } | undefined)?.model]);
    expect(messages).toContainEqual(["[council] debate fallback: failed model's provider unresolvable", "zz-dead"]);
    expect(messages).toContainEqual([
      "[council] debate fallback: candidate provider unresolvable, skipped",
      "zz-other",
    ]);
  });
});
