import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockModel, textOnlyStream } from "../../agent-harness/mock-model.js";
import { loadCatalog } from "../../models/registry.js";
import { createCompactionSummaryMessage, isCompactionSummaryMessage } from "../compaction.js";
import { Agent } from "../orchestrator.js";

// Mock generateText from 'ai'
const mockGenerateText = vi.fn().mockResolvedValue({ text: "Mocked parent advice response" });
vi.mock("ai", async (importOriginal) => {
  // Preserve the real module — notably `streamText`, which consultParentSession now
  // drives via generateTextStreamed (orchestrator.ts:3808) against the installed mock
  // model. A wholesale replacement dropped `streamText`, so the consult path threw
  // "No streamText export" inside withTurnWatchdog. Override only the two exports
  // under test. Mirrors the `{ ...actual, streamText }` pattern in
  // council/stream-liveness.test.ts.
  const actual = await importOriginal<typeof import("ai")>();
  return {
    ...actual,
    generateText: (...args: any[]) => mockGenerateText(...args),
    // Bước-2 metered gate wraps the resolved model via wrapLanguageModel; this
    // mock must expose it. Identity passthrough — metering is not under test here.
    wrapLanguageModel: ({ model }: { model: unknown }) => model,
  };
});

// 1. Mock classifySubSessionAction
const mockClassifySubSessionAction = vi.fn();
// Round 4 (G9): relatedness classifier for the resume-vs-fork decision.
// Defaults to "related" so a plain resume scenario still resumes without
// every test in this file having to opt in explicitly; the two tests that
// specifically exercise unrelated-forks-fresh override it per-case.
const mockClassifySubSessionRelatedness = vi.fn().mockResolvedValue({ related: true, confidence: 0.9 });
vi.mock("../../pil/llm-classify.js", () => {
  return {
    classifySubSessionAction: (...args: any[]) => (mockClassifySubSessionAction as any).apply(null, args),
    classifySubSessionRelatedness: (...args: any[]) => (mockClassifySubSessionRelatedness as any).apply(null, args),
  };
});

// Mock deliberateCompact
const mockDeliberateCompact = vi.fn().mockResolvedValue({
  summary: "Compact summary",
  tokensBeforeCompress: 100,
});
vi.mock("../../flow/compaction/index.js", () => {
  return {
    deliberateCompact: (...args: any[]) => (mockDeliberateCompact as any).apply(null, args),
  };
});

// 2. Mock DB
const mockDb = {
  prepare: vi.fn().mockReturnValue({
    run: vi.fn().mockReturnValue({ changes: 1 }),
    get: vi.fn(),
    all: vi.fn().mockReturnValue([]),
  }),
};

vi.mock("../../storage/db.js", () => {
  return {
    getDatabase: () => mockDb,
  };
});

// 3. Mock Storage/Transcript module functions
const mockLoadLatestCompaction = vi.fn();
const mockGetNextMessageSequence = vi.fn(() => 1);
const mockAppendCompaction = vi.fn();
const mockLoadTranscriptState = vi.fn();
const persistedChildTurns = new Map<string, { messages: any[]; seqs: number[] }>();
const mockAppendMessages = vi.fn((sessId, msgs) => msgs.map((_: any, idx: number) => idx + 100));
const mockMarkMessageCompleted = vi.fn();

vi.mock("../../storage/transcript.js", () => {
  return {
    loadLatestCompaction: (...args: any[]) => (mockLoadLatestCompaction as any).apply(null, args),
    getNextMessageSequence: (...args: any[]) => (mockGetNextMessageSequence as any).apply(null, args),
    appendCompaction: (...args: any[]) => (mockAppendCompaction as any).apply(null, args),
    loadTranscriptState: (...args: any[]) =>
      persistedChildTurns.get(args[0]) ?? (mockLoadTranscriptState as any).apply(null, args),
    appendMessages: (...args: any[]) => (mockAppendMessages as any).apply(null, args),
    markMessageCompleted: (...args: any[]) => (mockMarkMessageCompleted as any).apply(null, args),
    buildChatEntries: vi.fn(() => []),
    getLastTodoWriteArgs: vi.fn(() => null),
    loadTranscript: vi.fn(() => []),
  };
});

// 4. Mock the main storage index barrel file
const parentSessionState = {
  messages: [{ role: "user" as const, content: "Hello parent" }],
  seqs: [1],
};

vi.mock("../../storage/index.js", () => {
  return {
    appendCompaction: (...args: any[]) => (mockAppendCompaction as any).apply(null, args),
    appendMessages: (...args: any[]) => (mockAppendMessages as any).apply(null, args),
    getNextMessageSequence: (...args: any[]) => (mockGetNextMessageSequence as any).apply(null, args),
    loadSessionChainTranscriptState: (...args: any[]) => (mockLoadTranscriptState as any).apply(null, args),
    loadTranscriptState: (...args: any[]) =>
      persistedChildTurns.get(args[0]) ?? (mockLoadTranscriptState as any).apply(null, args),
    loadTranscript: vi.fn(() => []),
    buildChatEntries: vi.fn(() => []),
    getLastTodoWriteArgs: vi.fn(() => null),
    markMessageCompleted: (...args: any[]) => (mockMarkMessageCompleted as any).apply(null, args),
    appendSystemMessage: vi.fn(() => 0),
    getSessionTotalTokens: vi.fn(() => ({ inputTokens: 0, outputTokens: 0 })),
    logInteraction: vi.fn(),
    recordUsageEvent: vi.fn(),
    SessionStore: class {
      getWorkspace() {
        return { id: "workspace-1", rootPath: "/dummy" };
      }
      openSession(selector: any, model: any, mode: any, cwd: any) {
        return {
          id: "session-parent",
          workspaceId: "workspace-1",
          model,
          mode,
          cwdAtStart: cwd,
          cwdLast: cwd,
          status: "active",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }
      createSession(model: any, mode: any, cwd: any) {
        return {
          id: "session-child",
          workspaceId: "workspace-1",
          model,
          mode,
          cwdAtStart: cwd,
          cwdLast: cwd,
          status: "active",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }
      linkChild(childId: any, parentId: any, kind: any) {
        mockDb.prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?").run(parentId, childId);
      }
      getRequiredSession(id: any) {
        return {
          id,
          workspaceId: "workspace-1",
          model: "deepseek-v4-flash",
          mode: "agent",
          cwdAtStart: "/dummy",
          cwdLast: "/dummy",
          status: "active",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      }
      touchSession() {}
      setMode() {}
      setStatus() {}
      setModel() {}
      setTitle() {}
      getLatestSession() {
        return null;
      }
      getSessionById() {
        return null;
      }
    },
  };
});

// 5. Mock MessageProcessor so we can simulate the messages it writes
vi.mock("../message-processor.js", () => {
  return {
    MessageProcessor: class {
      private deps: any;
      constructor(deps: any) {
        this.deps = deps;
      }
      private appendOutput(...messages: any[]) {
        this.deps.conversation.appendMany(messages);
        // The real processor persists its output. Handoff now reads that
        // transcript by sequence number, rather than a mutable working array.
        if (this.deps.session?.id === "session-child") {
          persistedChildTurns.set("session-child", { messages, seqs: messages.map((_, i) => 100 + i) });
        }
      }
      async *run(userMessage: string) {
        if (
          this.deps.messages.some((m: any) => m.role === "system" && String(m.content).startsWith("[Helper receipt"))
        ) {
          const answer = { role: "assistant", content: "Main accepted helper evidence" };
          this.deps.appendCompletedTurn({ role: "user", content: userMessage }, [answer]);
          yield { type: "content", content: answer.content };
          yield { type: "done" };
          return;
        }
        if (userMessage === "trigger error") {
          throw new Error("Simulated MessageProcessor crash");
        }
        if (userMessage === "capture seed") {
          // Snapshot the child's seeded working set so the test can assert the
          // fork carried the kept raw tail, not just the compaction summary.
          (globalThis as any).__capturedSeed = [...this.deps.messages];
          this.appendOutput(
            { role: "assistant", content: "Sub-session final structured response" },
            { role: "tool", content: "Final tool outcome (should be copied)" },
          );
          yield { type: "content", content: "captured" };
          return;
        }
        if (userMessage === "trigger transient error") {
          (globalThis as any).__transientAttempts = ((globalThis as any).__transientAttempts || 0) + 1;
          if ((globalThis as any).__transientAttempts < 3) {
            throw new Error("fetch failed");
          }
          this.appendOutput(
            { role: "assistant", content: "Sub-session final structured response after retry" },
            { role: "tool", content: "Final tool outcome (should be copied)" },
          );
          yield { type: "content", content: "processing after retry..." };
          return;
        }
        if (userMessage === "test consult") {
          if (this.deps.consultParentSession) {
            const advice = await this.deps.consultParentSession("How to handle this error?");
            this.appendOutput(
              { role: "assistant", content: `Advice: ${advice}` },
              { role: "tool", content: "Final tool outcome (should be copied)" },
            );
          }
          yield { type: "content", content: "consulting..." };
          return;
        }
        // Simulating writing messages during turn execution
        // Under a sub-session, we want to write intermediate clutter,
        // and check that only final assistant response gets absorbed.
        this.appendOutput(
          { role: "assistant", content: "Intermediate assistant prompt analysis" },
          { role: "tool", content: "Intermediate tool result that should be ignored" },
          { role: "assistant", content: "Sub-session final structured response" },
          { role: "tool", content: "Final tool outcome (should be copied)" },
        );
        yield { type: "content", content: "processing..." };
      }
    },
  };
});

describe("Agent - Sub-Session Delegation & Absorption", () => {
  let cleanup: (() => void) | null = null;

  beforeAll(async () => {
    await loadCatalog();
  });

  beforeEach(() => {
    process.env.MUONROI_FORCE_ROUTING_CLASSIFY = "1";
    vi.clearAllMocks();
    persistedChildTurns.clear();
    (globalThis as any).__transientAttempts = 0;
    parentSessionState.messages = [{ role: "user" as const, content: "Hello parent" }];
    parentSessionState.seqs = [1];
    mockLoadTranscriptState.mockReturnValue(parentSessionState);
    const mockModelHandle = installMockModel({ fixture: { stream: textOnlyStream("ignored mock stream") } });
    cleanup = () => {
      delete process.env.MUONROI_FORCE_ROUTING_CLASSIFY;
      mockModelHandle.uninstall();
    };
  });

  afterEach(() => {
    cleanup?.();
  });

  it.each([
    false,
    true,
  ])("cancels routing before main starts while preserving a nested owner's controller (%s)", async (nested) => {
    let entered!: (signal: AbortSignal | undefined) => void;
    let finish!: () => void;
    const ready = new Promise<AbortSignal | undefined>((resolve) => {
      entered = resolve;
    });
    mockClassifySubSessionAction.mockImplementationOnce((_model, _prompt, _context, signal) => {
      entered(signal);
      return new Promise((resolve) => {
        finish = () => resolve(null);
      });
    });
    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });
    const owner = nested ? new AbortController() : null;
    (agent as any).abortController = owner;
    const pending = agent.processMessage("Cancel during routing").next();
    const signal = await ready;
    agent.abort();
    finish();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(signal?.aborted).toBe(true);
    expect((agent as any).abortController).toBe(owner);
  });

  it("routes DIRECT_ANSWER directly without spawning a sub-session", async () => {
    mockClassifySubSessionAction.mockResolvedValue({
      action: "DIRECT_ANSWER",
      confidence: 0.95,
      reason: "simple question",
    });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    // Clear initial messages
    agent.getConversationForTest().clear();

    const generator = agent.processMessage("What is 2+2?");
    const chunks = [];
    for await (const chunk of generator) {
      chunks.push(chunk);
    }

    // Since it's DIRECT_ANSWER, it should NOT try to insert child sub-sessions
    expect(mockDb.prepare).not.toHaveBeenCalledWith(expect.stringContaining("parent_session_id"));
    expect(agent.getSessionId()).toBe("session-parent");
  });

  it("routes SPAWN_SUB_SESSION: creates child session, injects overlay prompt, runs in isolation, and absorbs final outcome", async () => {
    mockClassifySubSessionAction.mockResolvedValue({
      action: "SPAWN_SUB_SESSION",
      confidence: 0.98,
      reason: "requires multi-step tool execution",
    });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    // Start with empty messages in parent
    agent.getConversationForTest().clear();

    const generator = agent.processMessage("Implement auth and write tests");
    const chunks = [];
    for await (const chunk of generator) {
      chunks.push(chunk);
    }

    // 1. Verify DB parent session link update is triggered
    expect(mockDb.prepare).toHaveBeenCalledWith("UPDATE sessions SET parent_session_id = ? WHERE id = ?");

    // 2. Verify parent session was restored at the end
    expect(agent.getSessionId()).toBe("session-parent");

    // 3. Verify final messages in parent contain the absorbed outcome
    // We expect the final messages list to have absorbed:
    // - last assistant message: "Sub-session final structured response"
    // - subsequent tool message(s): "Final tool outcome (should be copied)"
    // It should NOT contain:
    // - intermediate assistant: "Intermediate assistant prompt analysis"
    // Tool previews remain bounded evidence; intermediate assistant prose is excluded.
    expect(agent.getConversationForTest().view()).toHaveLength(3); // Parent history + helper receipt + main answer
    expect(agent.getConversationForTest().view()[1].role).toBe("system");
    expect(agent.getConversationForTest().view()[1].content).toContain("Sub-session final structured response");
    expect(agent.getConversationForTest().view()[1].content).toContain("Final tool outcome (should be copied)");
    expect(agent.getConversationForTest().view()[2]).toEqual({
      role: "assistant",
      content: "Main accepted helper evidence",
    });
    expect(JSON.stringify(agent.getConversationForTest().view())).not.toContain(
      "Intermediate assistant prompt analysis",
    );
    expect(agent.getConversationForTest().view()[1].content).toContain("Intermediate tool result");
    expect(chunks.filter((c) => c.type === "done")).toHaveLength(1);

    // 4. Verify appendMessages was called to persist the absorbed turn in the parent
    expect(mockAppendMessages).toHaveBeenCalledWith(
      "session-parent",
      expect.arrayContaining([
        expect.objectContaining({ role: "user", content: "Implement auth and write tests" }),
        expect.objectContaining({ role: "assistant", content: "Main accepted helper evidence" }),
      ]),
    );
  });

  it("seeds a forked sub-session with the kept raw tail, not just the compaction summary", async () => {
    // Regression (Part 5): a parent whose context was compacted holds
    // [summary, ...kept raw tail] in memory. The fork must carry that tail so a
    // delegated council/debate sees the ACTUAL recent discussion the user points
    // at — seeding the summary alone made debates drift off-topic ("lan man").
    mockClassifySubSessionAction.mockResolvedValue({
      action: "SPAWN_SUB_SESSION",
      confidence: 0.98,
      reason: "requires multi-step tool execution",
    });
    mockLoadLatestCompaction.mockReturnValue({ summary: "PARENT SUMMARY", tokensBefore: 100 });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    // Post-compaction parent shape: summary followed by the kept raw tail.
    agent
      .getConversationForTest()
      .restore(
        [
          createCompactionSummaryMessage("PARENT SUMMARY"),
          { role: "user", content: "KEPT TAIL: the PIL pipeline analysis to debate" },
        ],
        [null, 42],
      );

    delete (globalThis as any).__capturedSeed;
    const generator = agent.processMessage("capture seed");
    for await (const _chunk of generator) {
      // drain
    }

    const seed = (globalThis as any).__capturedSeed as Array<{ role: string; content: unknown }>;
    expect(seed).toBeDefined();
    // Summary is present exactly once (not duplicated by the guard)...
    expect(seed.filter((m) => isCompactionSummaryMessage(m as any))).toHaveLength(1);
    // ...and the kept raw tail survived the fork.
    expect(seed.some((m) => typeof m.content === "string" && m.content.includes("KEPT TAIL"))).toBe(true);
  });

  it("restores parent session if sub-session execution crashes", async () => {
    mockClassifySubSessionAction.mockResolvedValue({
      action: "SPAWN_SUB_SESSION",
      confidence: 0.98,
      reason: "requires sub-session",
    });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    // Start with empty messages in parent
    agent.getConversationForTest().clear();

    // Run a turn that will crash
    let threw = false;
    try {
      const generator = agent.processMessage("trigger error");
      for await (const chunk of generator) {
        // consume stream
      }
    } catch (err) {
      expect((err as Error).message).toBe("Simulated MessageProcessor crash");
      threw = true;
    }

    expect(threw).toBe(false); // Main receives a failed helper receipt and decides next steps.
    expect(JSON.stringify(agent.getConversationForTest().view())).toContain("Simulated MessageProcessor crash");

    // Verify parent session is restored even after crash
    expect(agent.getSessionId()).toBe("session-parent");
  });

  it("resumes an existing active sub-session if found in database", async () => {
    mockClassifySubSessionAction.mockResolvedValue({
      action: "SPAWN_SUB_SESSION",
      confidence: 0.98,
      reason: "requires sub-session",
    });
    // Round 4 (G9): resume also requires a recorded goal that the relatedness
    // classifier confirms is the SAME task — see shouldResumeSubSession.
    mockClassifySubSessionRelatedness.mockResolvedValueOnce({
      related: true,
      confidence: 0.95,
      reason: "same task, continuing",
    });

    // Mock active sub-session row lookup
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes("status = 'active'")) {
        return {
          get: () => ({
            id: "session-active-child",
            title: "Implement auth and write tests",
            updated_at: new Date().toISOString(),
          }),
          run: () => ({ changes: 1 }),
          all: () => [],
        };
      }
      return {
        run: () => ({ changes: 1 }),
        get: () => undefined,
        all: () => [],
      };
    });

    // Mock loadTranscriptState to return a state for the child session or parent session depending on input
    mockLoadTranscriptState.mockImplementation((sessId: string) => {
      if (sessId === "session-parent") {
        return parentSessionState;
      }
      return {
        messages: [{ role: "user" as const, content: "Previous attempt" }],
        seqs: [1],
      };
    });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    // Start with empty messages in parent
    agent.getConversationForTest().clear();

    const generator = agent.processMessage("Implement auth and write tests");
    const chunks = [];
    for await (const chunk of generator) {
      chunks.push(chunk);
    }

    // 1. Verify that we yielded the resumption status message
    const hasResumeMessage = chunks.some(
      // The resumption status is emitted as a toast (ephemeral) rather than a
      // persisted content line — see orchestrator.ts sub-session recovery.
      (c) => c.type === "toast" && c.content?.includes("Phát hiện sub-session trước đó bị gián đoạn"),
    );
    expect(hasResumeMessage).toBe(true);

    // 2. Verify that the agent restored parent session at the end
    expect(agent.getSessionId()).toBe("session-parent");

    // 3. Verify that loadTranscriptState was called with the resumed sub-session ID
    expect(mockLoadTranscriptState).toHaveBeenCalledWith("session-active-child");
  });

  it("retains the main session and original task when rotation returns an empty summary (ea7378aab8f8)", async () => {
    mockClassifySubSessionAction.mockResolvedValue({ action: "ROTATE_SESSION", confidence: 0.9 });
    mockDeliberateCompact.mockResolvedValueOnce({ summary: "   ", tokensBeforeCompress: 100 });
    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });
    agent.getConversationForTest().replaceAll([{ role: "user", content: "Implement the approved migration plan" }]);
    for await (const _chunk of agent.processMessage("continue")) {
      /* drain */
    }
    expect(agent.getSessionId()).toBe("session-parent");
    expect(JSON.stringify(agent.getConversationForTest().view())).toContain("Implement the approved migration plan");
    expect(mockAppendCompaction).not.toHaveBeenCalled();
  });

  it("triggers session rotation if the model decides ROTATE_SESSION", async () => {
    mockClassifySubSessionAction.mockResolvedValue({
      action: "ROTATE_SESSION",
      confidence: 0.9,
      reason: "New topic",
    });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    agent.getConversationForTest().replaceAll([{ role: "user", content: "Switch topics" }]);

    const generator = agent.processMessage("switch topic");
    const chunks = [];
    for await (const chunk of generator) {
      chunks.push(chunk);
    }

    // Verify deliberateCompact was called
    expect(mockDeliberateCompact).toHaveBeenCalled();
    // Verify a new session was created (the active session ID changes)
    expect(agent.getSessionId()).toBe("session-child");
  });

  it("triggers session rotation if currentChars exceeds the hard safety threshold (threshold * 2)", async () => {
    process.env.MUONROI_SILENT_ROTATION_THRESHOLD = "100";
    mockClassifySubSessionAction.mockResolvedValue({
      action: "DIRECT_ANSWER",
      confidence: 0.95,
      reason: "simple answer",
    });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    agent.getConversationForTest().replaceAll([{ role: "user", content: "A".repeat(250) }]);

    try {
      const generator = agent.processMessage("short message");
      const chunks = [];
      for await (const chunk of generator) {
        chunks.push(chunk);
      }

      // Verify deliberateCompact was called
      expect(mockDeliberateCompact).toHaveBeenCalled();
      // Verify it rotated to session-child
      expect(agent.getSessionId()).toBe("session-child");
    } finally {
      delete process.env.MUONROI_SILENT_ROTATION_THRESHOLD;
    }
  });

  it("does not resume a stale active sub-session (timeout), marks it as abandoned, and forks a new child session", async () => {
    mockClassifySubSessionAction.mockResolvedValue({
      action: "SPAWN_SUB_SESSION",
      confidence: 0.98,
      reason: "requires sub-session",
    });

    const twentyMinsAgo = new Date(Date.now() - 20 * 60 * 1000).toISOString();

    // Mock active sub-session row lookup returning a stale row
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes("status = 'active'")) {
        return {
          get: () => ({ id: "session-stale-child", updated_at: twentyMinsAgo }),
          run: () => ({ changes: 1 }),
          all: () => [],
        };
      }
      return {
        run: () => ({ changes: 1 }),
        get: () => undefined,
        all: () => [],
      };
    });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    // Start with empty messages in parent
    agent.getConversationForTest().clear();

    const generator = agent.processMessage("Implement auth and write tests");
    const chunks = [];
    for await (const chunk of generator) {
      chunks.push(chunk);
    }

    // 1. Verify that we did NOT yield the resumption message
    const hasResumeMessage = chunks.some(
      // The resumption status is emitted as a toast (ephemeral) rather than a
      // persisted content line — see orchestrator.ts sub-session recovery.
      (c) => c.type === "toast" && c.content?.includes("Phát hiện sub-session trước đó bị gián đoạn"),
    );
    expect(hasResumeMessage).toBe(false);

    // 2. Verify that we marked the stale sub-session as abandoned
    expect(mockDb.prepare).toHaveBeenCalledWith(
      "UPDATE sessions SET status = 'abandoned', updated_at = ? WHERE id = ?",
    );

    // 3. Verify that we created a new session
    expect(agent.getSessionId()).toBe("session-parent");
  });

  it("registers and successfully executes consultParentSession tool in sub-session", async () => {
    mockClassifySubSessionAction.mockResolvedValue({
      action: "SPAWN_SUB_SESSION",
      confidence: 0.98,
      reason: "requires sub-session for consultation test",
    });

    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes("SELECT parent_session_id")) {
        return {
          get: () => ({ parent_session_id: "session-parent" }),
          run: () => ({ changes: 1 }),
          all: () => [],
        };
      }
      if (sql.includes("SELECT model_id")) {
        return {
          get: () => ({ model_id: "deepseek-v4-flash" }),
          run: () => ({ changes: 1 }),
          all: () => [],
        };
      }
      return {
        run: () => ({ changes: 1 }),
        get: () => undefined,
        all: () => [],
      };
    });

    mockLoadTranscriptState.mockReturnValue({
      messages: [{ role: "user" as const, content: "Hello parent" }],
      seqs: [1],
    });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    // Start with empty messages in parent
    agent.getConversationForTest().clear();

    const generator = agent.processMessage("test consult");
    const chunks = [];
    for await (const chunk of generator) {
      chunks.push(chunk);
    }

    // consultParentSession now STREAMS its advice via generateTextStreamed
    // (orchestrator.ts:3808), not generateText — so the advice text comes from the
    // installed mock model's fixture ("ignored mock stream"), and mockGenerateText is
    // no longer on the consult path.
    expect(mockGenerateText).not.toHaveBeenCalled();

    // Verify parent session is restored
    expect(agent.getSessionId()).toBe("session-parent");

    // The parent's final messages should have absorbed the assistant message which
    // contains the Advice streamed from the sub-session consult.
    expect(agent.getConversationForTest().view()).toHaveLength(3); // Hello parent + absorbed assistant (advice) + absorbed tool
    expect(agent.getConversationForTest().view()[1].content).toContain("Advice: ignored mock stream");
  });

  it("automatically retries transient errors in sub-session before succeeding", async () => {
    mockClassifySubSessionAction.mockResolvedValue({
      action: "SPAWN_SUB_SESSION",
      confidence: 0.98,
      reason: "requires sub-session for transient error test",
    });

    const agent = new Agent("sk-dummy", undefined, "deepseek-v4-flash", undefined, {
      persistSession: true,
      executionRole: "infrastructure",
      session: "session-parent",
    });

    // Start with empty messages in parent
    agent.getConversationForTest().clear();

    const generator = agent.processMessage("trigger transient error");
    const chunks = [];
    for await (const chunk of generator) {
      chunks.push(chunk);
    }

    // Verify parent session is restored
    expect(agent.getSessionId()).toBe("session-parent");

    console.log("TEST MESSAGES: ", JSON.stringify(agent.getConversationForTest().view(), null, 2));

    // The sub-session should have succeeded on the 3rd attempt and its output should be absorbed
    expect(agent.getConversationForTest().view()).toHaveLength(3); // Hello parent + absorbed assistant (after retry) + absorbed tool
    expect(agent.getConversationForTest().view()[1].content).toContain(
      "Sub-session final structured response after retry",
    );

    // Verify warning chunks were emitted
    const warningChunks = chunks.filter(
      (c) => c.type === "content" && c.content?.includes("Có lỗi mạng hoặc rate limit xảy ra trong sub-session"),
    );
    expect(warningChunks.length).toBe(2);
  });
});
