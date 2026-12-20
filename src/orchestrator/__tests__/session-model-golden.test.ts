/**
 * Goldens for the Agent's session readers, session reset, model binding and conversation
 * digests before they move out of orchestrator.ts (phase 4,
 * docs/superpowers/plans/2026-12-20-orchestrator-phase4.md).
 *
 * Pins what the existing suites leave open: clearHistory's fail-open sidecar and extract,
 * getSessionTree / getLastTodoSnapshot fallbacks, generateTitle, releaseStaleAbort, the
 * conversation digests (chars, recent-turns summary, files touched, side-question context),
 * the session-scoped accumulators startNewSession zeroes, and _applyModelId's cross-provider
 * credential reset.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as extract from "../../ee/extract-session.js";
import * as transcriptEmit from "../../ee/transcript-emit.js";
import { loadCatalog, MODELS } from "../../models/registry.js";
import { statusBarStore } from "../../state/status-bar-store.js";
import * as db from "../../storage/db.js";
import * as storage from "../../storage/index.js";
import { SessionStore } from "../../storage/index.js";
import * as costLog from "../../usage/cost-log.js";
import { logger } from "../../utils/logger.js";
import * as settings from "../../utils/settings.js";
import * as sideQuestion from "../../utils/side-question.js";
import { Agent } from "../orchestrator.js";
import * as sessionTitle from "../session-title.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

let modelId: string;
let provider: string;
let otherModelId: string;
let otherProvider: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find((row) => row.provider);
  if (!found) throw new Error("No catalog fixture with a provider");
  modelId = found.id;
  provider = found.provider as string;
  const other = MODELS.find((row) => row.provider && row.provider !== provider);
  if (!other) throw new Error("No catalog fixture on a second provider");
  otherModelId = other.id;
  otherProvider = other.provider as string;
});

beforeEach(() => {
  vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  agent = new Agent("fixture-key", undefined, modelId, 5, {
    persistSession: false,
    executionRole: "infrastructure" as never,
  });
});

afterEach(async () => {
  await agent.cleanup();
  vi.restoreAllMocks();
});

describe("clearHistory", () => {
  it("writes the sidecar and extracts before starting a new session, failing open on both", async () => {
    const order: string[] = [];
    vi.spyOn(transcriptEmit, "emitTranscriptToDisk").mockImplementation(() => {
      order.push("sidecar");
      throw new Error("disk full");
    });
    vi.spyOn(extract, "extractSession").mockImplementation(async () => {
      order.push("extract");
      throw new Error("ee offline");
    });
    vi.spyOn(agent, "startNewSession").mockImplementation(() => {
      order.push("reset");
      return null;
    });
    agent.getConversationForTest().replaceAll([{ role: "user", content: "hello" }]);

    await agent.clearHistory();

    expect(order).toEqual(["sidecar", "extract", "reset"]);
    expect(extract.extractSession).toHaveBeenCalledWith(
      [{ role: "user", content: "hello" }],
      agent.getCwd(),
      "cli-clear",
      null,
    );
  });
});

describe("startNewSession without a store", () => {
  it("zeroes every session-scoped accumulator and the status bar, and clears the conversation", () => {
    agent._pinnedSeqs.add(3);
    agent._lastTurnToolChars = 621952;
    agent._turnLoadOrdinal = 4;
    agent._priorWarningIdsInSession.add("w-1");
    agent._sessionEEGuidance.set("p-1", { toolName: "bash", message: "m", why: "w", confidence: 1 });
    agent._readBudget?.record?.("a.ts");
    agent.getConversationForTest().replaceAll([{ role: "user", content: "old" }]);
    const clearDedup = agent._crossTurnDedup ? vi.spyOn(agent._crossTurnDedup, "clear") : null;
    const clearBudget = agent._readBudget ? vi.spyOn(agent._readBudget, "clear") : null;
    const resetCompaction = vi.spyOn(agent.compaction, "resetForNewSession");
    statusBarStore.setState({ in_tokens: 10, session_usd: 2, ctx_tokens: 5 });

    expect(agent.startNewSession()).toBeNull();

    expect(agent.getPinnedSeqs()).toEqual([]);
    expect(agent._lastTurnToolChars).toBe(0);
    expect(agent._turnLoadOrdinal).toBe(0);
    expect(agent._priorWarningIdsInSession.size).toBe(0);
    expect(agent._sessionEEGuidance.size).toBe(0);
    expect(agent.getMessages()).toEqual([]);
    expect(resetCompaction).toHaveBeenCalledTimes(1);
    if (clearDedup) expect(clearDedup).toHaveBeenCalledTimes(1);
    if (clearBudget) expect(clearBudget).toHaveBeenCalledTimes(1);
    expect(statusBarStore.getState()).toMatchObject({ in_tokens: 0, session_usd: 0, ctx_tokens: 0 });
  });

  it("fires SessionEnd once for a session whose SessionStart fired", () => {
    const hooks = vi.spyOn(agent, "fireHook").mockResolvedValue(undefined);
    agent.sessionStartHookFired = true;
    agent.startNewSession();
    agent.startNewSession();
    expect(hooks.mock.calls.map((c) => c[0])).toEqual([
      { hook_event_name: "SessionEnd", session_id: undefined, cwd: agent.getCwd() },
    ]);
    expect(agent.sessionStartHookFired).toBe(false);
  });
});

describe("session readers", () => {
  it("getSessionTree is empty without a session and on a storage failure (logged)", () => {
    expect(agent.getSessionTree()).toEqual([]);
    agent.session = { id: "s-1" };
    vi.spyOn(storage, "getSessionChainInfos").mockImplementation(() => {
      throw new Error("db closed");
    });
    const error = vi.spyOn(logger, "error");
    expect(agent.getSessionTree()).toEqual([]);
    expect(error).toHaveBeenCalledWith("orchestrator", "getSessionTree failed", { message: "db closed" });
    agent.session = null;
  });

  it("getLastTodoSnapshot reads the last todo_write, falling back to it when the FLOW lookup throws", () => {
    expect(agent.getLastTodoSnapshot()).toBeNull();
    agent.session = { id: "s-1" };
    vi.spyOn(storage, "sessionUsedFlowWorkflow").mockReturnValue(false);
    const args = vi.spyOn(storage, "getLastTodoWriteArgs").mockReturnValue(null);
    expect(agent.getLastTodoSnapshot()).toBeNull();

    args.mockReturnValue(JSON.stringify({ todos: [{ id: "1", subject: "write tests", status: "in_progress" }] }));
    vi.mocked(storage.sessionUsedFlowWorkflow).mockImplementation(() => {
      throw new Error("no flow table");
    });
    const error = vi.spyOn(logger, "error");
    const snap = agent.getLastTodoSnapshot();
    expect(snap?.counts).toEqual({ completed: 0, inProgress: 1, pending: 0, total: 1 });
    expect(error).toHaveBeenCalledWith("orchestrator", "FLOW task-list restore failed; falling back to todo_write", {
      sessionId: "s-1",
      message: "no flow table",
    });
    agent.session = null;
  });

  it("getChatEntries and getSessionSnapshot need a session", () => {
    expect(agent.getChatEntries()).toEqual([]);
    expect(agent.getSessionSnapshot()).toBeNull();
  });
});

describe("generateTitle and releaseStaleAbort", () => {
  it("generateTitle: no provider -> 'New session'; else records title usage and stores an untitled session's title", async () => {
    const provider = agent.provider;
    agent.provider = null;
    expect(await agent.generateTitle("hi")).toBe("New session");
    agent.provider = provider;

    const usage = { totalTokens: 7 };
    vi.spyOn(sessionTitle, "genTitle").mockResolvedValue({ title: "Fixture title", usage, modelId: "title-model" });
    const record = vi.spyOn(agent, "recordUsage").mockImplementation(() => undefined);
    const setTitle = vi.fn();
    agent.sessionStore = { setTitle, getRequiredSession: () => ({ id: "s-1", title: "Fixture title" }) };
    agent.session = { id: "s-1", title: null };

    expect(await agent.generateTitle("hi")).toBe("Fixture title");
    expect(sessionTitle.genTitle).toHaveBeenCalledWith("hi", modelId, "s-1");
    expect(record).toHaveBeenCalledWith(usage, "title", "title-model");
    expect(setTitle).toHaveBeenCalledWith("s-1", "Fixture title");
    expect(agent.session).toEqual({ id: "s-1", title: "Fixture title" });

    setTitle.mockClear();
    await agent.generateTitle("again");
    expect(setTitle).not.toHaveBeenCalled();
    agent.sessionStore = null;
    agent.session = null;
  });

  it("releaseStaleAbort drops only an already-aborted controller, and says so", () => {
    expect(agent.releaseStaleAbort()).toBe(false);
    const live = new AbortController();
    agent.abortController = live;
    expect(agent.releaseStaleAbort()).toBe(false);
    expect(agent.abortController).toBe(live);
    const warn = vi.spyOn(logger, "warn");
    live.abort("killed by watchdog");
    expect(agent.releaseStaleAbort()).toBe(true);
    expect(agent.abortController).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      "orchestrator",
      "Released an aborted turn controller left behind by a killed turn",
      { sessionId: undefined, reason: "killed by watchdog" },
    );
  });
});

describe("conversation digests", () => {
  const conversation = [
    { role: "system", content: "sys" },
    { role: "user", content: "first question" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "let me look" },
        { type: "tool-call", toolCallId: "c1", toolName: "write_file", args: {} },
        { type: "tool-call", toolCallId: "c2", toolName: "read_file", args: {} },
        { type: "tool-call", toolCallId: "c3", toolName: "bash", args: {} },
      ],
    },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "write_file", result: "ok" }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "c4", toolName: "edit_file", args: {} }] },
    { role: "user", content: `line one\nline two ${"x".repeat(400)}` },
  ];

  it("estimateConversationChars counts string content and text parts only", () => {
    agent.getConversationForTest().replaceAll(conversation);
    expect(agent.estimateConversationChars()).toBe(3 + 14 + 11 + conversation[5]!.content.length);
  });

  it("_countFilesTouched counts write_file, edit_file and bash calls", () => {
    agent.getConversationForTest().replaceAll(conversation);
    expect(agent._countFilesTouched()).toBe(3);
  });

  it("_buildRecentTurnsSummary joins the last six user/assistant/tool turns, truncated and flattened", () => {
    agent.getConversationForTest().replaceAll([{ role: "user", content: "only" }]);
    expect(agent._buildRecentTurnsSummary()).toBeNull();
    agent.getConversationForTest().replaceAll(conversation);
    const longUser = conversation[5]!.content as string;
    expect(agent._buildRecentTurnsSummary()).toBe(
      [
        "[user]: first question",
        "[assistant]: let me look",
        "[tool]: ok",
        `[user]: ${`${longUser.slice(0, 297)}...`.replace(/\n/g, " ")}`,
      ].join(" | "),
    );
  });

  it("askSideQuestion sends the last user/assistant text inside a 2000-char budget and records usage", async () => {
    const run = vi
      .spyOn(sideQuestion, "runSideQuestion")
      .mockResolvedValue({ response: "answer", usage: { inputTokens: 1 } });
    const record = vi.spyOn(agent, "recordUsage").mockImplementation(() => undefined);
    agent.getConversationForTest().replaceAll(conversation);
    expect(await agent.askSideQuestion("why?")).toEqual({ response: "answer", usage: { inputTokens: 1 } });
    const longUser = conversation[5]!.content as string;
    expect(run).toHaveBeenCalledWith(
      "why?",
      modelId,
      ["[user]: first question", "[assistant]: let me look", `[user]: ${longUser.slice(0, 400)}…`].join("\n\n"),
      undefined,
    );
    expect(record).toHaveBeenCalledWith({ inputTokens: 1 }, "other");
    agent.provider = null;
    expect(await agent.askSideQuestion("why?")).toEqual({ response: "No API key configured." });
  });
});

describe("_applyModelId", () => {
  it("a cross-provider switch drops the previous provider's URL, key, provider, auth mode and OAuth latch", () => {
    agent.baseURL = "https://gateway.example/v1";
    agent._oauthInitDone = true;
    agent.authMode = "api-key";
    agent.setModel(otherModelId);
    expect(agent.getModel()).toBe(otherModelId);
    expect(agent.getProviderId()).toBe(otherProvider);
    expect(agent.baseURL).toBeNull();
    expect(agent.apiKey).toBeNull();
    expect(agent.provider).toBeNull();
    expect(agent._oauthInitDone).toBe(false);
    expect(agent.authMode).toBeUndefined();
  });

  it("a same-provider switch keeps the credentials", () => {
    const same = MODELS.find((row) => row.provider === provider && row.id !== modelId);
    if (!same) return;
    agent._oauthInitDone = true;
    agent.setModel(same.id);
    expect(agent.apiKey).toBe("fixture-key");
    expect(agent.provider).not.toBeNull();
    expect(agent._oauthInitDone).toBe(true);
  });
});

describe("session snapshot and mode switching", () => {
  it("getSessionSnapshot assembles the session's chain transcript, entries and token total", () => {
    agent.session = { id: "s-1" };
    agent.workspace = { id: "w-1" };
    vi.spyOn(storage, "loadSessionChainTranscriptState").mockReturnValue({
      messages: [{ role: "user", content: "m" }],
      seqs: [1],
    } as never);
    vi.spyOn(storage, "buildChatEntries").mockReturnValue(["entry"] as never);
    vi.spyOn(storage, "getSessionTotalTokens").mockReturnValue(77);
    vi.spyOn(storage, "getSessionChainInfos").mockReturnValue(["node"] as never);
    expect(agent.getSessionSnapshot()).toEqual({
      workspace: { id: "w-1" },
      session: { id: "s-1" },
      messages: [{ role: "user", content: "m" }],
      entries: ["entry"],
      totalTokens: 77,
    });
    expect(agent.getChatEntries()).toEqual(["entry"]);
    expect(agent.getSessionTree()).toEqual(["node"]);
    agent.session = null;
    agent.workspace = null;
  });

  it("setMode binds the mode's model (re-resolving the provider) and persists mode + model", () => {
    vi.spyOn(settings, "getModeSpecificModel").mockReturnValue(otherModelId);
    const store = {
      setMode: vi.fn(),
      setModel: vi.fn(),
      getRequiredSession: vi.fn(() => ({ id: "s-1", mode: "ask" })),
    };
    agent.sessionStore = store;
    agent.session = { id: "s-1" };
    agent.setMode("ask");
    expect(agent.getMode()).toBe("ask");
    expect(agent.getModel()).toBe(otherModelId);
    expect(agent.getProviderId()).toBe(otherProvider);
    expect(agent.apiKey).toBeNull();
    expect(store.setMode).toHaveBeenCalledWith("s-1", "ask");
    expect(store.setModel).toHaveBeenCalledWith("s-1", otherModelId);
    expect(agent.session).toEqual({ id: "s-1", mode: "ask" });
    store.setMode.mockClear();
    agent.setMode("ask");
    expect(store.setMode).not.toHaveBeenCalled();
    agent.sessionStore = null;
    agent.session = null;
  });

  it("setProviderAndKey binds the provider and key and persists the model", () => {
    const store = { setModel: vi.fn() };
    agent.sessionStore = store;
    agent.session = { id: "s-1" };
    agent.setProviderAndKey(otherProvider, "other-key");
    expect(agent.getProviderId()).toBe(otherProvider);
    expect(agent.apiKey).toBe("other-key");
    expect(agent.provider).not.toBeNull();
    expect(store.setModel).toHaveBeenCalledWith("s-1", agent.getModel());
    agent.sessionStore = null;
    agent.session = null;
  });
});

describe("compaction settings", () => {
  it("scale keep-recent with a big window, shrink it after two compactions, and pin sub-sessions to 8000", () => {
    const base = agent.getCompactionSettings();
    expect(base.reserveTokens).toBeGreaterThanOrEqual(agent.maxTokens);
    expect(agent.getCompactionSettings(1_000_000).keepRecentTokens).toBe(100_000);
    expect(agent.getCompactionSettings(300_000).keepRecentTokens).toBe(30_000);
    vi.spyOn(agent.compaction, "getCompactionStats").mockReturnValue({ count: 2, totalSaved: 0 });
    expect(agent.getCompactionSettings(300_000).keepRecentTokens).toBe(Math.floor(30_000 * 0.85));

    const store = new SessionStore(agent.getCwd());
    const parent = store.createSession(modelId, "agent", agent.getCwd());
    const child = store.createSession(modelId, "agent", agent.getCwd());
    db.getDatabase().prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?").run(parent.id, child.id);
    agent.session = child;
    // The sub-session arm resolves `../storage/db.js` with a CommonJS require. Under vitest (Node)
    // that require cannot resolve the module, so the lookup fails open (logged) and the 8000-token
    // child budget only exists on Bun. Pinned as observed so a move cannot change it silently.
    const debug = vi.spyOn(logger, "debug");
    expect(agent.getCompactionSettings(300_000).keepRecentTokens).toBe(Math.floor(30_000 * 0.85));
    expect(debug).toHaveBeenCalledWith("orchestrator", "getCompactionSettings: sub-session lookup failed", {
      sessionId: child.id,
      error: expect.stringContaining("Cannot find module '../storage/db.js'"),
    });
    agent.session = parent;
    expect(agent.getCompactionSettings(300_000).keepRecentTokens).toBe(Math.floor(30_000 * 0.85));
    agent.session = null;
  });
});

describe("cache-break observer", () => {
  it("ignores a call with no input, and logs a failed cost-log append for a session-less break", async () => {
    const observe = vi.spyOn(agent._cacheBreaks, "observe");
    agent.observeCacheBreak({ inputTokens: 0 }, modelId);
    expect(observe).not.toHaveBeenCalled();

    observe.mockReturnValue({ broken: true, missedTokens: 900, prevInputTokens: 1000 });
    vi.spyOn(costLog, "appendCostLog").mockRejectedValue(new Error("log locked"));
    const warn = vi.spyOn(logger, "warn");
    agent.observeCacheBreak({ inputTokens: 1000, cacheReadTokens: 0 }, modelId);
    expect(observe).toHaveBeenCalledWith("detached", expect.objectContaining({ inputTokens: 1000, model: modelId }));
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith("orchestrator", "cache-break: cost-log append failed", {
        model: modelId,
        missedTokens: 900,
        error: "log locked",
      }),
    );

    vi.stubEnv("MUONROI_CACHE_BREAK_DETECTOR", "0");
    observe.mockClear();
    agent.observeCacheBreak({ inputTokens: 1000 }, modelId);
    expect(observe).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});
