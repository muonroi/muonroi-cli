/**
 * Golden for `CompactionRunner.compactForContext` (compaction-runner.ts) before its split by
 * responsibility (docs/superpowers/plans/2026-12-20-compaction-runner-split.md).
 *
 * One ordered side-effect trace per scenario: proposer and transport calls, ledger snapshots,
 * EE calls, transcript snapshot, hooks, DB writes (appendCompaction, setLatestCompactionShrink,
 * logInteraction), usage + cost rows, stall notices, status bar, compaction logs; then the final
 * view with its seqs and the persisted rows. Written once against the unsplit runner and never
 * edited by the move commits: a reorder or a dropped side effect turns it red.
 *
 * Only collaborators are faked (proposer, provider transport, EE client, transcript emit, cost
 * log); the summarizer chain, the cut point, the budget pass and storage run for real.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: the Agent's private compaction state is the seam (as in compaction-delegation-ledger.test.ts)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelMessage } from "ai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTestProviderFactories } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog } from "../../models/registry.js";

type TraceEntry = Record<string, unknown>;
const t = vi.hoisted(() => ({
  trace: [] as Array<Record<string, unknown>>,
  proposal: null as null | { shouldCompact: boolean; reason: string; actions: unknown[] },
  replies: new Map<string, Array<{ text: string; finishReason?: string; outputTokens?: number }>>(),
  faults: false,
}));

vi.mock("../../providers/streamed-generate.js", () => ({
  generateTextStreamed: vi.fn(async (args: { model: { modelId?: string }; maxOutputTokens?: number }) => {
    const modelId = String(args.model?.modelId ?? "unknown");
    t.trace.push({ transport: modelId, maxOutputTokens: args.maxOutputTokens });
    const queue = t.replies.get(modelId);
    const reply = queue?.length ? queue.shift()! : { text: `## Goal\nsummary from ${modelId}`, finishReason: "stop" };
    return {
      text: reply.text,
      finishReason: reply.finishReason ?? "stop",
      usage: { inputTokens: 1000, outputTokens: reply.outputTokens ?? 50, cachedInputTokens: 200 },
      toolCalls: [],
    };
  }),
}));

vi.mock("../compaction.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../compaction.js")>();
  return {
    ...actual,
    proposeCompaction: vi.fn(async (modelId: string, messages: readonly unknown[]) => {
      t.trace.push({ proposer: modelId, messages: messages.length });
      return t.proposal;
    }),
  };
});

vi.mock("../compact-request.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../compact-request.js")>();
  return {
    ...actual,
    getCompactionFocus: vi.fn(() => {
      if (t.faults) throw new Error("focus store unreadable");
      return actual.getCompactionFocus();
    }),
  };
});

vi.mock("../compaction-stall-notice.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../compaction-stall-notice.js")>();
  return {
    ...actual,
    markProposerStalled: vi.fn((message: string) => {
      t.trace.push({ stallNotice: message });
      actual.markProposerStalled(message);
    }),
  };
});

vi.mock("../../ee/intercept.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../ee/intercept.js")>();
  return {
    ...actual,
    getDefaultEEClient: () => ({
      promptStale: async (req: { state: { surfacedIds: string[] }; nextPromptMeta: Record<string, unknown> }) => {
        t.trace.push({ ee: "promptStale", surfacedIds: req.state.surfacedIds, trigger: req.nextPromptMeta.trigger });
        if (t.faults) throw new Error("ee down");
        return null;
      },
      extract: async (req: { transcript: string; meta: Record<string, unknown> }) => {
        t.trace.push({ ee: "extract", transcriptHead: req.transcript.slice(0, 60), meta: req.meta });
        if (t.faults) throw new Error("ee down");
        return null;
      },
      routeFeedback: async () => null,
    }),
    updateLastSurfacedState: vi.fn((ids: string[]) => {
      t.trace.push({ ee: "updateLastSurfacedState", ids });
      actual.updateLastSurfacedState(ids);
    }),
  };
});

vi.mock("../../ee/transcript-emit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../ee/transcript-emit.js")>();
  return {
    ...actual,
    emitTranscriptToDisk: vi.fn((messages: readonly unknown[], _sessionId: string | null, source: string) => {
      t.trace.push({ transcriptSnapshot: source, messages: messages.length });
      if (t.faults) throw new Error("disk full");
    }),
  };
});

vi.mock("../../usage/cost-log.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../usage/cost-log.js")>();
  return {
    ...actual,
    appendCostLog: vi.fn(async (entry: Record<string, unknown>) => {
      const { ts: _ts, durationMs: _d, ...rest } = entry;
      t.trace.push({ costRow: rest });
      if (t.faults) throw new Error("cost log locked");
    }),
  };
});

vi.mock("../../storage/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../storage/index.js")>();
  return {
    ...actual,
    appendCompaction: vi.fn((...args: Parameters<typeof actual.appendCompaction>) => {
      const [, firstKeptSeq, summary, tokensBefore, receipt] = args;
      t.trace.push({ db: "appendCompaction", firstKeptSeq, summaryHead: summary.slice(0, 80), tokensBefore, receipt });
      return actual.appendCompaction(...args);
    }),
    setLatestCompactionShrink: vi.fn((...args: Parameters<typeof actual.setLatestCompactionShrink>) => {
      t.trace.push({ db: "setLatestCompactionShrink", spec: args[1] });
      if (t.faults) throw new Error("db busy");
      return actual.setLatestCompactionShrink(...args);
    }),
    logInteraction: vi.fn((...args: Parameters<typeof actual.logInteraction>) => {
      t.trace.push({ db: "logInteraction", type: args[1], entry: args[2] });
      if (t.faults && args[1] === "compaction") throw new Error("log closed");
      return actual.logInteraction(...args);
    }),
  };
});

import { resetLastSurfacedState, updateLastSurfacedState } from "../../ee/intercept.js";
import { statusBarStore } from "../../state/status-bar-store.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import { appendMessages } from "../../storage/index.js";
import { logger } from "../../utils/logger.js";
import { __resetProactiveCompactForTests } from "../compact-request.js";
import { __resetCompactionModelCooldownForTests } from "../compaction-model-cooldown.js";
import { __resetProposerStallNoticeForTests } from "../compaction-stall-notice.js";
import type { DelegationLedgerEntry } from "../delegations.js";
import { Agent } from "../orchestrator.js";
import { WorkingContext } from "../working-context.js";

const MAIN_MODEL = "deepseek-v4-pro";
const RUNNING: DelegationLedgerEntry = {
  id: "steady-ivory-panda",
  agent: "general",
  description: "Wave 2: docs engine",
  status: "running",
  startedAt: "2026-11-04T02:07:34.000Z",
  writeScope: ["src/docs/**"],
  acknowledged: false,
};

let home: string;
beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});
beforeEach(() => {
  closeDatabase();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-runner-golden-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("MUONROI_CLI_HOME", path.join(home, ".muonroi-cli"));
  vi.stubEnv("MUONROI_BACKGROUND_CHILD", "");
  vi.stubEnv("MUONROI_EE_BASE_URL", "http://127.0.0.1:1");
  t.trace.length = 0;
  t.proposal = null;
  t.replies.clear();
  t.faults = false;
  __resetCompactionModelCooldownForTests();
  __resetProposerStallNoticeForTests();
  __resetProactiveCompactForTests();
  resetLastSurfacedState();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDatabase();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/**
 * Scrub run-specific values (session id, temp cwd) so the trace is stable. Logged `error`
 * strings keep their first line only: Node's "Require stack" tail names absolute paths.
 */
function scrub(value: unknown, sessionId: string): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, v) => {
      if (typeof v !== "string") return v;
      const text = key === "error" ? v.split("\n")[0]! : v;
      return text.split(sessionId).join("<sid>").split(home).join("<home>");
    }),
  );
}

function recordCollaborators(a: any): void {
  const realHook = a.fireHook.bind(a);
  vi.spyOn(a, "fireHook").mockImplementation(async (input: any, signal?: any) => {
    t.trace.push({ hook: input.hook_event_name, trigger: input.trigger, hasSignal: signal instanceof AbortSignal });
    if (t.faults) throw new Error("hook crashed");
    return realHook(input, signal);
  });
  const realUsage = a.recordUsage.bind(a);
  vi.spyOn(a, "recordUsage").mockImplementation(
    (usage: unknown, source?: unknown, model?: unknown, shape?: unknown) => {
      t.trace.push({ usage, source, model });
      return realUsage(usage, source, model, shape);
    },
  );
  const realSetState = statusBarStore.setState.bind(statusBarStore);
  vi.spyOn(statusBarStore, "setState").mockImplementation((patch: any) => {
    if (patch && "compaction_summary" in patch) t.trace.push({ statusBar: patch });
    return realSetState(patch);
  });
  const keep = (msg: string) => /compact|Compaction/i.test(msg);
  const strip = (ctx: unknown) => {
    if (!ctx || typeof ctx !== "object") return ctx;
    const { stack: _s, ...rest } = ctx as Record<string, unknown>;
    return rest;
  };
  vi.spyOn(logger, "file").mockImplementation((level: any, _ns: any, msg: string, ctx?: any) => {
    if (keep(msg)) t.trace.push({ log: level, msg, ctx: strip(ctx) });
  });
  for (const level of ["debug", "warn"] as const)
    vi.spyOn(logger, level).mockImplementation(((_ns: any, msg: string, ctx?: any) => {
      if (keep(msg)) t.trace.push({ log: level, msg, ctx: strip(ctx) });
    }) as any);
}

function makeAgent(opts: { role?: "orchestrator" | "infrastructure"; ledger?: DelegationLedgerEntry[] } = {}) {
  const agent = new Agent("sk-dummy", undefined, MAIN_MODEL, undefined, {
    persistSession: true,
    executionRole: "infrastructure",
  });
  const a = agent as any;
  vi.spyOn(a.bash, "getCwd").mockReturnValue(home);
  if (opts.role) a.executionRole = opts.role;
  a.delegations = {
    list: vi.fn(async () => {
      t.trace.push({ delegationsList: true });
      return [];
    }),
    ledgerSnapshot: vi.fn(async () => {
      t.trace.push({ ledgerSnapshot: (opts.ledger ?? []).map((e) => e.id) });
      return opts.ledger ?? [];
    }),
  };
  return { agent, a };
}

function seed(a: any, messages: ModelMessage[]): void {
  a.getConversationForTest().restore(messages, appendMessages(a.getSessionId(), messages));
}

function longConversation(pairs: number, tag: string): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (let i = 0; i < pairs; i++) {
    out.push({ role: "user", content: `${tag} question ${i}: ${"detail ".repeat(400)}` });
    out.push({ role: "assistant", content: `${tag} answer ${i}: ${"context ".repeat(400)}` });
  }
  return out;
}

/** Tool-heavy turns (reasoning + tool result) so the host budget pass has bulk to shrink. */
function toolTurns(count: number): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (let i = 0; i < count; i++)
    out.push(
      { role: "user", content: `Question ${i}` },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: `REASONING_${i} ${"think ".repeat(1500)}` },
          { type: "tool-call", toolCallId: `call_${i}`, toolName: "read_file", input: { path: `f${i}.ts` } },
        ],
      } as ModelMessage,
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `call_${i}`,
            toolName: "read_file",
            output: { type: "text", value: `RESULT_${i} ${"payload ".repeat(1500)}` },
          },
        ],
      } as ModelMessage,
      { role: "assistant", content: `Answer ${i}: ${"context ".repeat(300)}` },
    );
  return out;
}

function finalView(a: any): string[] {
  const conversation = a.getConversationForTest();
  return conversation.view().map((m: ModelMessage, i: number) => {
    const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    return `${conversation.seqAt(i)}|${m.role}|${content.slice(0, 70).replace(/\s+/g, " ")}`;
  });
}

function rows(sessionId: string) {
  const db = getDatabase();
  return {
    compactions: db
      .prepare("SELECT * FROM compactions WHERE session_id = ? ORDER BY id")
      .all(sessionId)
      .map((r: any) => {
        const { id: _i, session_id: _s, created_at: _c, summary, ...rest } = r;
        return { ...rest, summaryHead: String(summary).slice(0, 80), summaryLength: String(summary).length };
      }),
    usage: db
      .prepare(
        "SELECT source, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens FROM usage_events WHERE session_id = ? ORDER BY id",
      )
      .all(sessionId),
    interactions: db
      .prepare(
        "SELECT event_type, event_subtype, metadata_json FROM interaction_logs WHERE session_id = ? AND event_type = 'compaction' ORDER BY id",
      )
      .all(sessionId),
  };
}

async function compact(a: any, window: number, force: boolean, system = "You are a helpful assistant.") {
  return a.compactForContext("deepseek", system, window, new AbortController().signal, undefined, force);
}

async function settle(): Promise<void> {
  // Fire-and-forget catches (EE, cost log) run on later microtasks.
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

function snapshot(a: any, result: unknown): TraceEntry {
  const sid = a.getSessionId();
  return scrub(
    { result, trace: t.trace, view: finalView(a), rows: rows(sid), stats: a.getCompactionStats() },
    sid,
  ) as TraceEntry;
}

describe("compactForContext golden trace", () => {
  it("no session: returns false and touches nothing", async () => {
    const agent = new Agent("sk-dummy", undefined, MAIN_MODEL, undefined, {
      persistSession: false,
      executionRole: "infrastructure",
    });
    const a = agent as any;
    recordCollaborators(a);
    expect(await compact(a, 8000, true)).toBe(false);
    expect(t.trace).toEqual([]);
  });

  it("pruning-only exit writes one context_pruning row and makes no summary call", async () => {
    vi.stubEnv("MUONROI_PROGRESSIVE_CONTEXT", "1");
    const { a } = makeAgent();
    const source: ModelMessage[] = [];
    for (let i = 0; i < 12; i++)
      source.push(
        { role: "user", content: `Closed task ${i}` },
        { role: "assistant", content: `STALE_TASK_${i} ${"old log ".repeat(1500)}` },
      );
    source.push({ role: "user", content: "CURRENT_TASK" });
    const w = new WorkingContext(a.getSessionId(), home, source);
    const archive = [0, 8].flatMap((offset) =>
      w
        .inspect(offset)
        .turns.filter((turn) => !turn.protected.length)
        .map((turn) => ({ turn_id: turn.id, reason: "Completed unrelated task" })),
    );
    const receipt = w.update({
      action: "update",
      expected_revision: 0,
      task_id: "current",
      goal: "Only current work",
      decisions: ["CURRENT_DECISION"],
      open_items: ["OPEN"],
      archive,
    });
    source.push(
      {
        role: "assistant",
        content: [{ type: "tool-call", toolName: "context_load", toolCallId: "ws", input: { topic: "working_set" } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "context_load",
            toolCallId: "ws",
            output: { type: "text", value: JSON.stringify(receipt) },
          },
        ],
      },
    );
    seed(a, source);
    const protection = vi.spyOn(a, "getContextProtection");
    recordCollaborators(a);
    const result = await compact(a, 1_000_000, false);
    await settle();
    expect(protection).toHaveBeenCalledTimes(1);
    expect(snapshot(a, result)).toMatchSnapshot();
  });

  it("proposer declines, and the heuristic declines when the proposer is unavailable", async () => {
    const { a } = makeAgent();
    seed(a, longConversation(20, "decline"));
    recordCollaborators(a);
    t.proposal = { shouldCompact: false, reason: "plenty of room", actions: [] };
    const declined = await compact(a, 8000, false);
    t.proposal = null;
    const heuristic = await compact(a, 190_000, false);
    await settle();
    expect(snapshot(a, { declined, heuristic })).toMatchSnapshot();
  });

  it("nothing older than the kept tail: logs and returns false after the first ledger snapshot", async () => {
    const { a } = makeAgent({ role: "orchestrator", ledger: [RUNNING] });
    seed(a, [
      { role: "user", content: "only request" },
      { role: "assistant", content: "only answer" },
    ]);
    recordCollaborators(a);
    const result = await compact(a, 8000, true);
    await settle();
    expect(snapshot(a, result)).toMatchSnapshot();
  });

  it("full path: rejected compact summary billed, main-model fallback, ledger reconcile, pins, hooks, EE", async () => {
    const { a } = makeAgent({ role: "orchestrator", ledger: [RUNNING] });
    const conversation = longConversation(30, "first");
    seed(a, conversation);
    // Pin an old user message (seq 3) that the cut point summarizes away.
    a._pinnedSeqs.add(a.getConversationForTest().seqAt(2));
    updateLastSurfacedState(["prior-suggestion"]);
    recordCollaborators(a);
    const compactModel = a._resolveCompactModel();
    expect(compactModel).not.toBe(MAIN_MODEL);
    // The compact model returns an empty, length-capped summary (billed, then rejected).
    t.replies.set(compactModel, [
      { text: "", finishReason: "length", outputTokens: 4096 },
      { text: "", finishReason: "length", outputTokens: 4096 },
    ]);
    t.proposal = { shouldCompact: true, reason: "history is long", actions: [] };
    const first = await compact(a, 8000, false);
    await settle();
    expect(snapshot(a, first)).toMatchSnapshot("first compaction (auto)");

    // Second compaction this session: the compact model is cooling down, iteration 2.
    t.trace.length = 0;
    const more = longConversation(30, "second");
    const conv = a.getConversationForTest();
    const seqs = appendMessages(a.getSessionId(), more);
    conv.restore([...conv.view(), ...more], [...conv.seqs(), ...seqs]);
    t.proposal = null;
    const second = await compact(a, 8000, true);
    await settle();
    expect(snapshot(a, second)).toMatchSnapshot("second compaction (manual, cooldown)");

    // resetForNewSession replaces the stats object: the next checkpoint id is 1 again.
    t.trace.length = 0;
    a.compaction.resetForNewSession();
    const third = longConversation(30, "third");
    const seqs3 = appendMessages(a.getSessionId(), third);
    conv.restore([...conv.view(), ...third], [...conv.seqs(), ...seqs3]);
    const reset = await compact(a, 8000, true);
    await settle();
    const traced = t.trace.filter((e) => "ee" in e || "costRow" in e || "statusBar" in e);
    expect(scrub({ reset, traced }, a.getSessionId())).toMatchSnapshot("after resetForNewSession");
  });

  it("mechanical stub when both summarizers fail", async () => {
    const { a } = makeAgent();
    seed(a, longConversation(30, "mech"));
    recordCollaborators(a);
    const compactModel = a._resolveCompactModel();
    const empty = { text: "", finishReason: "length", outputTokens: 512 };
    t.replies.set(compactModel, [empty, empty]);
    t.replies.set(MAIN_MODEL, [empty, empty]);
    const result = await compact(a, 8000, true);
    await settle();
    expect(snapshot(a, result)).toMatchSnapshot();
  });

  it("single-model chain: the compact model is the main model, so a failure goes straight to the stub", async () => {
    const probe = makeAgent().a;
    const compactModel = probe._resolveCompactModel();
    const agent = new Agent("sk-dummy", undefined, compactModel, undefined, {
      persistSession: true,
      executionRole: "infrastructure",
    });
    const a = agent as any;
    vi.spyOn(a.bash, "getCwd").mockReturnValue(home);
    expect(a._resolveCompactModel()).toBe(compactModel);
    const messages: ModelMessage[] = [
      { role: "user", content: "   " },
      { role: "assistant", content: "pinned assistant note" },
      ...longConversation(30, "single"),
    ];
    seed(a, messages);
    // Pins the re-injection skips: a blank user message and a non-user message.
    const conv = a.getConversationForTest();
    a._pinnedSeqs.add(conv.seqAt(0));
    a._pinnedSeqs.add(conv.seqAt(1));
    recordCollaborators(a);
    t.replies.set(compactModel, [
      { text: "", finishReason: "length", outputTokens: 256 },
      { text: "", finishReason: "length", outputTokens: 256 },
    ]);
    const result = await compact(a, 8000, true);
    await settle();
    expect(snapshot(a, result)).toMatchSnapshot();
  });

  it("budget pass shrinks the retained history and persists the shrink spec; pins are never dropped", async () => {
    const { a } = makeAgent();
    seed(a, toolTurns(40));
    // A pin inside the kept tail (neverDrop) and one summarized away (re-injected).
    const conv = a.getConversationForTest();
    a._pinnedSeqs.add(conv.seqAt(conv.length - 8));
    a._pinnedSeqs.add(conv.seqAt(0));
    recordCollaborators(a);
    const result = await compact(a, 30_000, true);
    await settle();
    expect(snapshot(a, result)).toMatchSnapshot();
  });

  it("every fail-open path logs and the compaction still completes", async () => {
    const { a } = makeAgent();
    seed(a, toolTurns(40));
    updateLastSurfacedState(["prior-suggestion"]);
    recordCollaborators(a);
    // A billed, rejected compact-model summary so the rejected cost-row catch runs too.
    t.replies.set(a._resolveCompactModel(), [
      { text: "", finishReason: "length", outputTokens: 512 },
      { text: "", finishReason: "length", outputTokens: 512 },
    ]);
    t.faults = true;
    const result = await compact(a, 30_000, true);
    await settle();
    expect(snapshot(a, result)).toMatchSnapshot();
  });
});
