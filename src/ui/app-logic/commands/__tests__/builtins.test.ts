import { describe, expect, it, vi } from "vitest";
import type { BtwState } from "../../../components/btw-overlay.js";
import type { ChatEntry } from "../../../../types/index.js";
import { stateCell } from "../../__tests__/fakes.js";
import { PASS } from "../../keys/pass.js";
import { type BuiltinCommandCtx, runAgentCommand, runBuiltinCommand } from "../builtins.js";

function makeCtx(askSideQuestion: () => Promise<{ response: string }> = async () => ({ response: "42" })) {
  const btw = stateCell<BtwState | null>(null);
  const messages = stateCell<ChatEntry[]>([]);
  const ctx = {
    agent: { askSideQuestion: vi.fn(askSideQuestion) },
    btwAbortRef: { current: null },
    btwStateRef: btw.ref,
    setBtwState: btw.set,
    setMessages: messages.set,
    resetToNewSession: vi.fn(),
    runUpdateFromUi: vi.fn(),
    subAgents: [],
  } as unknown as BuiltinCommandCtx;
  return { ctx, btw, messages };
}

const run = (cmd: string, ctx: BuiltinCommandCtx) => runAgentCommand(cmd, cmd.trim().toLowerCase(), ctx);

describe("built-in commands", () => {
  it("/clear starts a new session and /update runs the updater", () => {
    const { ctx } = makeCtx();
    expect(runBuiltinCommand("/clear", ctx)).toBe(true);
    expect(ctx.resetToNewSession).toHaveBeenCalledOnce();
    expect(runBuiltinCommand("/update", ctx)).toBe(true);
    expect(ctx.runUpdateFromUi).toHaveBeenCalledOnce();
  });

  it("passes a command that is not a built-in on to the next stage", () => {
    expect(runBuiltinCommand("/route x", makeCtx().ctx)).toBe(PASS);
  });
});

describe("/btw side question", () => {
  it("prints usage when no question is given", () => {
    const { ctx, messages, btw } = makeCtx();
    expect(run("/btw", ctx)).toBe(true);
    expect(messages.value).toHaveLength(1);
    expect(btw.value).toBeNull();
  });

  it("shows loading, then the answer", async () => {
    const { ctx, btw } = makeCtx();
    expect(run("/btw What is X?", ctx)).toBe(true);
    expect(btw.value).toEqual({ status: "loading", question: "What is X?" });
    await vi.waitFor(() => expect(btw.value?.status).toBe("done"));
    expect(btw.value).toEqual({ status: "done", question: "What is X?", answer: "42" });
  });

  it("shows the error when the side question fails, unless it was aborted", async () => {
    const failing = makeCtx(async () => {
      throw new Error("boom");
    });
    run("/btw why", failing.ctx);
    await vi.waitFor(() => expect(failing.btw.value?.status).toBe("error"));
    expect(failing.btw.value).toMatchObject({ error: "boom" });

    let reject: (e: Error) => void = () => {};
    const aborted = makeCtx(() => new Promise((_r, rj) => (reject = rj)));
    run("/btw why", aborted.ctx);
    (aborted.ctx.btwAbortRef.current as AbortController).abort();
    reject(new Error("aborted"));
    await new Promise((r) => setTimeout(r, 0));
    expect(aborted.btw.value?.status).toBe("loading");
  });
});
