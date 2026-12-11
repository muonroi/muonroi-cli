import type { ModelMessage, ToolSet } from "ai";
import { describe, expect, it, vi } from "vitest";

import {
  compressForCap,
  refreshWorkerToolOutputBudget,
  type SubAgentCapState,
  wrapToolSetWithCap,
} from "./sub-agent-cap.js";
import { compactSubAgentMessages } from "./subagent-compactor.js";

function freshState(max: number, dedupEnabled = true): SubAgentCapState {
  return {
    cumulative: 0,
    max,
    exhausted: false,
    dedupHits: 0,
    seenHashes: new Map(),
    staleReserves: 0,
    callIndex: 0,
    dedupEnabled,
    dedupMinChars: 500,
    midTierRatio: 0.3,
    highTierRatio: 0.7,
    midTierChars: 8_000,
    highTierChars: 2_000,
    label: "sub-agent",
  };
}

it("releases worker trimming pressure after compaction while keeping the invocation cap", () => {
  const { state } = wrapToolSetWithCap({}, { maxCumulativeChars: 100_000 });
  const oldOutput = compressForCap(state, "old ".repeat(18_750));
  const call = (toolCallId: string): ModelMessage => ({
    role: "assistant",
    content: [{ type: "tool-call", toolCallId, toolName: "read_file", input: {} }],
  });
  const result = (toolCallId: string, value: string): ModelMessage => ({
    role: "tool",
    content: [{ type: "tool-result", toolCallId, toolName: "read_file", output: { type: "text", value } }],
  });
  const history: ModelMessage[] = [
    { role: "user", content: "Inspect the source." },
    call("older-read"),
    result("older-read", oldOutput),
    call("recent-read"),
    result("recent-read", "ok"),
  ];
  refreshWorkerToolOutputBudget(state, history);
  const nextOutput = "next".repeat(2_000);
  const trimmed = compressForCap(state, nextOutput);
  expect(trimmed.length).toBeLessThan(nextOutput.length);

  const compacted = compactSubAgentMessages(history, { keepLastTurns: 1, thresholdChars: 1 });
  expect(compacted).not.toBe(history);
  refreshWorkerToolOutputBudget(state, compacted);
  expect(compressForCap(state, "new ".repeat(2_000))).toHaveLength(8_000);
  expect(state.cumulative).toBe(oldOutput.length + trimmed.length + 8_000);

  // Refreshing the visible context cannot make spent lifetime budget available.
  expect(compressForCap(state, "large ".repeat(20_000))).toHaveLength(120_000);
  refreshWorkerToolOutputBudget(state, []);
  expect(compressForCap(state, "one more read")).toContain("tool budget exhausted");
});

/**
 * Wordings that tell a mid-task agent to wind up. Asserted against the string
 * compressForCap() actually EMITS (not raw file text), so the comments that
 * quote the old wording on purpose cannot satisfy or trip these.
 */
const FINISH_INSTRUCTION_PATTERNS = [
  /finali[sz]e/i,
  /summari[sz]e/i,
  /summary/i,
  /wrap up/i,
  /final answer/i,
  /conclude/i,
  /\band return\b/i,
];

describe("compressForCap", () => {
  it("passes through small outputs while under 30% budget", () => {
    const state = freshState(100_000);
    const out = compressForCap(state, "x".repeat(1_000));
    expect(out.length).toBe(1_000);
    expect(state.cumulative).toBe(1_000);
    expect(state.exhausted).toBe(false);
  });

  it("trims to ~8k head/tail once over 30% budget", () => {
    const state = freshState(100_000);
    state.cumulative = 35_000;
    const out = compressForCap(state, "y".repeat(40_000));
    expect(out.length).toBeLessThan(40_000);
    expect(out).toContain("trimmed by sub-agent cap");
  });

  it("trims to ~2k head plus a budget-reached note over 70% budget", () => {
    const state = freshState(100_000);
    state.cumulative = 75_000;
    const out = compressForCap(state, "z".repeat(20_000));
    expect(out).toContain("tool-output budget reached");
    expect(out).toContain("trimmed harder from here");
    expect(out.length).toBeLessThan(20_000);
    for (const re of FINISH_INSTRUCTION_PATTERNS) expect(out).not.toMatch(re);
  });

  // F12 — the over-budget tier still has WORKING tools (only `hardMax` stops
  // them), so its note may describe the harder trim but must never read as an
  // instruction to wind the task up. Measured 2026-09-10: an agent that had
  // worked 29 build errors down to 6 read the old
  //   "[Warning: top-level tool budget exceeded (…). Please finalize your work
  //    and summarize findings now.]"
  // and wrote back "Top-level budget exceeded. I need to mak…", then stopped
  // and committed a tree with 6 compile errors in it. sub-agent-cap.ts's own
  // design note: "'done' must be the agent's call, not the counter's."
  it("over-budget note names the harder trim and carries no finish instruction (F12)", () => {
    const state = freshState(100_000);
    // wrapToolSetWithCap() always sets hardMax = max * 2 (sub-agent-cap.ts),
    // so ≥ max is a live tier in production, not an instant exhaustion; the
    // bare freshState() helper omits hardMax and would collapse the two.
    state.hardMax = 200_000;
    state.cumulative = 100_000; // ≥ max but < hardMax → tools still run
    const out = compressForCap(state, "q".repeat(20_000));

    // The cap is real and must still be announced, with the live counts:
    expect(out).toContain("tool-output budget reached");
    expect(out).toContain("100000/100000");
    // …and the reason it matters: less tool output per call, so call narrower.
    expect(out).toContain("trimmed to its first 2000 chars");
    // …and an explicit denial that the task itself is over:
    expect(out).toContain("keep working until the work itself is done");

    for (const re of FINISH_INSTRUCTION_PATTERNS) expect(out).not.toMatch(re);
  });

  it("emits exhausted stub once budget is fully spent", () => {
    const state = freshState(100_000);
    state.cumulative = 100_000;
    state.exhausted = true;
    const out = compressForCap(state, "w".repeat(10_000));
    expect(out).toContain("budget exhausted");
    expect(out).toContain("Summarize findings now");
  });

  it("dedups identical outputs across calls and returns a pointer", () => {
    const state = freshState(100_000);
    const payload = "DUP".repeat(500); // 1_500 chars, above the 500-char min
    const first = compressForCap(state, payload);
    expect(first).toBe(payload);
    expect(state.dedupHits).toBe(0);

    const second = compressForCap(state, payload);
    expect(second).toContain("dup of call");
    expect(second).toContain("#1");
    expect(state.dedupHits).toBe(1);
    // Cumulative should grow by stub length, NOT full payload length again.
    expect(state.cumulative).toBeLessThan(payload.length * 2);
  });

  it("skips dedup for outputs shorter than dedupMinChars", () => {
    const state = freshState(100_000);
    state.dedupMinChars = 500;
    const small = "x".repeat(200);
    compressForCap(state, small);
    const out = compressForCap(state, small);
    expect(out).toBe(small);
    expect(state.dedupHits).toBe(0);
  });

  it("dedup can be disabled via opts", () => {
    const state = freshState(100_000, false);
    const payload = "Y".repeat(1_000);
    compressForCap(state, payload);
    const out = compressForCap(state, payload);
    expect(out).toBe(payload);
    expect(state.dedupHits).toBe(0);
  });

  it("marks exhausted once cumulative reaches max", () => {
    const state = freshState(10_000);
    compressForCap(state, "a".repeat(9_000));
    expect(state.exhausted).toBe(false);
    compressForCap(state, "a".repeat(5_000));
    expect(state.exhausted).toBe(true);
  });
});

describe("wrapToolSetWithCap", () => {
  it("wraps execute and tracks cumulative output", async () => {
    const innerExec = vi.fn(async () => "hello-world");
    const tools: ToolSet = {
      sample: {
        description: "sample",
        inputSchema: { jsonSchema: { type: "object" } } as never,
        execute: innerExec,
      } as ToolSet[string],
    };
    const { tools: wrapped, state } = wrapToolSetWithCap(tools, { maxCumulativeChars: 20_000 });
    expect(wrapped.sample).toBeDefined();
    const execute = (wrapped.sample as unknown as { execute: (i: unknown) => Promise<unknown> }).execute;
    const out = await execute({});
    expect(out).toBe("hello-world");
    expect(state.cumulative).toBe("hello-world".length);
    expect(innerExec).toHaveBeenCalledOnce();
  });

  it("passes through tools without execute", () => {
    const tools: ToolSet = {
      bare: { description: "x", inputSchema: {} as never } as ToolSet[string],
    };
    const { tools: wrapped } = wrapToolSetWithCap(tools);
    expect(wrapped.bare).toBe(tools.bare);
  });

  it("honors custom tier ratios (top-level cap uses 50%/80%)", async () => {
    let counter = 0;
    const innerExec = async (): Promise<string> => {
      counter++;
      return `${counter}-${"Z".repeat(20_000)}`;
    };
    const tools: ToolSet = {
      sample: {
        description: "sample",
        inputSchema: {} as never,
        execute: innerExec,
      } as ToolSet[string],
    };
    const { tools: wrapped, state } = wrapToolSetWithCap(tools, {
      maxCumulativeChars: 100_000,
      midTierRatio: 0.5,
      highTierRatio: 0.8,
      label: "top-level",
    });
    state.cumulative = 40_000; // 40% — still under 50% → pass-through
    const execute = (wrapped.sample as unknown as { execute: (i: unknown) => Promise<string> }).execute;
    const first = await execute({});
    expect(first.length).toBeGreaterThanOrEqual(20_000); // untrimmed
    // Now jump to 60% — should trim head/tail. Distinct payload so dedup is bypassed.
    state.cumulative = 60_000;
    const second = await execute({});
    expect(second.length).toBeLessThan(20_000);
    expect(second).toContain("trimmed by top-level cap");
  });

  it("budget-exhausted stub uses the configured label", () => {
    const state = freshState(10_000);
    state.label = "top-level";
    state.cumulative = 10_000;
    state.exhausted = true;
    const out = compressForCap(state, "x".repeat(1_000));
    expect(out).toContain("top-level tool budget exhausted");
  });

  it("compresses object outputs with string `output` field", async () => {
    const innerExec = async () => ({ success: true, output: "Q".repeat(50_000), extra: 1 });
    const tools: ToolSet = {
      file: {
        description: "file",
        inputSchema: {} as never,
        execute: innerExec,
      } as ToolSet[string],
    };
    // Use small budget so the first call already lands in the trim tier.
    const { tools: wrapped, state } = wrapToolSetWithCap(tools, { maxCumulativeChars: 20_000 });
    state.cumulative = 7_000; // simulate prior usage in trim tier
    const execute = (wrapped.file as unknown as { execute: (i: unknown) => Promise<unknown> }).execute;
    const out = (await execute({})) as { success: boolean; output: string; extra: number };
    expect(out.success).toBe(true);
    expect(out.extra).toBe(1);
    expect(out.output.length).toBeLessThan(50_000);
    expect(out.output).toContain("trimmed");
  });

  it("counts MCP content-array text toward the cumulative budget", async () => {
    // MCP tools return { type: "content", value: [{type:"text", text}, ...] },
    // not a string or {output}. Previously this shape escaped the cumulative
    // tracker entirely (cumulative stayed 0), letting many MCP calls blow past
    // the budget even with the per-call cap in place.
    const innerExec = async () => ({ type: "content", value: [{ type: "text", text: "M".repeat(5_000) }] });
    const tools: ToolSet = {
      mcp_demo__q: { description: "mcp", inputSchema: {} as never, execute: innerExec } as ToolSet[string],
    };
    const { tools: wrapped, state } = wrapToolSetWithCap(tools, { maxCumulativeChars: 20_000 });
    const execute = (wrapped.mcp_demo__q as unknown as { execute: (i: unknown) => Promise<unknown> }).execute;
    await execute({});
    expect(state.cumulative).toBe(5_000);
  });

  it("compresses MCP content-array text parts when the budget is in the trim tier", async () => {
    const innerExec = async () => ({ type: "content", value: [{ type: "text", text: "N".repeat(50_000) }] });
    const tools: ToolSet = {
      mcp_demo__big: { description: "mcp", inputSchema: {} as never, execute: innerExec } as ToolSet[string],
    };
    const { tools: wrapped, state } = wrapToolSetWithCap(tools, { maxCumulativeChars: 20_000 });
    state.cumulative = 7_000; // trim tier
    const execute = (wrapped.mcp_demo__big as unknown as { execute: (i: unknown) => Promise<unknown> }).execute;
    const out = (await execute({})) as { type: string; value: Array<{ type: string; text: string }> };
    expect(out.type).toBe("content");
    expect(out.value[0]!.text.length).toBeLessThan(50_000);
    expect(out.value[0]!.text).toContain("trimmed");
  });

  it("leaves non-text MCP content parts (images) untouched", async () => {
    const image = { type: "image", data: "BASE64", mediaType: "image/png" };
    const innerExec = async () => ({ type: "content", value: [image] });
    const tools: ToolSet = {
      mcp_demo__img: { description: "mcp", inputSchema: {} as never, execute: innerExec } as ToolSet[string],
    };
    const { tools: wrapped } = wrapToolSetWithCap(tools, { maxCumulativeChars: 20_000 });
    const execute = (wrapped.mcp_demo__img as unknown as { execute: (i: unknown) => Promise<unknown> }).execute;
    const out = (await execute({})) as { value: unknown[] };
    expect(out.value[0]).toEqual(image);
  });
});
