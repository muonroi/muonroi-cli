/**
 * Characterization of the speaker-call helpers in debate.ts (openingWithRetry,
 * pickDebateFallbackModel, researchWithFallback / runResearchIsolated,
 * debateWithRetry) ahead of the council split
 * (docs/superpowers/plans/2026-12-19-council-split.md, Task 10). The private
 * helpers are driven through the real runDebate with a scripted CouncilLLM (as
 * in debate-fallback.test.ts). Current behaviour, not a spec.
 *
 * Model ids use a `zz-` prefix on purpose: no catalog row and no provider prefix,
 * so detectProviderForModel throws for them — except where a test maps one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const tierOf = vi.hoisted(() => new Map<string, string>());
vi.mock("../../models/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../models/registry.js")>();
  return {
    ...actual,
    getModelInfo: (id: string) =>
      tierOf.has(id) ? { id, provider: "deepseek", tier: tierOf.get(id), inputPrice: 1, outputPrice: 2 } : undefined,
  };
});

const interactions = vi.hoisted(() => [] as Array<{ runId: unknown; data: Record<string, unknown> }>);
vi.mock("../interaction-sink.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../interaction-sink.js")>();
  return {
    ...actual,
    logCouncilInteraction: (runId: unknown, _type: string, data: Record<string, unknown>) => {
      interactions.push({ runId, data });
    },
  };
});

import type { StreamChunk } from "../../types/index.js";
import { researchWithFallback, runDebate } from "../debate.js";
import type { ClarifiedSpec, CouncilConfig, CouncilLLM, CouncilParticipant, DebateState } from "../types.js";

const STOP_EVAL = JSON.stringify({
  allCriteriaMet: true,
  criteriaStatus: [],
  unresolvedPoints: [],
  needsResearch: false,
  shouldContinue: false,
  reason: "done",
});

function makeSpec(): ClarifiedSpec {
  return {
    problemStatement: "Decide X vs Y.",
    constraints: [],
    successCriteria: [],
    scope: "",
    rawQA: [],
  } as unknown as ClarifiedSpec;
}

function makeConfig(participants: CouncilParticipant[], extra: Record<string, unknown> = {}): CouncilConfig {
  return {
    topic: "X vs Y",
    conversationContext: "",
    leaderModelId: "zz-leader",
    participants,
    debatePlan: {
      intentSummary: "Pick one.",
      stances: participants.map((p) => p.stance),
      outputShape: { kind: "decision", sections: [{ key: "rec", heading: "Rec", shape: "list" }], guardrails: [] },
      plannedRounds: 1,
    },
    researchSkipOverride: true,
    runId: "run-debate-calls-char",
    ...extra,
  } as unknown as CouncilConfig;
}

const seat = (role: string, model: string) =>
  ({ role, model, position: "", stance: { name: role, lens: role } }) as unknown as CouncilParticipant;

async function drainDebate(gen: AsyncGenerator<StreamChunk, DebateState, unknown>) {
  const chunks: StreamChunk[] = [];
  let res = await gen.next();
  while (!res.done) {
    chunks.push(res.value);
    res = await gen.next();
  }
  return { chunks, state: res.value };
}

const text = (chunks: StreamChunk[]) => chunks.map((c) => String((c as { content?: unknown }).content ?? "")).join("");

afterEach(() => {
  vi.restoreAllMocks();
  tierOf.clear();
  interactions.length = 0;
});

describe("openingWithRetry (through runDebate)", () => {
  it("retries with 2s/6s backoff, records the last error, and logs a durable opening_failed row", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const realSetTimeout = globalThis.setTimeout;
    const backoffs: number[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...a: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (typeof ms === "number" && ms >= 2000 && ms <= 6750) {
        backoffs.push(ms);
        return realSetTimeout(fn, 0, ...rest);
      }
      return realSetTimeout(fn, ms, ...rest);
    }) as unknown as typeof setTimeout);

    const openingCalls = new Map<string, number>();
    const llm = {
      generate: async (model: string, system: string) => {
        if (system.includes("evaluating whether")) return STOP_EVAL;
        const n = (openingCalls.get(model) ?? 0) + 1;
        openingCalls.set(model, n);
        if (model === "zz-bad") {
          if (n === 2) throw new Error("socket hang up");
          return "   ";
        }
        return n === 1 ? "" : "A solid opening statement.";
      },
      debate: async () => ({ text: "turn", toolCalls: [] }),
      research: async () => "",
    } as unknown as CouncilLLM;

    const { chunks, state } = await drainDebate(
      runDebate(makeSpec(), makeConfig([seat("architect", "zz-bad"), seat("qa", "zz-good")]), llm),
    );

    expect(openingCalls.get("zz-bad")).toBe(3);
    expect(openingCalls.get("zz-good")).toBe(2);
    expect(backoffs.sort((a, b) => a - b)).toEqual([2000, 2000, 6000]);
    expect(state.openingFailures).toEqual([{ model: "zz-bad", role: "architect", error: "empty completion" }]);
    const failedMsg = chunks.find(
      (c) =>
        c.type === "council_message" &&
        (c as { councilMessage?: { text?: string } }).councilMessage?.text === "[Error: empty completion]",
    ) as { councilMessage: { attempts?: number; failureReason?: string } } | undefined;
    expect(failedMsg?.councilMessage.attempts).toBe(3);
    const okMsg = chunks.find(
      (c) =>
        c.type === "council_message" &&
        (c as { councilMessage?: { text?: string } }).councilMessage?.text === "A solid opening statement.",
    ) as { councilMessage: { attempts?: number } } | undefined;
    expect(okMsg?.councilMessage.attempts).toBe(2);
    expect(interactions).toEqual([
      {
        runId: "run-debate-calls-char",
        data: { eventSubtype: "opening_failed", data: { model: "zz-bad", attempts: 3, error: "empty completion" } },
      },
    ]);
    expect(text(chunks)).toContain("Not enough successful openings for discussion.");
  });
});

describe("debateWithRetry (through runDebate)", () => {
  function llmWith(debate: CouncilLLM["debate"]): CouncilLLM {
    return {
      generate: async (_m: string, system: string) =>
        system.includes("evaluating whether") ? STOP_EVAL : "An opening statement.",
      debate,
      research: async () => "",
    } as unknown as CouncilLLM;
  }

  it("trips the tool breaker after two empty tool-enabled turns and retries tool-free", async () => {
    tierOf.set("zz-tool", "fast");
    const calls: Array<{ model: string; tools: boolean | undefined }> = [];
    const llm = llmWith((async (model, _s, _p, _sig, _trace, options) => {
      calls.push({ model, tools: options?.enableVerificationTools });
      return options?.enableVerificationTools
        ? { text: "", toolCalls: [] }
        : { text: `${model} says hi`, toolCalls: [] };
    }) as CouncilLLM["debate"]);
    const config = makeConfig([seat("architect", "zz-tool"), seat("qa", "zz-tool")], {
      debatePlan: {
        intentSummary: "Pick one.",
        stances: [
          { name: "architect", lens: "a" },
          { name: "qa", lens: "q" },
        ],
        outputShape: { kind: "decision", sections: [{ key: "rec", heading: "Rec", shape: "list" }], guardrails: [] },
        plannedRounds: 1,
      },
    });
    const { chunks } = await drainDebate(runDebate(makeSpec(), config, llm));
    // Round 1: speaker a — tools (empty, streak 1), retry tool-free; speaker b — same
    // model: tools (empty, streak 2 → disabled), retry tool-free.
    expect(calls).toEqual([
      { model: "zz-tool", tools: true },
      { model: "zz-tool", tools: false },
      { model: "zz-tool", tools: true },
      { model: "zz-tool", tools: false },
    ]);
    const msgs = chunks.filter((c) => {
      const m = (c as { councilMessage?: { round?: number; kind?: string } }).councilMessage;
      return c.type === "council_message" && m?.round === 1 && m.kind === "debate";
    });
    expect(msgs.map((m) => (m as { councilMessage: { attempts?: number } }).councilMessage.attempts)).toEqual([2, 2]);
    expect(text(chunks)).toContain("[recovered on retry]");
  });

  it("skips the speaker with all three reasons when the retry is empty and the cross-provider fallback throws", async () => {
    tierOf.set("zz-fb", "balanced");
    const calls: string[] = [];
    const llm = llmWith((async (model: string) => {
      calls.push(model);
      if (model === "deepseek-fallback") throw new Error("fallback down");
      if (model === "zz-dead") {
        if (calls.filter((m) => m === "zz-dead").length === 1) throw new Error("first boom");
        return { text: "  ", toolCalls: [{ toolName: "grep" }] };
      }
      return { text: "healthy turn", toolCalls: [] };
    }) as unknown as CouncilLLM["debate"]);
    const config = makeConfig([seat("architect", "zz-dead"), seat("qa", "deepseek-fallback")], {
      leaderModelId: "deepseek-fallback",
    });
    const { chunks } = await drainDebate(runDebate(makeSpec(), config, llm));
    expect(calls.slice(0, 3)).toEqual(["zz-dead", "zz-dead", "deepseek-fallback"]);
    const all = text(chunks);
    expect(all).toContain(
      "skipped: all 3 attempts failed — initial: first boom; retry: provider returned empty completion; " +
        "fallback deepseek-fallback: fallback down",
    );
    const traces = chunks
      .filter((c) => c.type === "council_status")
      .map((c) => String((c as { content?: unknown }).content ?? ""));
    expect(traces).toContain("[debate] fallback deepseek-fallback for zz-dead also failed: fallback down");
  });

  it("bills the opening and the debate turn into the panel ledger under the speaker's role", async () => {
    tierOf.set("zz-priced", "premium");
    const usage = { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 };
    const llm = {
      generate: async (_m: string, system: string, _p: string, _max?: number, onUsage?: (u: typeof usage) => void) => {
        if (system.includes("evaluating whether")) return STOP_EVAL;
        onUsage?.(usage);
        return "An opening statement.";
      },
      debate: (async (_m, _s, _p, _sig, _trace, _opts, onUsage) => {
        onUsage?.(usage);
        return { text: "priced turn", toolCalls: [] };
      }) as CouncilLLM["debate"],
      research: async () => "",
    } as unknown as CouncilLLM;
    const { state } = await drainDebate(
      runDebate(makeSpec(), makeConfig([seat("architect", "zz-priced"), seat("qa", "zz-priced")]), llm),
    );
    // inputPrice 1 per 1M tokens: $1 for the opening + $1 for the one round-1 turn.
    const architect = (state.panelLedger ?? []).find((e) => e.role === "architect");
    expect(architect?.usd).toBe(2);
  });
});

describe("researchWithFallback", () => {
  const MARK = "[Research failed: upstream]";

  it("falls back to in-process research when the isolated sub-agent throws", async () => {
    const traces: string[] = [];
    const research = vi.fn(async () => "in-process findings");
    const out = await researchWithFallback(
      { research } as unknown as CouncilLLM,
      "zz-r",
      "topic",
      "ctx",
      undefined,
      (t) => traces.push(t),
      {},
      [],
      async () => {
        throw new Error("isolated boom");
      },
    );
    expect(out).toBe("in-process findings");
    expect(traces).toContain("[research] isolated sub-agent threw: isolated boom");
    expect(traces).toContain("[research] isolated sub-agent unavailable — falling back to in-process research");
  });

  it("returns the primary marker when no pooled model resolves to a different provider", async () => {
    const research = vi.fn(async () => MARK);
    const out = await researchWithFallback(
      { research } as unknown as CouncilLLM,
      "zz-primary",
      "topic",
      "ctx",
      undefined,
      () => {},
      {},
      ["zz-primary", "zz-other"],
    );
    expect(out).toBe(MARK);
    expect(research).toHaveBeenCalledTimes(1);
  });

  it("returns the primary marker when the fallback also fails or throws", async () => {
    const traces: string[] = [];
    const markerTwice = vi.fn(async (_model: string) => MARK);
    expect(
      await researchWithFallback(
        { research: markerTwice } as unknown as CouncilLLM,
        "zz-primary",
        "topic",
        "ctx",
        undefined,
        (t) => traces.push(t),
        {},
        ["deepseek-x"],
      ),
    ).toBe(MARK);
    expect(markerTwice.mock.calls.map((c) => c[0])).toEqual(["zz-primary", "deepseek-x"]);

    const throwsSecond = vi.fn(async (model: string) => {
      if (model === "deepseek-x") throw new Error("fb boom");
      return MARK;
    });
    expect(
      await researchWithFallback(
        { research: throwsSecond } as unknown as CouncilLLM,
        "zz-primary",
        "topic",
        "ctx",
        undefined,
        (t) => traces.push(t),
        {},
        ["deepseek-x"],
      ),
    ).toBe(MARK);
    expect(traces).toContain("[research] fallback deepseek-x also failed: fb boom");
  });
});
