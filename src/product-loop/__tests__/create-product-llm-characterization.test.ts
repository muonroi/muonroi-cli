/**
 * create-product-llm-characterization.test.ts — pins the CURRENT behaviour of
 * `createProductLlm` and `detectRoleFromSystem` before they move out of
 * sprint-runner.ts (P1 split, Task 1). Coverage at 2a861175 left these paths
 * unexercised: the customer/moderator role tags, the onUsage side-channel that
 * replaces the chars/4 estimate in `generate` and `research`, and `debate`'s
 * plain delegation. Each test asserts the exact ledger entry the wrapper
 * writes (via `appendProductLedger`), so a move that changes any of it fails.
 */

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestModels } from "../../__test-helpers__/catalog-fixtures.js";
import type { CouncilLLM } from "../../council/types.js";
import { loadCatalog } from "../../models/registry.js";
import { detectProviderForModel } from "../../providers/runtime.js";
import * as productLedger from "../../usage/product-ledger.js";
import { createProductLlm, detectRoleFromSystem } from "../sprint-runner.js";

describe("detectRoleFromSystem — role tags not pinned elsewhere", () => {
  it("tags the customer persona", () => {
    expect(detectRoleFromSystem("You are the Customer reviewing the increment.")).toBe("customer");
  });

  it("tags the debate moderator", () => {
    expect(detectRoleFromSystem("You are the debate moderator for this round.")).toBe("moderator");
  });

  it("detects the customer role only at the start of the prompt", () => {
    // "customer" later in the text is not the customer role.
    expect(detectRoleFromSystem("Act for the customer. You are the customer.")).toBeUndefined();
    expect(detectRoleFromSystem("YOU ARE THE PRODUCT OWNER.")).toBe("po");
  });

  it("returns undefined for an unrecognised prompt", () => {
    expect(detectRoleFromSystem("Summarise the diff.")).toBeUndefined();
  });
});

describe("createProductLlm — metering and delegation", () => {
  let home: string;
  let model: string;
  const savedHome = process.env.MUONROI_CLI_HOME;

  beforeAll(async () => {
    await loadCatalog();
    model = getTestModels().balanced;
  });

  beforeEach(async () => {
    home = path.join(os.tmpdir(), `product-llm-char-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(home, { recursive: true });
    process.env.MUONROI_CLI_HOME = home;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.MUONROI_CLI_HOME;
    else process.env.MUONROI_CLI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("generate: provider-reported usage replaces the chars/4 estimate in the ledger entry", async () => {
    const appended = vi.spyOn(productLedger, "appendProductLedger").mockResolvedValue(undefined);
    const onDiagnostics = vi.fn();
    const generate = vi.fn(async (...args: Parameters<CouncilLLM["generate"]>) => {
      args[4]?.({ inputTokens: 1234, outputTokens: 56, cachedInputTokens: 7 });
      return "planned";
    });
    const base = { generate, research: vi.fn(), debate: vi.fn() } as unknown as CouncilLLM;
    const llm = createProductLlm(base, "run-gen-usage");

    const system = "You are the customer judging the demo.";
    const prompt = "p".repeat(40);
    await expect(llm.generate(model, system, prompt, 512, undefined, undefined, onDiagnostics)).resolves.toBe(
      "planned",
    );

    expect(generate).toHaveBeenCalledTimes(1);
    const call = generate.mock.calls[0];
    expect(call?.slice(0, 4)).toEqual([model, system, prompt, 512]);
    expect(typeof call?.[4]).toBe("function");
    expect(call?.[5]).toBeUndefined();
    expect(call?.[6]).toBe(onDiagnostics);

    expect(appended).toHaveBeenCalledTimes(1);
    const [runId, entry] = appended.mock.calls[0] ?? [];
    expect(runId).toBe("run-gen-usage");
    expect(entry).toMatchObject({
      productRunId: "run-gen-usage",
      reservationId: "unreserved",
      model,
      provider: detectProviderForModel(model),
      estInputTokens: Math.ceil((system.length + prompt.length) / 4),
      actualInputTokens: 1234,
      actualOutputTokens: 56,
      callsite: "sprint.generate",
      role: "customer",
      systemChars: system.length,
      promptChars: prompt.length,
      cachedInputTokens: 7,
    });
    expect(typeof entry?.durationMs).toBe("number");
  });

  it("generate: zero-token usage falls back to the estimates (min 1 output token)", async () => {
    const appended = vi.spyOn(productLedger, "appendProductLedger").mockResolvedValue(undefined);
    const generate = vi.fn(async (...args: Parameters<CouncilLLM["generate"]>) => {
      args[4]?.({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
      return "";
    });
    const base = { generate, research: vi.fn(), debate: vi.fn() } as unknown as CouncilLLM;
    const llm = createProductLlm(base, "run-gen-zero");

    const system = "You are the debate moderator.";
    const prompt = "q".repeat(17);
    await expect(llm.generate(model, system, prompt)).resolves.toBe("");

    const entry = appended.mock.calls[0]?.[1];
    const estIn = Math.ceil((system.length + prompt.length) / 4);
    expect(entry).toMatchObject({
      estInputTokens: estIn,
      actualInputTokens: estIn,
      actualOutputTokens: 1,
      role: "moderator",
      cachedInputTokens: 0,
    });
  });

  it("research: forwards onUsage as the 7th argument and records reported usage as researcher", async () => {
    const appended = vi.spyOn(productLedger, "appendProductLedger").mockResolvedValue(undefined);
    const research = vi.fn(async (...args: Parameters<CouncilLLM["research"]>) => {
      args[6]?.({ inputTokens: 900, outputTokens: 80, cachedInputTokens: 30 });
      return "researched";
    });
    const base = { generate: vi.fn(), research, debate: vi.fn() } as unknown as CouncilLLM;
    const llm = createProductLlm(base, "run-research-usage");

    const ac = new AbortController();
    const topic = "t".repeat(21);
    const context = "c".repeat(11);
    await expect(llm.research(model, topic, context, ac.signal)).resolves.toBe("researched");

    expect(research).toHaveBeenCalledTimes(1);
    const call = research.mock.calls[0];
    expect(call?.slice(0, 6)).toEqual([model, topic, context, ac.signal, undefined, undefined]);
    expect(typeof call?.[6]).toBe("function");

    expect(appended).toHaveBeenCalledTimes(1);
    expect(appended.mock.calls[0]?.[1]).toMatchObject({
      model,
      provider: detectProviderForModel(model),
      estInputTokens: Math.ceil((topic.length + context.length) / 4),
      actualInputTokens: 900,
      actualOutputTokens: 80,
      callsite: "sprint.research",
      role: "researcher",
      systemChars: topic.length,
      promptChars: context.length,
      cachedInputTokens: 30,
    });
  });

  it("research: no reported usage falls back to chars/4 for input and output", async () => {
    const appended = vi.spyOn(productLedger, "appendProductLedger").mockResolvedValue(undefined);
    const research = vi.fn(async () => "r".repeat(13));
    const base = { generate: vi.fn(), research, debate: vi.fn() } as unknown as CouncilLLM;
    const llm = createProductLlm(base, "run-research-est");

    await llm.research(model, "topic", "context");

    const entry = appended.mock.calls[0]?.[1];
    const estIn = Math.ceil(("topic".length + "context".length) / 4);
    expect(entry).toMatchObject({ actualInputTokens: estIn, actualOutputTokens: Math.ceil(13 / 4) });
    expect(entry?.cachedInputTokens).toBeUndefined();
  });

  it("debate: forwards every argument to base (trace, verification-tool option, usage sink)", async () => {
    const appended = vi.spyOn(productLedger, "appendProductLedger").mockResolvedValue(undefined);
    const result = { text: "debated", toolCalls: [] };
    const debate = vi.fn(async () => result);
    const base = { generate: vi.fn(), research: vi.fn(), debate } as unknown as CouncilLLM;
    const llm = createProductLlm(base, "run-debate");

    const ac = new AbortController();
    const trace = vi.fn();
    const onUsage = vi.fn();
    await expect(
      llm.debate(model, "sys", "prompt", ac.signal, trace, { enableVerificationTools: true }, onUsage),
    ).resolves.toBe(result);

    expect(debate).toHaveBeenCalledTimes(1);
    // runCouncil (debate.ts) passes the trace callback, { enableVerificationTools } and the
    // per-speaker usage sink; dropping them disabled verification tools and the rail's panel
    // ledger for every /ideal sprint council. Run-scoped spend for debate is still not recorded
    // here (the provider layer's recordCouncilUsage aggregate covers it), so nothing is appended.
    expect(debate.mock.calls[0]).toEqual([
      model,
      "sys",
      "prompt",
      ac.signal,
      trace,
      { enableVerificationTools: true },
      onUsage,
    ]);
    expect(appended).not.toHaveBeenCalled();
  });
});
