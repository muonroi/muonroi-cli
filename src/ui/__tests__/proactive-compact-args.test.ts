import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import {
  buildCompactResumeMessage,
  detectProactiveCompactRequest,
} from "../../orchestrator/proactive-compact-detector.js";

// Execute the real proactive-/compact branch of a turn (app-logic/turn/run-turn.ts): when a
// turn ends with a `/compact <focus>` line it compacts inline and resumes. The branch sits deep
// inside runTurn's stream loop, so slice it from that module and run it with stubs.
const source = readFileSync(new URL("../app-logic/turn/run-turn.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const startMarker = '      if (finalContent.startsWith("/compact")) {\n        const _pc';
const start = source.indexOf(startMarker);
const endMarker = "\n      }\n    }\n    if (wasInterrupted) {";
const endAt = source.indexOf(endMarker, start);
if (start < 0 || endAt < start) throw new Error("Could not locate the proactive /compact branch");
const branch = source.slice(start, endAt + "\n      }".length);
const body = ts.transpileModule(branch, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

async function runBranch(
  finalContent: string,
  models: { closure: string; current: string } = { closure: "model-under-test", current: "model-under-test" },
) {
  // Mirrors the guard at the top of the real deliberateCompact
  // (src/flow/compaction/index.ts): a non-string modelId is an argument-order bug.
  const deliberateCompact = vi.fn(async (...args: unknown[]) => {
    const modelId = args[4];
    if (modelId !== undefined && typeof modelId !== "string") {
      throw new TypeError(`deliberateCompact: modelId must be a model id string, got ${typeof modelId}.`);
    }
    return { summary: "S", tokensBeforeCompress: 100, tokensAfterCompress: 10, decisionsExtracted: 1 };
  });
  const entries: string[] = [];
  const setMessages = vi.fn((next: unknown) => {
    if (typeof next === "function") {
      for (const e of (next as (prev: unknown[]) => Array<{ content: string }>)([])) entries.push(e.content);
    }
  });
  const resumed = vi.fn();
  const timers: Array<() => void> = [];
  const messages = [{ role: "user", content: "hi" }];
  const provider = { name: "provider-object" };
  const agent = {
    getCwd: () => "/repo",
    getMessages: () => messages,
    getProvider: () => provider,
    getSessionId: () => null,
    setMessages: vi.fn(),
    carryDelegationLedgerAfterCompaction: vi.fn(async () => {}),
    getChatEntries: () => [],
  };
  const context = {
    finalContent,
    detectProactiveCompactRequest,
    buildCompactResumeMessage,
    setTimeout: (fn: () => void) => timers.push(fn),
    path,
    agent,
    deliberateCompact,
    // `model` is the value processMessage closed over at its last memoization (its deps omit
    // `model`); `modelRef` is synced on every render, so it holds the model in effect now.
    model: models.closure,
    modelRef: { current: models.current },
    getNextMessageSequence: vi.fn(),
    appendCompaction: vi.fn(),
    createCompactionSummaryMessage: (s: string) => ({ role: "user", content: s }),
    setMessages,
    groupToolEntries: (x: unknown) => x,
    buildAssistantEntry: (content: string) => ({ type: "assistant", content }),
    logger: { error: vi.fn() },
    processMessageRef: { current: resumed },
  };
  new Function(...Object.keys(context), body)(...Object.values(context));
  expect(timers).toHaveLength(1);
  timers[0]();
  await vi.waitFor(() => expect(resumed).toHaveBeenCalled());
  return { deliberateCompact, entries, messages, resumed, logger: context.logger };
}

describe("proactive /compact from the model's own turn", () => {
  it("passes the model id and the focus instructions to deliberateCompact", async () => {
    const r = await runBranch("/compact keep the failing test names");
    expect(r.deliberateCompact).toHaveBeenCalledTimes(1);
    expect(r.deliberateCompact.mock.calls[0]).toEqual([
      path.join("/repo", ".muonroi-flow"),
      r.messages,
      "",
      4096,
      "model-under-test",
      "keep the failing test names",
    ]);
    expect(r.logger.error).not.toHaveBeenCalled();
    expect(r.entries.some((c) => c.startsWith("Compaction failed"))).toBe(false);
    expect(r.resumed).toHaveBeenCalledWith(buildCompactResumeMessage("keep the failing test names"));
  });

  it("uses the model in effect now, not the one processMessage closed over before a /model switch", async () => {
    const r = await runBranch("/compact keep going", { closure: "model-before-switch", current: "model-after-switch" });
    expect(r.deliberateCompact.mock.calls[0][4]).toBe("model-after-switch");
  });

  it("passes undefined instructions when the /compact line has no focus", async () => {
    const r = await runBranch("/compact");
    expect(r.deliberateCompact.mock.calls[0][4]).toBe("model-under-test");
    expect(r.deliberateCompact.mock.calls[0][5]).toBeUndefined();
    expect(r.entries.some((c) => c.startsWith("Compaction failed"))).toBe(false);
  });
});
