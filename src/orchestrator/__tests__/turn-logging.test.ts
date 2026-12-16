import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamChunk } from "../../types/index.js";
import { getLogContext, type LogScope, updateLogContext, withLogContext } from "../../utils/log-context.js";
import { logger } from "../../utils/logger.js";
import { withTurnLogging } from "../turn-logging.js";

const agent = (session: string) => ({
  getSessionId: () => session,
  getModel: () => "test-model",
  getProviderId: () => "openai" as const,
  getExecutionRole: () => "orchestrator" as const,
});

describe("agent turn logging", () => {
  afterEach(() => vi.restoreAllMocks());

  it("isolates overlapping turns, carries session changes and restores the parent after nested work", async () => {
    vi.spyOn(logger, "file").mockImplementation(() => {});
    const host = getLogContext();
    const seen: LogScope[] = [];
    async function* work(session: string): AsyncGenerator<StreamChunk, void, unknown> {
      await Promise.resolve();
      seen.push({ ...getLogContext() });
      updateLogContext({ sessionId: `${session}-helper`, parentSessionId: session });
      yield { type: "content" };
      const helper = getLogContext();
      expect(helper.sessionId).toBe(`${session}-helper`);
      async function* nested(): AsyncGenerator<StreamChunk, void, unknown> {
        expect(getLogContext()).toMatchObject({
          traceId: host.traceId,
          sessionId: "child",
          parentSessionId: helper.sessionId,
          parentTurnId: helper.turnId,
        });
        expect(getLogContext().turnId).not.toBe(helper.turnId);
        yield { type: "done" };
      }
      yield* withTurnLogging(agent("child"), "runCouncilV2", nested());
      expect(getLogContext().turnId).toBe(helper.turnId);
    }
    const turns = ["a", "b"].map((session) => withTurnLogging(agent(session), "processMessage", work(session)));
    await Promise.all(turns.map((stream) => stream.next()));
    expect(seen.map((s) => s.sessionId).sort()).toEqual(["a", "b"]);
    expect(new Set(seen.map((s) => s.turnId)).size).toBe(2);
    expect(getLogContext()).toBe(host);
    await Promise.all(turns.map((stream) => stream.next()));
    await Promise.all(turns.map((stream) => stream.next()));
    expect(getLogContext()).toBe(host);
  });

  it("forwards return and throw, includes cleanup in scope and preserves exception identity", async () => {
    const logs = vi.spyOn(logger, "file").mockImplementation(() => {});
    const cleanup: LogScope[] = [];
    async function* work(): AsyncGenerator<StreamChunk, void, unknown> {
      try {
        yield { type: "content" };
      } finally {
        cleanup.push(getLogContext());
      }
    }
    const build = () =>
      withLogContext({ delegationId: "delegated" }, () => withTurnLogging(agent("a"), "processMessage", work()));
    const first = build();
    await first.next();
    await first.return();
    expect(logs).toHaveBeenLastCalledWith("info", "orchestrator", "Agent turn ended", {
      outcome: "closed",
      elapsedMs: expect.any(Number),
    });
    const second = build();
    const error = new Error("probe");
    await second.next();
    await expect(second.throw(error)).rejects.toBe(error);
    expect(logs).toHaveBeenLastCalledWith("error", "orchestrator", "Agent turn failed", {
      error,
      elapsedMs: expect.any(Number),
    });
    expect(cleanup).toHaveLength(2);
    for (const context of cleanup) {
      expect(context).toMatchObject({ operation: "processMessage", sessionId: "a", delegationId: "delegated" });
    }
    expect(getLogContext().turnId).toBeUndefined();
  });

  it("marks a yielded failure without logging stream content", async () => {
    const logs = vi.spyOn(logger, "file").mockImplementation(() => {});
    async function* work(): AsyncGenerator<StreamChunk, void, unknown> {
      yield { type: "error", content: "private detail" };
    }
    const stream = withTurnLogging(agent("a"), "processMessage", work());
    expect((await stream.next()).value).toEqual({ type: "error", content: "private detail" });
    await stream.next();
    expect(logs).toHaveBeenLastCalledWith("error", "orchestrator", "Agent turn ended", {
      outcome: "failed",
      elapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(logs.mock.calls)).not.toContain("private detail");
  });
});
