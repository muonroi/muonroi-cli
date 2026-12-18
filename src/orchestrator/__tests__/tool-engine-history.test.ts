import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { coalesceReadOnlyMessages, rewriteSafetyApprovedToolResults } from "../tool-engine-history.js";

type SafetyGlobal = typeof globalThis & {
  __muonroiSafetyApproved?: Map<string, { kind: "once" | "session"; command: string }>;
};
const g = globalThis as SafetyGlobal;

describe("rewriteSafetyApprovedToolResults — AI SDK v6 tool-result parts", () => {
  let saved: SafetyGlobal["__muonroiSafetyApproved"];
  let had = false;
  beforeEach(() => {
    had = Object.hasOwn(g, "__muonroiSafetyApproved");
    saved = g.__muonroiSafetyApproved;
    g.__muonroiSafetyApproved = new Map([["call-1", { kind: "once", command: "rm -rf build" }]]);
  });
  afterEach(() => {
    if (had) g.__muonroiSafetyApproved = saved;
    else delete g.__muonroiSafetyApproved;
  });

  it("replaces the v6 `output` so the history no longer says BLOCKED", () => {
    // v6 ToolResultPart carries `output` (ai 6.x), not `result`; every reader prefers `output`
    // (flow/compaction/index.ts:42, ee/transcript-emit.ts:103, providers/model-gate.ts:154).
    const messages = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: { type: "text", value: "BLOCKED (dangerous): rm -rf build" },
          },
        ],
      },
    ];
    const [rewritten] = rewriteSafetyApprovedToolResults(messages);
    const part = (rewritten as { content: Array<Record<string, unknown>> }).content[0]!;
    expect(part.output).toEqual({ type: "text", value: "Approved (once): blocked command was allowed by user" });
    expect(part).not.toHaveProperty("result");
    expect(part).not.toHaveProperty("isError");
    expect(part.toolCallId).toBe("call-1");
  });

  it("leaves unapproved v6 parts untouched (same object)", () => {
    const part = { type: "tool-result", toolCallId: "other", toolName: "bash", output: { type: "text", value: "x" } };
    const messages = [{ role: "tool", content: [part] }];
    expect(rewriteSafetyApprovedToolResults(messages)[0]).toBe(messages[0]);
  });
});

describe("coalesceReadOnlyMessages — identity when nothing coalesces", () => {
  // tool-engine.ts compares `coalesced === stripped` (pre-compaction warning, and the
  // no-override return of prepareStep); a fresh array with the same messages made both
  // checks permanently false.
  it("returns the input array itself when no group was merged", () => {
    const messages = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "1", toolName: "bash", input: {} }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "1", toolName: "bash", output: { type: "text", value: "ok" } }],
      },
      { role: "assistant", content: "done" },
    ];
    expect(coalesceReadOnlyMessages(messages)).toBe(messages);
  });

  it("still returns a new, shorter array when read-only groups merge", () => {
    const call = (id: string) => ({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: id, toolName: "read_file", input: { path: id } }],
    });
    const res = (id: string) => ({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: id, toolName: "read_file", output: { type: "text", value: id } }],
    });
    const messages = [{ role: "user", content: "go" }, call("a"), res("a"), call("b"), res("b")];
    const out = coalesceReadOnlyMessages(messages);
    expect(out).not.toBe(messages);
    expect(out).toHaveLength(3);
  });
});
