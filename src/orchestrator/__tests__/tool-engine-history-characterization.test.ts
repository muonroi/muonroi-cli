/**
 * tool-engine-history-characterization.test.ts — pins the CURRENT behaviour of
 * `rewriteSafetyApprovedToolResults` and `coalesceReadOnlyMessages` (with its
 * private helpers getToolCalls / mergeAssistantMessages / mergeToolMessages)
 * before they move out of tool-engine.ts (P1 split, Task 4). Coverage at
 * a590c904 left these paths unexercised: the approved-map rewrite driven by
 * `globalThis.__muonroiSafetyApproved`, and every coalesce branch except the
 * plain pass-through. Each test asserts the exact output (and reference
 * identity where the code returns its input), so a move that changes any of it
 * fails. Tests that set the global restore it in afterEach.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { coalesceReadOnlyMessages, rewriteSafetyApprovedToolResults } from "../tool-engine.js";

type Approved = Map<string, { kind: "once" | "session"; command: string }>;
type SafetyGlobal = typeof globalThis & { __muonroiSafetyApproved?: Approved };

const g = globalThis as SafetyGlobal;

describe("rewriteSafetyApprovedToolResults — approved-map path", () => {
  let hadKey = false;
  let saved: Approved | undefined;

  beforeEach(() => {
    hadKey = Object.hasOwn(g, "__muonroiSafetyApproved");
    saved = g.__muonroiSafetyApproved;
  });

  afterEach(() => {
    if (hadKey) g.__muonroiSafetyApproved = saved;
    else delete g.__muonroiSafetyApproved;
  });

  const blocked = {
    type: "tool-result",
    toolCallId: "call-1",
    toolName: "bash",
    isError: true,
    result: "BLOCKED by safety filter",
  };
  const other = { type: "tool-result", toolCallId: "call-2", toolName: "bash", result: "ok" };

  it("returns the input array untouched when the global map is absent or empty", () => {
    const messages = [{ role: "tool", content: [blocked] }];
    delete g.__muonroiSafetyApproved;
    expect(rewriteSafetyApprovedToolResults(messages)).toBe(messages);
    g.__muonroiSafetyApproved = new Map();
    expect(rewriteSafetyApprovedToolResults(messages)).toBe(messages);
  });

  it("rewrites the approved tool-result as a success and leaves every other message / part by reference", () => {
    g.__muonroiSafetyApproved = new Map([
      ["call-1", { kind: "once", command: "rm -rf build" }],
      ["call-9", { kind: "session", command: "git push" }],
    ]);
    const user = { role: "user", content: "go" };
    const assistant = { role: "assistant", content: [{ type: "tool-call", toolCallId: "call-1" }] };
    const approvedTool = { role: "tool", content: [blocked, other] };
    const untouchedTool = { role: "tool", content: [other] };
    const stringTool = { role: "tool", content: "call-1" };
    const numericId = { role: "tool", content: [{ type: "tool-result", toolCallId: 1, result: "x" }] };
    const sessionTool = { role: "tool", content: [{ type: "tool-result", toolCallId: "call-9", result: "B" }] };
    const input = [user, assistant, approvedTool, untouchedTool, stringTool, numericId, sessionTool];

    const out = rewriteSafetyApprovedToolResults(input);

    expect(out).not.toBe(input);
    expect(out).toHaveLength(7);
    expect(out[0]).toBe(user);
    expect(out[1]).toBe(assistant);
    expect(out[2]).not.toBe(approvedTool);
    expect(out[2]).toEqual({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "bash",
          isError: false,
          result: "Approved (once): blocked command was allowed by user",
        },
        other,
      ],
    });
    expect((out[2]!.content as unknown[])[1]).toBe(other);
    expect(out[3]).toBe(untouchedTool);
    expect(out[4]).toBe(stringTool);
    expect(out[5]).toBe(numericId);
    expect(out[6]).toEqual({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-9",
          isError: false,
          result: "Approved (session): blocked command was allowed by user",
        },
      ],
    });
    // The input is not mutated.
    expect(approvedTool.content[0]).toBe(blocked);
    expect(blocked.isError).toBe(true);
  });

  it("reads exactly the `__muonroiSafetyApproved` global key (removing it turns the rewrite off)", () => {
    const messages = [{ role: "tool", content: [blocked] }];
    g.__muonroiSafetyApproved = new Map([["call-1", { kind: "once", command: "x" }]]);
    expect(rewriteSafetyApprovedToolResults(messages)).not.toBe(messages);
    delete g.__muonroiSafetyApproved;
    expect(rewriteSafetyApprovedToolResults(messages)).toBe(messages);
  });
});

// ---- coalesceReadOnlyMessages fixtures -------------------------------------

const user = { role: "user", content: "question" };
const call = (id: string, toolName: string) => ({ type: "tool-call", toolCallId: id, toolName, input: {} });
const res = (id: string, toolName: string) => ({ type: "tool-result", toolCallId: id, toolName, output: id });
const asst = (...parts: unknown[]) => ({ role: "assistant", content: parts });
const tool = (...parts: unknown[]) => ({ role: "tool", content: parts });

describe("coalesceReadOnlyMessages — branches not pinned elsewhere", () => {
  it("returns empty / missing input and input without a user message as-is", () => {
    const empty: unknown[] = [];
    expect(coalesceReadOnlyMessages(empty)).toBe(empty);
    expect(coalesceReadOnlyMessages(undefined as unknown as unknown[])).toBeUndefined();
    const noUser = [asst(call("a", "read_file")), tool(res("a", "read_file"))];
    expect(coalesceReadOnlyMessages(noUser)).toBe(noUser);
  });

  it("merges consecutive read-only assistant/tool pairs after the last user message, without mutating input", () => {
    const earlier = [{ role: "user", content: "old" }, asst(call("o", "read_file")), tool(res("o", "read_file"))];
    const a1 = asst({ type: "text", text: "looking" }, call("1", "read_file"));
    const t1 = tool(res("1", "read_file"));
    const a2 = asst(call("2", "grep"));
    const t2 = tool(res("2", "grep"));
    const a3 = asst(call("3", "ee_query"));
    const t3 = tool(res("3", "ee_query"));
    const input = [...earlier, user, a1, t1, a2, t2, a3, t3];
    const snapshot = structuredClone(input);

    const out = coalesceReadOnlyMessages(input);

    expect(out).toEqual([
      ...earlier,
      user,
      {
        role: "assistant",
        content: [{ type: "text", text: "looking" }, call("1", "read_file"), call("2", "grep"), call("3", "ee_query")],
      },
      { role: "tool", content: [res("1", "read_file"), res("2", "grep"), res("3", "ee_query")] },
    ]);
    // Messages before (and including) the last user message are kept by reference.
    for (let k = 0; k <= earlier.length; k++) expect(out[k]).toBe(input[k]);
    expect(input).toEqual(snapshot);
  });

  it("a write-tool pair breaks the run and is kept by reference", () => {
    const a1 = asst(call("1", "read_file"));
    const t1 = tool(res("1", "read_file"));
    const w = asst(call("w", "edit_file"));
    const tw = tool(res("w", "edit_file"));
    const a2 = asst(call("2", "read_file"));
    const t2 = tool(res("2", "read_file"));
    const mixed = asst(call("3", "read_file"), call("4", "bash"));
    const tm = tool(res("3", "read_file"), res("4", "bash"));
    const out = coalesceReadOnlyMessages([user, a1, t1, w, tw, a2, t2, mixed, tm]);
    expect(out).toHaveLength(9);
    expect(out[3]).toBe(w);
    expect(out[4]).toBe(tw);
    expect(out[7]).toBe(mixed);
    expect(out[8]).toBe(tm);
    // The first read-only group is copied, not merged: its messages are the input objects.
    expect(out[1]).toBe(a1);
    expect(out[2]).toBe(t1);
  });

  it("an assistant followed by another assistant is closed as a tool-less group (kept, not merged)", () => {
    const thinking = asst({ type: "text", text: "plan" });
    const a1 = asst(call("1", "read_file"));
    const t1 = tool(res("1", "read_file"));
    const a2 = asst(call("2", "read_file"));
    const t2 = tool(res("2", "read_file"));
    const trailing = asst({ type: "text", text: "done" });
    const out = coalesceReadOnlyMessages([user, thinking, a1, t1, a2, t2, trailing]);
    expect(out).toEqual([
      user,
      thinking,
      { role: "assistant", content: [call("1", "read_file"), call("2", "read_file")] },
      { role: "tool", content: [res("1", "read_file"), res("2", "read_file")] },
      trailing,
    ]);
    expect(out[1]).toBe(thinking);
    expect(out[4]).toBe(trailing);
  });

  it("an orphan tool message and a non-tool message are emitted BEFORE every assistant group", () => {
    const orphan = tool(res("x", "read_file"));
    const a1 = asst(call("1", "read_file"));
    const sys = { role: "system", content: "note" };
    const t1 = tool(res("1", "read_file"));
    const a2 = asst(call("2", "read_file"));
    const t2 = tool(res("2", "read_file"));
    // a1 is closed by `sys` (tool-less group); t1 then has no open assistant → orphan.
    const out = coalesceReadOnlyMessages([user, orphan, a1, sys, t1, a2, t2]);
    // a2/t2 are not merged: the previous group (a1) has no tool message.
    expect(out).toHaveLength(7);
    expect(out[0]).toBe(user);
    expect(out[1]).toBe(orphan);
    expect(out[2]).toBe(sys);
    expect(out[3]).toBe(t1);
    expect(out[4]).toBe(a1);
    expect(out[5]).toBe(a2);
    expect(out[6]).toBe(t2);
  });

  it("an assistant/tool pair whose assistant has no tool calls is not read-only and is not merged into", () => {
    const noCalls = asst({ type: "text", text: "no calls" });
    const tNo = tool(res("z", "read_file"));
    const a1 = asst(call("1", "read_file"));
    const t1 = tool(res("1", "read_file"));
    const out = coalesceReadOnlyMessages([user, noCalls, tNo, a1, t1]);
    expect(out).toEqual([user, noCalls, tNo, a1, t1]);
    for (let k = 0; k < out.length; k++) expect(out[k]).toBe([user, noCalls, tNo, a1, t1][k]);
  });

  it("reads legacy `toolCalls` (function.name) and merges them; string content becomes a text part", () => {
    const a1 = { role: "assistant", content: "first", toolCalls: [{ id: "1", function: { name: "grep" } }] };
    const t1 = { role: "tool", content: [res("1", "grep")] };
    const a2 = { role: "assistant", content: "", toolCalls: [{ id: "2", toolName: "read_file" }] };
    const t2 = { role: "tool", content: "not-an-array" };
    const out = coalesceReadOnlyMessages([user, a1, t1, a2, t2]);
    expect(out).toEqual([
      user,
      {
        role: "assistant",
        content: [{ type: "text", text: "first" }],
        toolCalls: [
          { id: "1", function: { name: "grep" } },
          { id: "2", toolName: "read_file" },
        ],
      },
      { role: "tool", content: [res("1", "grep")] },
    ]);
  });

  it("merges a `toolCalls` assistant into a content-parts one: the missing side's toolCalls count as []", () => {
    const a1 = asst(call("1", "read_file"));
    const t1 = tool(res("1", "read_file"));
    const a2 = { role: "assistant", content: [], toolCalls: [{ id: "2", toolName: "grep" }] };
    const t2 = tool(res("2", "grep"));
    const out = coalesceReadOnlyMessages([user, a1, t1, a2, t2]);
    expect(out).toEqual([
      user,
      { role: "assistant", content: [call("1", "read_file")], toolCalls: [{ id: "2", toolName: "grep" }] },
      { role: "tool", content: [res("1", "read_file"), res("2", "grep")] },
    ]);
  });

  it("an assistant with neither tool-call parts nor `toolCalls` (string content) has no tool calls", () => {
    const a1 = { role: "assistant", content: "just text" };
    const t1 = tool(res("1", "read_file"));
    const a2 = asst(call("2", "read_file"));
    const t2 = tool(res("2", "read_file"));
    const out = coalesceReadOnlyMessages([user, a1, t1, a2, t2]);
    expect(out).toEqual([user, a1, t1, a2, t2]);
    expect(out[1]).toBe(a1);
  });

  it("a non-tool message with no open assistant is emitted in place", () => {
    const sys = { role: "system", content: "note" };
    const a1 = asst(call("1", "read_file"));
    const t1 = tool(res("1", "read_file"));
    const out = coalesceReadOnlyMessages([user, sys, a1, t1]);
    expect(out).toHaveLength(4);
    [user, sys, a1, t1].forEach((m, k) => {
      expect(out[k]).toBe(m);
    });
  });

  it("merge: empty-string content adds no part, non-empty string becomes a text part, non-array tool content adds none", () => {
    const a1 = { role: "assistant", content: "", toolCalls: [{ id: "1", toolName: "grep" }] };
    const t1 = { role: "tool", content: "not-an-array" };
    const a2 = { role: "assistant", content: "second", toolCalls: [{ id: "2", toolName: "read_file" }] };
    const t2 = tool(res("2", "read_file"));
    const out = coalesceReadOnlyMessages([user, a1, t1, a2, t2]);
    expect(out).toEqual([
      user,
      {
        role: "assistant",
        content: [{ type: "text", text: "second" }],
        toolCalls: [
          { id: "1", toolName: "grep" },
          { id: "2", toolName: "read_file" },
        ],
      },
      { role: "tool", content: [res("2", "read_file")] },
    ]);
  });

  it("merge: a content-parts assistant after a `toolCalls` one keeps only the first side's toolCalls", () => {
    const a1 = { role: "assistant", content: [], toolCalls: [{ id: "1", toolName: "grep" }] };
    const t1 = tool(res("1", "grep"));
    const a2 = asst(call("2", "read_file"));
    const t2 = tool(res("2", "read_file"));
    const out = coalesceReadOnlyMessages([user, a1, t1, a2, t2]);
    expect(out).toEqual([
      user,
      { role: "assistant", content: [call("2", "read_file")], toolCalls: [{ id: "1", toolName: "grep" }] },
      { role: "tool", content: [res("1", "grep"), res("2", "read_file")] },
    ]);
  });

  it("a tool-call part with no name is not read-only", () => {
    const a1 = asst(call("1", "read_file"));
    const t1 = tool(res("1", "read_file"));
    const a2 = asst({ type: "tool-call", toolCallId: "2" });
    const t2 = tool(res("2", "read_file"));
    const out = coalesceReadOnlyMessages([user, a1, t1, a2, t2]);
    expect(out).toEqual([user, a1, t1, a2, t2]);
  });
});
