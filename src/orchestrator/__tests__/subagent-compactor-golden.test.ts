/**
 * Golden for the in-loop compactor (subagent-compactor.ts) before its split by responsibility
 * (docs/superpowers/plans/2026-12-20-subagent-compactor-split.md).
 *
 * The compactor decides what the model sees on every step, and the provider prompt cache keys on
 * those bytes, so every produced message array is pinned BYTE-EXACT (the JSON text of the output),
 * together with the ordered side effects (persistArtifact, onElide, logger.file, console.error)
 * and the identity contract (`compacted === input` on a no-op). Written once against the unsplit
 * module and never edited by the move commits.
 *
 * Everything runs for real; only the logger and console are observed. The EE receipt in the history
 * carries the token `<ABS>` for its cwd (so lengths and bytes are the same on every OS); the real
 * `readEEContextReceipt` validates it with `<ABS>` swapped for an absolute path of this machine.
 */
import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger.js";
import {
  applyAnthropicPromptCaching,
  applyCompactionHysteresis,
  buildElidedArgsInput,
  buildSlimContext,
  CHARS_PER_TOKEN,
  type CompactionHysteresisState,
  carriesElidedArgsMarker,
  compactSubAgentMessages,
  cumulativeMessageChars,
  estimateCompactionPressure,
  extractFocusTerms,
  FOCUS_NOTE_MAX_CHARS,
  fitSubAgentMessagesToCeiling,
  G2_FIRST_ESCALATION_FILL,
  HIGH_VALUE_MCP_PREFIXES,
  hasReasoningReplayMetadata,
  IMPORTANT_TOOL_NAMES,
  initCompactionHysteresisState,
  isAnthropicPromptCachingModel,
  isCompactedToolOutput,
  isCompactorElisionMarker,
  isHighValueToolResult,
  MIN_ELIDE_ARGS_CHARS,
  previewMatchesFocus,
  SUBAGENT_COMPACT_DEFAULT_KEEP_LAST,
  SUBAGENT_COMPACT_DEFAULT_THRESHOLD,
  type SubAgentCompactorOptions,
  sliceMessageHistory,
} from "../subagent-compactor.js";

vi.mock("../../ee/native-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../ee/native-context.js")>();
  const { resolve } = await import("node:path");
  const abs = JSON.stringify(resolve("/golden-root")).slice(1, -1);
  return {
    ...actual,
    readEEContextReceipt: (out: string) => actual.readEEContextReceipt(out.split("<ABS>").join(abs)),
  };
});

const trace: string[] = [];

/**
 * JSON with every string over 160 chars replaced by its head, length and sha256 prefix: still
 * byte-exact, without storing each filler body once per scenario.
 */
function pin(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v: unknown) => {
      if (typeof v !== "string" || v.length <= 160) return v;
      return `${v.slice(0, 100)}…<len=${v.length} sha=${createHash("sha256").update(v).digest("hex").slice(0, 16)}>`;
    },
    1,
  );
}

beforeEach(() => {
  trace.length = 0;
  vi.spyOn(logger, "file").mockImplementation((level, ns, msg, ctx) => {
    trace.push(`logger.file ${level} ${ns} ${msg} ${JSON.stringify(ctx ?? null)}`);
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    trace.push(`console.error ${String(args[0])}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const persist: NonNullable<SubAgentCompactorOptions["persistArtifact"]> = (id, name, full, reason, summary) => {
  trace.push(`persist ${id} ${name} len=${full.length} reason=${reason} summary=${summary ?? "<none>"}`);
};
const throwingPersist: NonNullable<SubAgentCompactorOptions["persistArtifact"]> = (id, name, full, reason) => {
  trace.push(`persist-throw ${id} ${name} len=${full.length} reason=${reason}`);
  throw new Error(`persist failed for ${id}`);
};
const onElide = (ids: string[]) => trace.push(`onElide ${ids.join(",")}`);

function call(id: string, name: string, input: unknown, extra: Record<string, unknown>[] = []): ModelMessage {
  return {
    role: "assistant",
    content: [...extra, { type: "tool-call", toolCallId: id, toolName: name, input }],
  } as unknown as ModelMessage;
}
function result(id: string, name: string, value: unknown): ModelMessage {
  const output = typeof value === "string" ? { type: "text", value } : value;
  return {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: id, toolName: name, output }],
  } as unknown as ModelMessage;
}
function turn(id: string, name: string, value: unknown, input: unknown = { path: `${id}.txt` }): ModelMessage[] {
  return [call(id, name, input), result(id, name, value)];
}
const filler = (label: string, n: number) =>
  `${label} ${"lorem ipsum dolor sit amet ".repeat(Math.ceil(n / 27))}`.slice(0, n);
const replayReasoning = {
  type: "reasoning",
  text: "kept: has replay metadata",
  providerOptions: { openai: { itemId: "rs_1" } },
};
const bareReasoning = { type: "reasoning", text: "dropped: no replay metadata" };
const eeReceipt = `EE context: ${JSON.stringify({ kind: "ee-context/v1", owner: "owner", anchor: "<ABS>", cwd: "<ABS>" })}`;
const bigArgs = { command: `echo ${"a".repeat(400)}` };

function record(input: ReadonlyArray<ModelMessage>, out: ReadonlyArray<ModelMessage>) {
  return pin({ identity: out === input, inLen: input.length, outLen: out.length, out, trace: [...trace] });
}

/** One parallel tool turn: an assistant message with N calls and one tool message with N results. */
function group(items: Array<[string, string, unknown]>): ModelMessage[] {
  return [
    {
      role: "assistant",
      content: items.map(([id, name]) => ({
        type: "tool-call",
        toolCallId: id,
        toolName: name,
        input: { path: `${id}.txt` },
      })),
    } as unknown as ModelMessage,
    {
      role: "tool",
      content: items.map(([id, name, value]) => ({
        type: "tool-result",
        toolCallId: id,
        toolName: name,
        output: typeof value === "string" ? { type: "text", value } : value,
      })),
    } as unknown as ModelMessage,
  ];
}

/**
 * The mixed history every elision rule acts on (older turns) plus a 3-turn verbatim tail. Older
 * results are grouped into parallel turns so the history stays under the 30-message slice.
 */
function mixedHistory(): ModelMessage[] {
  return [
    { role: "system", content: "system prompt" },
    { role: "user", content: "the original task" },
    ...group([
      ["t01", "read_file", `File Path: \`file:///repo/pkg/module-alpha.txt\`\n${filler("alpha body", 2000)}`],
      [
        "t02",
        "grep",
        `[{"LineContent": "one"},\n{"LineContent": "two"},\n{"LineContent": "three"}]${filler(" pad", 900)}`,
      ],
      ["t03", "web_fetch", filler("plain output", 1500)],
      ["t04", "web_fetch", "short output"],
      ["t05", "read_file", `an error happened ${filler("x", 3000)}`],
      ["t06", "read_file", `src/foo.ts ${filler("small", 300)}`],
      ["t07", "read_file", `src/big.ts ${filler("large", 13000)}`],
      ["t08", "respond_done", filler("final answer", 2000)],
    ]),
    ...group([
      ["t09", "delegation_read", filler("short handoff", 1000)],
      ["t10", "delegation_read", filler("long worker log", 14000)],
      ["t11", "web_fetch", `APPROVED PLAN ${filler("p", 1200)}`],
      ["t12", "mcp_muonroi-docs__setup_guide", filler("docs", 1500)],
      ["t13", "web_fetch", filler("explicit keep", 1500)],
      ["t14", "web_fetch", `mentions session-store.ts here ${filler("f", 1500)}`],
      ["t15", "session_store_tool", filler("tool name matches focus", 1500)],
    ]),
    ...group([
      ["t16", "ee_query", `${eeReceipt}\nshort lesson`],
      ["t17", "ee_query", `${eeReceipt}\n${filler("long lesson", 4000)}`],
      ["t18", "context_load", `{"kind":"task-context/v1","x":1}`],
      ["t19", "context_load", `{"kind":"working-context/v1"} ${filler("w", 5000)}`],
      ["t20", "context_load", `{"kind":"task-context/v1"} ${filler("too long", 3500)}`],
      ["t22", "web_fetch", { type: "json", value: { nested: filler("json", 1500) } }],
      ["t23", "web_fetch", { type: "error-text", value: filler("error text", 1500) }],
      ["t28", "web_fetch", { type: "json", value: 42 }],
      ["t29", "web_fetch", "x".repeat(150)],
      ["t30", "web_fetch", "y".repeat(200)],
    ]),
    ...turn(
      "t21",
      "web_fetch",
      "[earlier tool_result for tool=web_fetch (id=t21) — 999 chars elided by sub-agent compactor; output: x]",
    ),
    { role: "user", content: "a second user message" },
    call("t24", "bash", bigArgs, [replayReasoning, bareReasoning, { type: "text", text: "assistant prose" }]),
    result("t24", "bash", filler("bash out", 1500)),
    call("t25", "bash", "x".repeat(300)),
    result("t25", "bash", filler("string args", 1500)),
    call("t26", "bash", buildElidedArgsInput(400, "t26")),
    result("t26", "bash", filler("already elided args", 1500)),
    call(`t27${"z".repeat(300)}`, "bash", bigArgs),
    result(`t27${"z".repeat(300)}`, "bash", filler("long id", 1500)),
    { role: "assistant", content: "plain string assistant" } as ModelMessage,
    ...turn("tail1", "web_fetch", filler("tail one", 2000)),
    call("tail2", "bash", bigArgs, [bareReasoning]),
    result("tail2", "bash", filler("tail two", 2000)),
    call("tail3", "bash", bigArgs, [bareReasoning]),
    result("tail3", "bash", filler("tail three", 2000)),
  ];
}

const mixedOpts: SubAgentCompactorOptions = {
  thresholdChars: 1000,
  keepToolIds: ["t13", "  "],
  persistArtifact: persist,
  stripOldReasoning: true,
  focusNote: "  keep   session-store.ts and session_store_tool  ",
  onElide,
};

function sequentialHistory(turns: number, kb: number, users = 1): ModelMessage[] {
  const msgs: ModelMessage[] = [{ role: "system", content: "sys" }];
  for (let u = 0; u < users; u++) {
    msgs.push({ role: "user", content: `user ${u}` });
    for (let i = 1; i <= turns; i++) msgs.push(...turn(`u${u}c${i}`, "web_fetch", filler(`r${u}.${i}`, kb * 1000)));
  }
  return msgs;
}

describe("subagent-compactor golden: compactSubAgentMessages", () => {
  it("below threshold returns the input by identity", () => {
    const input = sequentialHistory(5, 1);
    expect(record(input, compactSubAgentMessages(input))).toMatchSnapshot();
  });

  it("threshold exceeded with no more tool turns than keepLast stubs every result (bug B1)", () => {
    const input = sequentialHistory(3, 2);
    expect(record(input, compactSubAgentMessages(input, { thresholdChars: 10 }))).toMatchSnapshot();
  });

  it("threshold exceeded but the keep window starts at index 0 returns the input by identity", () => {
    const input = [result("r1", "web_fetch", filler("a", 500)), result("r2", "web_fetch", filler("b", 500))];
    expect(record(input, compactSubAgentMessages(input, { thresholdChars: 10, keepLastTurns: 1 }))).toMatchSnapshot();
  });

  it("mixed history: every elision rule, focus, keep ids, args + reasoning strip, onElide", () => {
    const input = mixedHistory();
    expect(record(input, compactSubAgentMessages(input, mixedOpts))).toMatchSnapshot();
  });

  it("mixed history: label, preview chars, no focus, no persist, reasoning kept", () => {
    const input = mixedHistory();
    const out = compactSubAgentMessages(input, { thresholdChars: 1000, label: "top-level", outputPreviewChars: 40 });
    expect(record(input, out)).toMatchSnapshot();
  });

  it("mixed history: persistArtifact throws everywhere (fail-open), onElide throws", () => {
    const input = mixedHistory();
    const out = compactSubAgentMessages(input, {
      thresholdChars: 1000,
      persistArtifact: throwingPersist,
      onElide: (ids) => {
        trace.push(`onElide-throw ${ids.length}`);
        throw new Error("consumer broke");
      },
    });
    expect(record(input, out)).toMatchSnapshot();
  });

  it("forceElide + stripTailReasoning true", () => {
    const input = mixedHistory();
    const out = compactSubAgentMessages(input, { ...mixedOpts, forceElide: true, stripTailReasoning: true });
    expect(record(input, out)).toMatchSnapshot();
  });

  it("stripTailReasoning all", () => {
    const input = mixedHistory();
    const out = compactSubAgentMessages(input, { thresholdChars: 1000, stripTailReasoning: "all", keepLastTurns: 2 });
    expect(record(input, out)).toMatchSnapshot();
  });

  it("more than 30 messages slices by user turn before compacting", () => {
    const input = sequentialHistory(8, 2, 3);
    const out = compactSubAgentMessages(input, { thresholdChars: 1000, onElide });
    expect(record(input, out)).toMatchSnapshot();
  });

  it("tail budget shrinks the verbatim keep window (O2)", () => {
    const input = sequentialHistory(8, 3);
    // Exactly the chars of the last three turns: keepLast 3 fits only with an inclusive compare.
    const tailBudgetChars = cumulativeMessageChars(input.slice(-6));
    const out = compactSubAgentMessages(input, { thresholdChars: 1000, keepLastTurns: 6, tailBudgetChars });
    expect(record(input, out)).toMatchSnapshot();
  });

  it("tail budget never goes below the floor", () => {
    const input = sequentialHistory(8, 3);
    const out = compactSubAgentMessages(input, { thresholdChars: 1000, keepLastTurns: 6, tailBudgetChars: 10 });
    expect(record(input, out)).toMatchSnapshot();
  });

  it("context window: fill >= 0.8 keeps one turn, 0.6..0.8 halves, below keeps default", () => {
    const input = sequentialHistory(8, 3);
    const chars = cumulativeMessageChars(input);
    const tokens = chars / CHARS_PER_TOKEN;
    for (const fill of [0.9, 0.82, 0.7, 0.3]) {
      trace.length = 0;
      const out = compactSubAgentMessages(input, {
        contextWindowTokens: Math.floor(tokens / fill),
        contextFillRatio: 0.1,
        keepLastTurns: 6,
        envelopeChars: 0,
      });
      expect(record(input, out)).toMatchSnapshot(`fill ${fill}`);
    }
  });

  it("odd output shapes with keepLastTurns 0 (every turn is older)", () => {
    const rawPart = (id: string, output: unknown) => ({
      type: "tool-result",
      toolCallId: id,
      toolName: "web_fetch",
      output,
    });
    const input = [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
      {
        role: "tool",
        content: [
          rawPart("o1", null),
          rawPart("o2", "bare string output ".repeat(40)),
          rawPart("o3", 123456),
          rawPart("o4", { type: "text", value: " \n\t ".repeat(200) }),
          { type: "text", text: "not a tool result" },
        ],
      },
      { role: "tool", content: "string tool content" },
      { role: "tool", content: [{ type: "text", text: "no result part" }] },
      { role: "assistant", content: [{ type: "text", text: "no tool call" }] },
      ...turn("o5", "web_fetch", filler("last", 900)),
    ] as unknown as ModelMessage[];
    const out = compactSubAgentMessages(input, {
      thresholdChars: 10,
      keepLastTurns: 0,
      persistArtifact: persist,
      onElide,
    });
    expect(record(input, out)).toMatchSnapshot();
  });

  it("envelope chars push a small history over the threshold", () => {
    const input = sequentialHistory(5, 1);
    const out = compactSubAgentMessages(input, { thresholdChars: 8000, envelopeChars: 5000, keepLastTurns: 1 });
    expect(record(input, out)).toMatchSnapshot();
  });

  it("a second pass over its own output is idempotent (cache stability)", () => {
    const input = mixedHistory();
    const first = compactSubAgentMessages(input, { thresholdChars: 1000 });
    trace.length = 0;
    const second = compactSubAgentMessages(first, { thresholdChars: 1000, onElide });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(record(first, second)).toMatchSnapshot();
  });
});

describe("subagent-compactor golden: estimateCompactionPressure", () => {
  it("reports totals, threshold, fill and wouldCompact", () => {
    const rows = [
      estimateCompactionPressure(sequentialHistory(5, 1)),
      estimateCompactionPressure(sequentialHistory(3, 2), { thresholdChars: 10 }),
      estimateCompactionPressure(sequentialHistory(8, 3), { thresholdChars: 1000, envelopeChars: 777 }),
      estimateCompactionPressure(sequentialHistory(8, 2, 3), { thresholdChars: 1000 }),
      estimateCompactionPressure(sequentialHistory(8, 3), {
        contextWindowTokens: 20_000,
        contextFillRatio: 0.99,
        keepLastTurns: 6,
        tailBudgetChars: 7000,
      }),
      estimateCompactionPressure(sequentialHistory(8, 3), { contextWindowTokens: 1_000_000, contextFillRatio: 0.01 }),
      estimateCompactionPressure(sequentialHistory(8, 3), { contextWindowTokens: 50_000, contextFillRatio: 0.01 }),
      estimateCompactionPressure([]),
    ];
    expect(JSON.stringify(rows, null, 1)).toMatchSnapshot();
  });
});

describe("subagent-compactor golden: fitSubAgentMessagesToCeiling", () => {
  const measure = (m: ReadonlyArray<ModelMessage>) => Math.ceil(cumulativeMessageChars(m) / CHARS_PER_TOKEN);
  it("levels 0..3 and the not-fitted case", () => {
    const input = mixedHistory();
    const before = measure(input);
    const fitted: unknown[] = [];
    for (const budgetTokens of [0, before + 1, before - 1, 4300, 4000, 3900, 10]) {
      trace.length = 0;
      const r = fitSubAgentMessagesToCeiling(input, {
        budgetTokens,
        measureTokens: measure,
        compactor: { persistArtifact: persist, onElide, keepLastTurns: 3, tailBudgetChars: 50 },
      });
      fitted.push({
        budgetTokens,
        level: r.level,
        estBefore: r.estBefore,
        estAfter: r.estAfter,
        fitted: r.fitted,
        identity: r.messages === input,
        trace: [...trace],
        out: r.messages,
      });
    }
    expect(pin(fitted)).toMatchSnapshot();
  });
});

describe("subagent-compactor golden: applyCompactionHysteresis", () => {
  it("freeze, hold with and without delta, recompact, disabled, unchanged", () => {
    const a = sequentialHistory(2, 1);
    const frozen = [{ role: "user", content: "frozen" }] as ModelMessage[];
    const steps: unknown[] = [];
    let state: CompactionHysteresisState = initCompactionHysteresisState();
    const run = (stripped: ModelMessage[], currChars: number, hysteresis: number, compacted: ModelMessage[]) => {
      const r = applyCompactionHysteresis({ stripped, currChars, hysteresis, state, runCompaction: () => compacted });
      steps.push({
        currChars,
        hysteresis,
        didRecompact: r.didRecompact,
        compacted: r.compacted,
        sameAsStripped: r.compacted === stripped,
        sameAsFrozen: r.compacted === state.frozenCompacted,
        stateKept: r.state === state,
        state: r.state,
      });
      state = r.state;
    };
    run(a, 1000, 1.5, a); // no change, empty state
    run(a, 1000, 1.5, frozen); // first compaction freezes
    run(a, 1400, 1.5, [{ role: "user", content: "never" }] as ModelMessage[]); // hold, no delta
    run([...a, { role: "user", content: "delta" } as ModelMessage], 1500, 1.5, []); // hold with delta
    run(a, 1600, 1.5, [{ role: "user", content: "re" }] as ModelMessage[]); // grew past: recompact
    run(a, 1600, 1.0, [{ role: "user", content: "legacy" }] as ModelMessage[]); // disabled
    run(a, 1600, 1.0, a); // disabled + unchanged
    expect(pin(steps)).toMatchSnapshot();
  });
});

describe("subagent-compactor golden: applyAnthropicPromptCaching", () => {
  it("places the breakpoint on the last parts-capable message only for claude", () => {
    const cases: Array<[string, ModelMessage[]]> = [
      ["gpt-x", [{ role: "user", content: "u" }]],
      ["claude-x", []],
      ["claude-x", [{ role: "system", content: "s" }]],
      [
        "claude-x",
        [
          { role: "system", content: "s" },
          { role: "user", content: "u" },
          { role: "system", content: "trailing nag" },
        ],
      ],
      [
        "claude-x",
        [
          { role: "user", content: "u" },
          {
            role: "assistant",
            content: [
              { type: "text", text: "a" },
              { type: "text", text: "b", providerOptions: { other: { k: 1 } } },
            ],
          } as ModelMessage,
        ],
      ],
      ["claude-x", [{ role: "assistant", content: [] } as unknown as ModelMessage]],
    ];
    const rows = cases.map(([model, msgs]) => {
      const out = applyAnthropicPromptCaching(msgs, model);
      return { model, identity: out === msgs, inputUnchanged: JSON.stringify(msgs), out };
    });
    expect(pin(rows)).toMatchSnapshot();
    expect([isAnthropicPromptCachingModel("claude-a"), isAnthropicPromptCachingModel("gpt-claude")]).toEqual([
      true,
      false,
    ]);
  });
});

describe("subagent-compactor golden: pure predicates and constants", () => {
  it("constants", () => {
    expect(
      JSON.stringify({
        CHARS_PER_TOKEN,
        FOCUS_NOTE_MAX_CHARS,
        G2_FIRST_ESCALATION_FILL,
        SUBAGENT_COMPACT_DEFAULT_THRESHOLD,
        SUBAGENT_COMPACT_DEFAULT_KEEP_LAST,
        IMPORTANT_TOOL_NAMES,
        HIGH_VALUE_MCP_PREFIXES,
        MIN_ELIDE_ARGS_CHARS,
      }),
    ).toMatchSnapshot();
  });

  it("focus terms and matching", () => {
    const rows = [
      extractFocusTerms(undefined),
      extractFocusTerms(""),
      extractFocusTerms("keep the current sub-task and src/foo/bar.ts, read_file, a.b, x_yz, ..x.., Configuration"),
      extractFocusTerms(`${"y".repeat(195)} src/cut-off.ts`),
      [
        previewMatchesFocus("", ["abc"]),
        previewMatchesFocus("x", []),
        previewMatchesFocus("SRC/FOO.TS", ["src/foo.ts"]),
      ],
    ];
    expect(JSON.stringify(rows)).toMatchSnapshot();
  });

  it("isHighValueToolResult table", () => {
    const keep = new Set(["k1"]);
    const rows: Array<[string, string, Set<string> | undefined, string | undefined]> = [
      ["web_fetch", "x", keep, "k1"],
      ["respond_final", "x", undefined, undefined],
      ["delegation_read", "x".repeat(12_000), undefined, undefined],
      ["delegation_read", "x".repeat(12_001), undefined, undefined],
      ["web_fetch", "sprint plan here", undefined, undefined],
      ["mcp_muonroi-docs__bb_recipe_list", "x", undefined, undefined],
      ["READ_FILE", "blocked", undefined, undefined],
      ["grep", "✔ ok", undefined, undefined],
      ["bash", "see src/x", undefined, undefined],
      ["bash", `see a.json ${"x".repeat(12_001)}`, undefined, undefined],
      ["lsp", "nothing", undefined, undefined],
      ["web_fetch", "nothing", undefined, undefined],
      ["", "nothing", undefined, undefined],
    ];
    expect(JSON.stringify(rows.map(([n, p, k, id]) => isHighValueToolResult(n, p, k, id)))).toMatchSnapshot();
  });

  it("compacted-output and elision-marker predicates", () => {
    const outputs = [
      "[earlier tool_result for tool=x (id=y) — 3 chars elided]",
      { type: "text", value: "[elided bash]" },
      { type: "text", value: "[elided bash\n]" },
      "[dup of call #2 — reuse it]",
      "[Delegation handoff receipt; long log retained outside context]",
      "prose that mentions [dup of x",
      { value: 42 },
      null,
    ];
    const inputs: unknown[] = [
      "[earlier call args elided by sub-agent compactor — 9 chars]",
      buildElidedArgsInput(500),
      buildElidedArgsInput(500, "id-1"),
      buildElidedArgsInput(500, "z".repeat(257)),
      { __elided_note: "[paraphrase by the model]" },
      { file_path: "[earlier call args elided …]" },
      { __elided_note_v2: "x" },
      { note: "mentions [earlier call args elided" },
      ["[earlier call args elided"],
      null,
      42,
    ];
    expect(
      JSON.stringify({
        compacted: outputs.map((o) => isCompactedToolOutput(o)),
        marker: inputs.map((i) => isCompactorElisionMarker(i)),
        carries: inputs.map((i) => carriesElidedArgsMarker(i)),
        built: [buildElidedArgsInput(123), buildElidedArgsInput(123, "abc")],
      }),
    ).toMatchSnapshot();
  });

  it("reasoning replay metadata", () => {
    const rows = [
      undefined,
      "x",
      {},
      { openai: { itemId: "" } },
      { openai: { itemId: "rs" } },
      { openai: { reasoningEncryptedContent: "enc" } },
      { anthropic: { signature: "sig" } },
      { anthropic: { redactedData: "r" } },
      { anthropic: null, other: { foo: "bar" } },
    ].map((p) => hasReasoningReplayMetadata(p));
    expect(JSON.stringify(rows)).toMatchSnapshot();
  });

  it("history measurement and slicing", () => {
    const noUsers = [{ role: "system", content: "s" }, ...Array.from({ length: 40 }, () => turn("n", "x", "y")).flat()];
    const big = sequentialHistory(6, 0, 4);
    const oneHugeTurn = sequentialHistory(20, 0, 1);
    const rows = {
      chars: [cumulativeMessageChars([]), cumulativeMessageChars(mixedHistory())],
      shortIdentity: (() => {
        const s = big.slice(0, 10);
        return sliceMessageHistory(s) === s;
      })(),
      noUsersIdentity: sliceMessageHistory(noUsers as ModelMessage[]) === noUsers,
      big: sliceMessageHistory(big).map((m) => `${m.role}:${typeof m.content === "string" ? m.content : ""}`),
      big12: sliceMessageHistory(big, 12).map((m) => m.role),
      oneHugeTurn: sliceMessageHistory(oneHugeTurn, 5).length,
      slim: buildSlimContext(big).length,
    };
    expect(JSON.stringify(rows)).toMatchSnapshot();
  });
});
