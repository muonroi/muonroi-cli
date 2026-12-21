/**
 * Golden for compaction.ts before its split by responsibility
 * (docs/superpowers/plans/2026-12-20-compaction-module-split.md).
 *
 * compaction.ts decides what the model sees after a compaction (the checkpoint text, the slices
 * kept verbatim, the summary message) and what the summarizer and proposer models are sent, so
 * every produced value is pinned BYTE-EXACT: strings over 160 chars as head + length + sha256.
 * The two model calls (`generateTextStreamed`) are faked and record every request field; the
 * logger and the stall notice are observed. Written once against the unsplit module and never
 * edited by the move commits.
 */
import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTestProviderFactories } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";
import { logger } from "../../utils/logger.js";

type Reply = {
  text?: string;
  finishReason?: string;
  reasoningText?: string;
  usage?: unknown;
  steps?: unknown[];
  throws?: string;
  /** Thrown as-is (a non-Error value). */
  throwsRaw?: string;
  /** Aborted right before this reply throws (the caller cancelled mid-attempt). */
  abort?: AbortController;
};
const g = vi.hoisted(() => ({ trace: [] as unknown[], replies: [] as Reply[] }));

vi.mock("../../providers/streamed-generate.js", () => ({
  generateTextStreamed: vi.fn(async (args: Record<string, unknown>) => {
    const { model, abortSignal, ...rest } = args as { model?: { modelId?: string }; abortSignal?: AbortSignal };
    g.trace.push({ generate: { model: model?.modelId, signal: abortSignal ? "set" : "none", ...rest } });
    const reply = g.replies.shift() ?? { text: "## Goal\ndefault summary" };
    if (reply.abort) reply.abort.abort(new Error("cancelled mid-attempt"));
    if (reply.throwsRaw) throw reply.throwsRaw;
    if (reply.throws) throw new Error(reply.throws);
    return {
      text: reply.text ?? "",
      finishReason: reply.finishReason ?? "stop",
      reasoningText: reply.reasoningText,
      usage: reply.usage ?? { inputTokens: 100, outputTokens: 20 },
      steps: reply.steps,
      toolCalls: [],
    };
  }),
}));

vi.mock("../compaction-stall-notice.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../compaction-stall-notice.js")>();
  return {
    ...actual,
    markProposerStalled: vi.fn((message: string) => {
      g.trace.push({ stallNotice: message });
    }),
  };
});

import {
  assertUsableCompactionSummary,
  buildMechanicalCompactionStub,
  COMPACTION_MAX_OUTPUT_TOKENS,
  COMPACTION_META_MAX_OUTPUT_TOKENS,
  COMPACTION_SUMMARY_HEADER,
  COMPACTION_TRUNCATED_MIN_CHARS,
  type CompactionSettings,
  CompactionSummaryRejectedError,
  capSummarizerInput,
  createCompactionSummaryMessage,
  DEFAULT_KEEP_RECENT_TOKENS,
  DEFAULT_RESERVE_TOKENS,
  estimateConversationTokens,
  estimateMessageTokens,
  exceedsModelInputBudget,
  extractUserContent,
  findCutPoint,
  generateCompactionSummary,
  getBilledCompactionUsage,
  getCompactionSummaryText,
  isCompactionSummaryMessage,
  isCompactionThrash,
  isOriginalRequestMessage,
  LEDGER_CHECKPOINT_MAX_TOKENS,
  metaCompactionMaxTokens,
  POST_TURN_MIN_TOKENS,
  type PreparedCompaction,
  prepareCompaction,
  proposeCompaction,
  reconcileCheckpointSummary,
  relaxCompactionSettings,
  retainOriginalUserRequest,
  serializeConversation,
  shouldCompactContext,
  TOOL_RESULT_MAX_CHARS_CONFIGURABLE,
  widerSummaryBudget,
} from "../compaction.js";

const MODEL = "deepseek-v4-flash";

function pin(value: unknown): string {
  return JSON.stringify(
    value,
    (key, v: unknown) => {
      // Stack frames carry machine paths and line numbers that the moves change: pin presence only.
      if (key === "stack") return v === undefined ? v : "<stack>";
      if (v instanceof Error) return { error: v.name, message: v.message };
      if (typeof v !== "string" || v.length <= 160) return v;
      return `${v.slice(0, 100)}…<len=${v.length} sha=${createHash("sha256").update(v).digest("hex").slice(0, 16)}>`;
    },
    1,
  );
}

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});

beforeEach(() => {
  g.trace.length = 0;
  g.replies.length = 0;
  vi.stubEnv("MUONROI_GATE", "0");
  vi.stubEnv("MUONROI_COMPACTION_PROPOSER_TIMEOUT_MS", "");
  vi.stubEnv("MUONROI_META_COMPACT_MAX_TOKENS", "");
  for (const level of ["file", "warn", "debug", "info", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
      g.trace.push({ [`logger.${level}`]: args });
    }) as never);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const filler = (label: string, n: number) =>
  `${label} ${"lorem ipsum dolor sit amet ".repeat(Math.ceil(n / 27) + 1)}`.slice(0, n);

function call(id: string, name: string, input: Record<string, unknown>, text?: string): ModelMessage {
  return {
    role: "assistant",
    content: [...(text ? [{ type: "text", text }] : []), { type: "tool-call", toolCallId: id, toolName: name, input }],
  } as unknown as ModelMessage;
}
function result(id: string, name: string, output: unknown): ModelMessage {
  return {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: id, toolName: name, output }],
  } as unknown as ModelMessage;
}

/** A conversation exercising every serializer branch. */
function richConversation(): ModelMessage[] {
  return [
    createCompactionSummaryMessage("  previous checkpoint body  "),
    { role: "system", content: "system note" },
    {
      role: "system",
      content: [{ type: "text", text: "array system text" }],
    } as unknown as ModelMessage,
    {
      role: "user",
      content: [
        { type: "text", text: "please refactor the parser" },
        { type: "image", image: "data:image/png;base64,AAAA" },
        { type: "file", filename: "notes.md", data: "x", mediaType: "text/markdown" },
        { type: "file", data: "y", mediaType: "text/plain" },
        { type: "unknown" },
        "not-a-record",
      ],
    } as unknown as ModelMessage,
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "plain thought" },
        { type: "reasoning", text: "carries encrypted_content blob" },
        { type: "reasoning", reasoning: "legacy reasoning field" },
        { type: "reasoning", reasoning: "-----BEGIN PGP MESSAGE----- legacy" },
        { type: "text", text: "I will read the file" },
        { type: "tool-call", toolCallId: "c1", toolName: "read_file", input: { path: "src/parser.ts", limit: 40 } },
        { type: "tool-call", toolCallId: "c2", toolName: "bash", input: "not-a-record" },
        { type: "tool-call", toolCallId: "c3", input: { command: "ls" } },
      ],
    } as unknown as ModelMessage,
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "read_file",
          output: { type: "text", value: filler("file", 9000) },
        },
        { type: "tool-result", toolCallId: "c2", toolName: "bash", output: "short bash output" },
        { type: "tool-result", toolCallId: "c3", output: "   " },
        { type: "text", text: "ignored" },
      ],
    } as unknown as ModelMessage,
    { role: "tool", content: "legacy string tool content" } as unknown as ModelMessage,
    { role: "assistant", content: "plain assistant string" },
    { role: "user", content: "" },
    { role: "developer", content: "odd role" } as unknown as ModelMessage,
  ];
}

/** A multi-turn history for the cut point: big tool results, three user turns. */
function history(dupBody: string): ModelMessage[] {
  return [
    { role: "user", content: "first request: add retries to the http client" },
    call("h1", "read_file", { path: "src/http.ts" }, "reading"),
    result("h1", "read_file", { type: "text", value: dupBody }),
    { role: "assistant", content: "noted" },
    { role: "user", content: "second request: write tests" },
    call("h2", "read_file", { file_path: "src/http.ts" }),
    result("h2", "read_file", { type: "text", value: dupBody }),
    call("h3", "write_file", { filePath: "test/http.test.ts", content: filler("test", 3000) }),
    result("h3", "write_file", "ok"),
    { role: "user", content: "third request: run them" },
    call("h4", "bash", { command: "bun test", file: "test/http.test.ts" }),
    result("h4", "bash", { type: "text", value: filler("bash run", 4000) }),
    call("h5", "read_file", { path: "src/http.ts" }),
    result("h5", "read_file", { type: "text", value: dupBody }),
    { role: "assistant", content: "done" },
  ];
}

const settings: CompactionSettings = { reserveTokens: 16_384, keepRecentTokens: 1_500 };

describe("compaction golden: tokens, trigger and cut point", () => {
  it("token estimates, trigger and thrash guard", () => {
    const conv = richConversation();
    const rows = {
      perMessage: conv.map((m) => estimateMessageTokens(m)),
      conversation: estimateConversationTokens("system prompt here", conv),
      withInFlight: estimateConversationTokens("system prompt here", conv, "in flight text"),
      trigger: [
        shouldCompactContext(100_000, 128_000, settings),
        shouldCompactContext(111_617, 128_000, settings),
        shouldCompactContext(111_616, 128_000, settings),
      ],
      thrash: [
        isCompactionThrash(30_000, null, 20_000),
        isCompactionThrash(30_000, 15_000, 20_000),
        isCompactionThrash(35_000, 15_000, 20_000),
      ],
      constants: {
        DEFAULT_RESERVE_TOKENS,
        DEFAULT_KEEP_RECENT_TOKENS,
        POST_TURN_MIN_TOKENS,
        COMPACTION_MAX_OUTPUT_TOKENS,
        COMPACTION_META_MAX_OUTPUT_TOKENS,
        COMPACTION_SUMMARY_HEADER,
        COMPACTION_TRUNCATED_MIN_CHARS,
        LEDGER_CHECKPOINT_MAX_TOKENS,
        TOOL_RESULT_MAX_CHARS_CONFIGURABLE,
      },
      relaxed: [
        relaxCompactionSettings(settings),
        relaxCompactionSettings({ reserveTokens: 1, keepRecentTokens: 40_000 }),
      ],
    };
    expect(pin(rows)).toMatchSnapshot();
  });

  it("findCutPoint: no cut points, user cut, split turn", () => {
    const h = history(filler("dup body", 2000));
    const onlyTools = [result("x", "t", "a"), result("y", "t", "b")];
    const rows = [
      findCutPoint(onlyTools, 0, 100),
      findCutPoint(h, 0, 1_000),
      findCutPoint(h, 0, 2_500),
      findCutPoint(h, 0, 1_000_000),
      findCutPoint(h, 5, 10),
      findCutPoint(
        [call("a", "t", {}), result("a", "t", "r"), { role: "assistant", content: filler("big", 4000) }],
        0,
        10,
      ),
    ];
    expect(pin(rows)).toMatchSnapshot();
  });

  it("prepareCompaction: split turn with dedup across history and prefix, previous summary, nulls", () => {
    const dup = filler("dup body", 2000);
    const rows = {
      split: prepareCompaction(history(dup), "sys", settings),
      atUserBoundary: prepareCompaction(history(dup), "sys", { reserveTokens: 100, keepRecentTokens: 2_200 }),
      withPrevious: prepareCompaction([createCompactionSummaryMessage("old"), ...history(dup)], "sys", settings),
      onlySummary: prepareCompaction([createCompactionSummaryMessage("old")], "sys", settings),
      keepEverything: prepareCompaction(history(dup), "sys", { reserveTokens: 100, keepRecentTokens: 1_000_000 }),
      smallDup: prepareCompaction(history("tiny"), "sys", settings),
      oddToolParts: prepareCompaction(
        [
          { role: "user", content: "u" },
          { role: "tool", content: ["bare", { type: "text", text: "t" }] } as unknown as ModelMessage,
          { role: "tool", content: "string tool content" } as unknown as ModelMessage,
          { role: "user", content: "next" },
          { role: "assistant", content: filler("a", 6000) },
        ],
        "sys",
        settings,
      ),
    };
    expect(pin(rows)).toMatchSnapshot();
  });
});

describe("compaction golden: transcript text and the summary message", () => {
  it("serializeConversation over every branch", () => {
    expect(pin(serializeConversation(richConversation()))).toMatchSnapshot();
  });

  it("serializeConversation: unserializable output, non-record parts, object system content", () => {
    const odd = [
      { role: "system", content: { not: "array" } },
      { role: "assistant", content: ["bare string part", { type: "text", text: "after a bare part" }] },
      {
        role: "tool",
        content: ["bare", { type: "tool-result", toolCallId: "b", toolName: "big", output: { big: 10n } }],
      },
    ] as unknown as ModelMessage[];
    expect(pin(serializeConversation(odd))).toMatchSnapshot();
  });

  it("extractUserContent and the summary message", () => {
    const summary = createCompactionSummaryMessage("\n  body text \n");
    const rows = {
      user: [
        extractUserContent("plain"),
        extractUserContent(undefined),
        extractUserContent({ not: "array" }),
        extractUserContent(richConversation()[3]!.content),
      ],
      summary,
      isSummary: [
        isCompactionSummaryMessage(summary),
        isCompactionSummaryMessage(undefined),
        isCompactionSummaryMessage({ role: "user", content: `${COMPACTION_SUMMARY_HEADER}\nx` }),
        isCompactionSummaryMessage({
          role: "system",
          content: [{ type: "text", text: COMPACTION_SUMMARY_HEADER }],
        } as never),
      ],
      text: [getCompactionSummaryText(summary), getCompactionSummaryText({ role: "system", content: "other" })],
    };
    expect(pin(rows)).toMatchSnapshot();
  });
});

describe("compaction golden: checkpoint ledger, original request, mechanical stub", () => {
  it("original request retention", () => {
    const original = {
      role: "system",
      content: "[Original user request — verbatim historical text]\nkept",
    } as ModelMessage;
    const firstUser = { role: "user", content: "the real first request" } as ModelMessage;
    const rows = [
      isOriginalRequestMessage(original),
      isOriginalRequestMessage({ role: "system", content: "[Original user request — verbatim historical text]" }),
      retainOriginalUserRequest([firstUser, original]),
      retainOriginalUserRequest([
        { role: "user", content: "   " },
        { role: "user", content: "[background jobs finished] x" },
        { role: "user", content: "  [background worker messages] y" },
        firstUser,
      ]),
      retainOriginalUserRequest([firstUser], [firstUser]),
      retainOriginalUserRequest([{ role: "assistant", content: "a" }]),
      retainOriginalUserRequest([
        {
          role: "user",
          content: [
            { type: "text", text: "array request" },
            { type: "image", image: "x" },
          ],
        } as ModelMessage,
      ]),
    ];
    expect(pin(rows)).toMatchSnapshot();
  });

  it("reconcileCheckpointSummary: header, status sections, fences, preserved blocks, trimming", () => {
    const summary = [
      "[Historical checkpoint. stale header from a previous pass]",
      "## Goal",
      "ship retries",
      "## Current State",
      "### detail under current state",
      "worker w1 is running",
      "## In Progress (resume here)",
      "- [ ] still going",
      "```ts",
      "## Current State inside a fence stays",
      "```",
      "## Next Steps",
      "1. run tests",
      "<!-- preserve -->keep this block verbatim<!-- /preserve -->",
      "~~~",
      "tilde fence",
      "~~~",
    ].join("\n");
    const long = Array.from({ length: 900 }, (_, i) => `- line ${i} ${filler("detail", 40)}`).join("\n");
    const rows = [
      reconcileCheckpointSummary(summary, {}),
      reconcileCheckpointSummary(summary, { workingRevision: 7 }),
      reconcileCheckpointSummary(summary, { hasDelegationLedger: true }),
      reconcileCheckpointSummary(`## Goal\n${long}`, { workingRevision: 3, hasDelegationLedger: true }),
      reconcileCheckpointSummary(`## Goal\n${"x".repeat(40_000)}`, { workingRevision: 1 }),
    ];
    expect(pin(rows)).toMatchSnapshot();
  });

  it("mechanical stub", () => {
    const base = prepareCompaction(history(filler("dup", 2000)), "sys", settings)!;
    const many: PreparedCompaction = {
      ...base,
      messagesToSummarize: Array.from({ length: 12 }, (_, i) =>
        call(`m${i}`, "read_file", { path: ` src/f${i % 10}.ts `, args: "x" }),
      ),
      turnPrefixMessages: [
        { role: "assistant", content: [{ type: "tool-call", args: { path: "legacy.ts" } }] } as never,
      ],
    };
    const rows = [
      buildMechanicalCompactionStub(base),
      buildMechanicalCompactionStub(many),
      buildMechanicalCompactionStub({ ...base, messagesToSummarize: [], turnPrefixMessages: [] }),
    ];
    expect(pin(rows)).toMatchSnapshot();
  });
});

describe("compaction golden: summarizer budgets and rejection", () => {
  it("meta max tokens, wider budget, input budget and cap", () => {
    const meta = [undefined, "2048", "511", "4097", "abc", "1000.7"].map((v) => {
      vi.stubEnv("MUONROI_META_COMPACT_MAX_TOKENS", v ?? "");
      return metaCompactionMaxTokens();
    });
    const text = Array.from({ length: 400 }, (_, i) => `line ${i} ${filler("x", 30)}`).join("\n");
    const rows = {
      meta,
      wider: [
        widerSummaryBudget(undefined, 100),
        widerSummaryBudget(undefined, undefined),
        widerSummaryBudget(undefined, 0),
        widerSummaryBudget({ maxOutputTokens: 8192 } as never, 8192),
        widerSummaryBudget({ maxOutputTokens: 8192 } as never, 4096),
        widerSummaryBudget({ maxOutputTokens: 8192 } as never, 1024),
      ],
      exceeds: [
        exceedsModelInputBudget(text, 0),
        exceedsModelInputBudget(text, 1_000_000),
        exceedsModelInputBudget(text, 1_000),
        exceedsModelInputBudget("short", 10),
      ],
      capped: [capSummarizerInput(text, 0), capSummarizerInput(text, 1_000)],
      trace: [...g.trace],
    };
    expect(pin(rows)).toMatchSnapshot();
  });

  it("assertUsableCompactionSummary and billed usage", () => {
    const outcomes = [
      { text: "  enough text  ", finishReason: "stop" },
      { text: "   ", finishReason: "stop", reasoningText: "thinking" },
      { text: "cut", finishReason: "length" },
      { text: "y".repeat(COMPACTION_TRUNCATED_MIN_CHARS), finishReason: "length" },
    ].map((r) => {
      try {
        assertUsableCompactionSummary(MODEL, r, 42, 1536);
        return "ok";
      } catch (err) {
        return {
          name: (err as Error).name,
          message: (err as Error).message,
          isRejected: err instanceof CompactionSummaryRejectedError,
          fields: { ...(err as object) },
        };
      }
    });
    const rows = {
      outcomes,
      billed: [getBilledCompactionUsage(null), getBilledCompactionUsage("x"), getBilledCompactionUsage(new Error("e"))],
      trace: [...g.trace],
    };
    expect(pin(rows)).toMatchSnapshot();
  });
});

describe("compaction golden: proposeCompaction", () => {
  const msgs: ModelMessage[] = [
    { role: "user", content: "add retries" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "and tests" },
  ];
  const run = async (replies: Reply[], opts: { signal?: AbortSignal; messages?: ModelMessage[] } = {}) => {
    g.trace.length = 0;
    g.replies.length = 0;
    g.replies.push(...replies);
    let out: unknown;
    try {
      out = await proposeCompaction(MODEL, opts.messages ?? msgs, opts.signal, "cache-session-1");
    } catch (err) {
      out = { threw: (err as Error).message };
    }
    return { out, trace: [...g.trace] };
  };

  it("valid, rejected, empty, length, retry on deadline, stall, failure, abort, oversized", async () => {
    const valid = JSON.stringify({
      shouldCompact: true,
      reason: "long",
      actions: [{ messageIndex: 0, action: "keep", reason: "goal" }],
    });
    const aborted = new AbortController();
    aborted.abort(new Error("caller aborted"));
    const rows = [
      await run([{ text: `  ${valid}  `, usage: { outputTokens: 30 } }]),
      await run([{ text: "not json", finishReason: "stop", reasoningText: "hmm" }]),
      await run([{ text: "", finishReason: "stop" }]),
      await run([{ text: '{"shouldCompact": tr', finishReason: "length", usage: { outputTokens: 2048 } }]),
      await run([{ throws: "compaction proposer deadline exceeded after 30000ms" }, { text: valid }]),
      await run([{ throws: "request timeout" }, { throws: "Deadline hit again" }]),
      await run([{ throws: "provider 500" }]),
      await (async () => {
        vi.stubEnv("MUONROI_COMPACTION_PROPOSER_TIMEOUT_MS", "5000");
        return run([{ throws: "deadline exceeded" }, { text: "{}" }]);
      })(),
      await (async () => {
        const mid = new AbortController();
        return run([{ throws: "socket closed", abort: mid }], { signal: mid.signal });
      })(),
      await run([{ text: valid }], { signal: aborted.signal }),
      await run([{ text: valid }], { messages: [{ role: "user", content: filler("word", 520_000) }] }),
    ];
    expect(pin(rows)).toMatchSnapshot();
  });
});

describe("compaction golden: generateCompactionSummary", () => {
  const dup = filler("dup body", 2000);
  const run = async (prep: PreparedCompaction, replies: Reply[], custom?: string, model = MODEL) => {
    g.trace.length = 0;
    g.replies.length = 0;
    g.replies.push(...replies);
    let out: unknown;
    try {
      out = await generateCompactionSummary(model, prep, custom, undefined, "cache-session-2");
    } catch (err) {
      out = {
        threw: (err as Error).message,
        rejected: err instanceof CompactionSummaryRejectedError,
        billed: getBilledCompactionUsage(err),
      };
    }
    return { out, unconsumedReplies: g.replies.length, trace: [...g.trace] };
  };

  it("reuses the checkpoint without a model call when all remaining turns are protected", async () => {
    const prep = prepareCompaction(history(dup), "sys", settings)!;
    const previousSummary = "## Goal\nKeep the prior decisions";
    const result = await run(
      {
        ...prep,
        previousSummary,
        checkpointLedger: { workingRevision: 2 },
        messagesToSummarize: [],
        turnPrefixMessages: [],
      },
      [{ text: "## Goal\nUnwanted rewrite" }],
    );
    expect(result.unconsumedReplies).toBe(1);
    expect(result.trace).toEqual([]);
    expect(result.out).toMatchObject({ summary: previousSummary, usage: { promptTokens: 0, completionTokens: 0 } });
  });

  it("plain, update, custom focus, meta budget, usage with steps and cache", async () => {
    const split = prepareCompaction(history(dup), "sys", settings)!;
    const plain: PreparedCompaction = { ...split, isSplitTurn: false, turnPrefixMessages: [] };
    const meta: PreparedCompaction = {
      ...plain,
      messagesToSummarize: [
        { role: "user", content: "please evaluate the cli and debug it" },
        ...plain.messagesToSummarize,
      ],
    };
    const rows = [
      await run(plain, [{ text: "  ## Goal\nplain summary  " }]),
      await run(
        { ...plain, previousSummary: "earlier summary" },
        [{ text: "## Goal\nupdated" }],
        "  keep the http client  ",
      ),
      await run(meta, [
        {
          text: "## Goal\nmeta",
          usage: { inputTokens: 900, outputTokens: 50 },
          steps: [
            {
              usage: {
                inputTokens: 500,
                outputTokens: 20,
                inputTokenDetails: { cacheReadTokens: 300, cacheWriteTokens: 10 },
              },
            },
            {
              usage: { inputTokens: 400, outputTokens: 30 },
              providerMetadata: { anthropic: { cacheCreationInputTokens: 7 } },
            },
          ],
        },
      ]),
      await run({ ...plain, settings: { reserveTokens: 100, keepRecentTokens: 1 } }, [
        { text: "## Goal\nsmall reserve", usage: { promptTokens: 11, completionTokens: 3 } },
      ]),
      await run(plain, [{ text: "## Goal\nno usage", usage: "not-a-record" }]),
      // Non-reasoning model: the visible budget reaches the request unwidened.
      await run(
        { ...meta, settings: { reserveTokens: 2_000, keepRecentTokens: 1 } },
        [{ text: "## Goal\nmeta, small reserve" }],
        undefined,
        "grok-composer-2.5-fast",
      ),
      await run(
        { ...plain, settings: { reserveTokens: 2_000, keepRecentTokens: 1 } },
        [{ text: "## Goal\nsmall" }],
        undefined,
        "grok-composer-2.5-fast",
      ),
    ];
    expect(pin(rows)).toMatchSnapshot();
  });

  it("wider retry, its rejection, its provider throw, first rejection without retry", async () => {
    const split = prepareCompaction(history(dup), "sys", settings)!;
    const plain: PreparedCompaction = { ...split, isSplitTurn: false, turnPrefixMessages: [] };
    // A non-reasoning model: its first budget is below the declared ceiling, so a wider retry exists.
    const WIDE = "grok-composer-2.5-fast";
    const rows = [
      await run(
        plain,
        [
          {
            text: "",
            finishReason: "length",
            reasoningText: "r".repeat(500),
            usage: { inputTokens: 100, outputTokens: 4096 },
          },
          { text: "## Goal\nwider worked", usage: { inputTokens: 120, outputTokens: 900 } },
        ],
        undefined,
        WIDE,
      ),
      await run(
        plain,
        [
          { text: "", finishReason: "length", usage: { inputTokens: 100, outputTokens: 4096 } },
          { text: "short", finishReason: "length", usage: { inputTokens: 100, outputTokens: 8192 } },
        ],
        undefined,
        WIDE,
      ),
      await run(
        plain,
        [
          { text: "", finishReason: "length", usage: { inputTokens: 100, outputTokens: 4096 } },
          { throws: "provider down on retry" },
        ],
        undefined,
        WIDE,
      ),
      await run(
        { ...plain, checkpointLedger: { workingRevision: 2 } },
        [{ text: "", finishReason: "length", usage: { inputTokens: 100, outputTokens: 4024 } }],
        undefined,
        WIDE,
      ),
      await run(plain, [{ text: "", finishReason: "length", usage: { inputTokens: 100, outputTokens: 8000 } }]),
      await run(plain, [{ text: "", finishReason: "stop", usage: { inputTokens: 100, outputTokens: 7 } }]),
      await run(plain, [{ throws: "provider down" }]),
    ];
    expect(pin(rows)).toMatchSnapshot();
  });

  it("split turn halves, empty history half, one half failing, checkpoint ledger", async () => {
    const split = prepareCompaction(history(dup), "sys", settings)!;
    expect(split.isSplitTurn).toBe(true);
    const rows = [
      await run(split, [
        {
          text: "## Goal\nhistory half",
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            inputTokenDetails: { cacheReadTokens: 40, cacheWriteTokens: 5 },
          },
        },
        {
          text: "## Original Request\nprefix half",
          usage: { inputTokens: 80, outputTokens: 10, inputTokenDetails: { cacheReadTokens: 30 } },
        },
      ]),
      await run(split, [{ text: "## Goal\nhistory half" }, { throwsRaw: "raw string failure" }]),
      await run({ ...split, messagesToSummarize: [], previousSummary: "  prior  " }, [
        { text: "## Original Request\nonly prefix" },
      ]),
      await run({ ...split, messagesToSummarize: [] }, [{ text: "## Original Request\nonly prefix, no prior" }]),
      await run(split, [
        { text: "" },
        { text: "## Original Request\nprefix ok", usage: { inputTokens: 70, outputTokens: 9 } },
      ]),
      await run(
        { ...split, checkpointLedger: { workingRevision: 4, hasDelegationLedger: true } },
        [{ text: "## Goal\nledger\n## Current State\nrunning" }],
        "focus on tests",
      ),
    ];
    expect(pin(rows)).toMatchSnapshot();
  });
});
