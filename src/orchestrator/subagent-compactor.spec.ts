/**
 * Unit spec for src/orchestrator/subagent-compactor.ts (Phase B3).
 */
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, type ModelMessage } from "ai";
import { afterEach, describe, expect, it } from "vitest";

import {
  applyCompactionHysteresis,
  compactSubAgentMessages,
  cumulativeMessageChars,
  initCompactionHysteresisState,
  sliceMessageHistory,
} from "./subagent-compactor.js";

function bigText(label: string, kb: number): string {
  const block = `${label}:${"x".repeat(kb * 1000)}`;
  return block;
}

function toolTurn(idx: number, kb: number): ModelMessage[] {
  return [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: `call_${idx}`,
          toolName: "read_file",
          input: JSON.stringify({ path: `/tmp/f${idx}.txt` }),
        },
      ],
    } as unknown as ModelMessage,
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: `call_${idx}`,
          toolName: "read_file",
          output: { type: "text", value: bigText(`R${idx}`, kb) },
        },
      ],
    } as unknown as ModelMessage,
  ];
}

function buildHistory(turns: number, kbPerTurn: number): ModelMessage[] {
  const msgs: ModelMessage[] = [
    { role: "system", content: "You are the Explore sub-agent. You are read-only." },
    { role: "user", content: "research auth wiring" },
  ];
  for (let i = 1; i <= turns; i++) msgs.push(...toolTurn(i, kbPerTurn));
  return msgs;
}

describe("subagent-compactor: cumulativeMessageChars", () => {
  it("sums tool_result output JSON length", () => {
    const m = buildHistory(2, 10); // ~20kb of tool output
    expect(cumulativeMessageChars(m)).toBeGreaterThan(20_000);
  });
});

describe("subagent-compactor: compactSubAgentMessages", () => {
  const ENV_KEYS = ["MUONROI_SUBAGENT_COMPACT_THRESHOLD_CHARS", "MUONROI_SUBAGENT_COMPACT_KEEP_LAST"] as const;
  const saved: Record<string, string | undefined> = {};
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
      else delete process.env[k];
      delete saved[k];
    }
  });

  it("passes through small message arrays unchanged in shape", () => {
    const msgs = buildHistory(2, 5); // ~10kb < 80kb default threshold
    const out = compactSubAgentMessages(msgs);
    expect(out.length).toBe(msgs.length);
    // No tool-result rewrite happened — output object identity per part preserved.
    expect(out[3]).toBe(msgs[3]);
  });

  it("returns the SAME array reference on a no-op below threshold (compacted===input contract)", () => {
    // Callers (message-processor B4 prepareStep:1840/1908/1914) detect "did NOT
    // compact this step" via `compacted === stripped`. The docstring promises the
    // original ref on a no-op; returning a fresh slice silently broke that —
    // making the pre-compaction warning dead and the compaction note fire every
    // step. Lock the identity contract.
    const msgs = buildHistory(2, 5); // below threshold
    expect(compactSubAgentMessages(msgs)).toBe(msgs);
  });

  it("returns a NEW array when compaction actually elides (compacted!==input)", () => {
    const msgs = buildHistory(10, 10); // ~100kb > threshold
    for (const m of msgs) {
      if (m.role === "tool" && Array.isArray(m.content)) {
        (m.content as any)[0].toolName = "other_tool"; // force low-value so it elides
      }
    }
    expect(compactSubAgentMessages(msgs)).not.toBe(msgs);
  });

  it("compacts when cumulative chars exceed threshold", () => {
    const msgs = buildHistory(10, 10); // ~100kb of tool output
    // Neutralize to test pure size-based elision (high-value keep would reduce savings).
    for (const m of msgs) {
      if (m.role === "tool" && Array.isArray(m.content)) {
        (m.content as any)[0].toolName = "other_tool";
      }
    }
    const before = cumulativeMessageChars(msgs);
    const out = compactSubAgentMessages(msgs);
    const after = cumulativeMessageChars(out);
    expect(before).toBeGreaterThan(80_000);
    expect(after).toBeLessThan(before / 2);
  });

  it("preserves system + first user message verbatim", () => {
    const msgs = buildHistory(10, 10);
    const out = compactSubAgentMessages(msgs);
    expect(out[0]).toBe(msgs[0]); // system
    expect(out[1]).toBe(msgs[1]); // first user
  });

  it("preserves last N tool turns verbatim (default 3)", () => {
    const msgs = buildHistory(10, 10);
    const out = compactSubAgentMessages(msgs);
    // Last 3 turns = 6 messages; verify the trailing slice is referentially equal.
    for (let i = 1; i <= 6; i++) {
      expect(out[out.length - i]).toBe(msgs[msgs.length - i]);
    }
  });

  it("keeps an OLDER authoritative muonroi-docs MCP result verbatim while eliding low-value peers (session 584ba476c07a)", () => {
    // History: an early muonroi-docs setup_guide (older than keepLast=3) + many
    // low-value tool turns. The ecosystem doc must survive compaction so the
    // agent stays grounded on the source it was nudged to fetch first.
    const docsValue = bigText("ECOSYSTEM_DOCS", 6); // ~6kb authoritative payload
    const msgs: ModelMessage[] = [
      { role: "system", content: "You are the agent." },
      { role: "user", content: "ecosystem question" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call_docs",
            toolName: "mcp_muonroi-docs__setup_guide",
            input: JSON.stringify({ component: "ecosystem" }),
          },
        ],
      } as unknown as ModelMessage,
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_docs",
            toolName: "mcp_muonroi-docs__setup_guide",
            output: { type: "text", value: docsValue },
          },
        ],
      } as unknown as ModelMessage,
    ];
    // Pile on low-value turns to push well past threshold and make the docs turn "old".
    for (let i = 1; i <= 10; i++) {
      const t = toolTurn(i, 10);
      (t[1] as any).content[0].toolName = "mcp_filesystem__list_directory"; // low-value MCP
      (t[0] as any).content[0].toolName = "mcp_filesystem__list_directory";
      msgs.push(...t);
    }

    const out = compactSubAgentMessages(msgs);
    expect(out).not.toBe(msgs); // compaction fired

    // The muonroi-docs result is kept verbatim (full payload, no stub).
    const docsMsg = out.find(
      (m) =>
        m.role === "tool" &&
        Array.isArray(m.content) &&
        (m.content as any)[0]?.toolName === "mcp_muonroi-docs__setup_guide",
    );
    const docsOut = (docsMsg?.content as any)[0].output.value as string;
    expect(docsOut).toBe(docsValue);
    expect(docsOut).not.toMatch(/elided by/);

    // A low-value filesystem MCP peer from an OLD turn IS stubbed.
    const stubbed = out.some(
      (m) =>
        m.role === "tool" &&
        Array.isArray(m.content) &&
        typeof (m.content as any)[0]?.output?.value === "string" &&
        (m.content as any)[0].output.value.includes("elided by"),
    );
    expect(stubbed).toBe(true);
  });

  it("rewrites older tool-result parts with elision stub", () => {
    const msgs = buildHistory(10, 10);
    // Neutralize tool so the basic elision test is not affected by high-value auto-keep (idea 1).
    for (const m of msgs) {
      if (m.role === "tool" && Array.isArray(m.content)) {
        (m.content as any)[0].toolName = "other_tool";
      }
    }
    const out = compactSubAgentMessages(msgs);
    // First tool message is at index 3 (system, user, asst, tool, ...).
    const firstToolMsg = out[3]!;
    expect(firstToolMsg.role).toBe("tool");
    const parts = firstToolMsg.content as unknown as ReadonlyArray<Record<string, unknown>>;
    const tr = parts[0] as { type: string; output: { type: string; value: string } };
    expect(tr.type).toBe("tool-result");
    expect(tr.output.value).toMatch(/earlier tool_result for tool=other_tool/);
    expect(tr.output.value).toMatch(/elided by sub-agent compactor/);
  });

  // Regression: an elided tool-call `input` is serialized into OpenAI
  // `tool_calls[].function.arguments`, which the spec defines as a JSON string
  // that parses to an OBJECT. A bare string parses to a JSON *string* and is
  // malformed there — StepFun renders history through a Jinja chat template
  // that does `arguments | fromjson` and iterates the result, so a non-object
  // 400s the entire request with "No filter named 'fromjson' found"
  // (measured 2026-09-03, step-3.7-flash). Every elided tool-call input must
  // therefore stay an object, while remaining un-copyable as a tool schema.
  it("elided tool-call args stay a JSON object (wire-valid arguments)", () => {
    // Tool-call args are only elided above 80 chars, so buildHistory's tiny
    // `{path}` inputs are left alone — give the calls a real payload.
    const msgs = buildHistory(10, 10);
    for (const m of msgs) {
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const part of m.content as unknown as Array<Record<string, unknown>>) {
        if (part.type === "tool-call") {
          part.input = JSON.stringify({ path: "/tmp/f.txt", contents: "y".repeat(500) });
        }
      }
    }
    const out = compactSubAgentMessages(msgs);

    let checked = 0;
    for (const m of out) {
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const part of m.content as unknown as ReadonlyArray<Record<string, unknown>>) {
        if (part.type !== "tool-call") continue;
        const input = part.input;
        if (typeof input === "string" && !input.startsWith("[earlier call args elided")) continue;
        // Elided inputs specifically: must be an object, never a bare marker string.
        if (typeof input === "object" && input !== null) {
          const note = (input as Record<string, unknown>).__elided_note;
          if (typeof note !== "string") continue;
          expect(note).toMatch(/elided by sub-agent compactor/);
          // What actually goes on the wire must parse back to an object.
          expect(JSON.parse(JSON.stringify(input))).toBeTypeOf("object");
          expect(Array.isArray(JSON.parse(JSON.stringify(input)))).toBe(false);
          checked++;
        } else {
          expect.unreachable(`elided tool-call input must be an object, got ${typeof input}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0); // the fixture must actually elide something
  });

  it("re-compacting an already-elided tool-call input is a no-op (idempotent)", () => {
    const msgs = buildHistory(10, 10);
    for (const m of msgs) {
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const part of m.content as unknown as Array<Record<string, unknown>>) {
        if (part.type === "tool-call") {
          part.input = JSON.stringify({ path: "/tmp/f.txt", contents: "y".repeat(500) });
        }
      }
    }
    const once = compactSubAgentMessages(msgs);
    const twice = compactSubAgentMessages(once);
    // Byte-stable: a second pass must not re-wrap the marker (cache-prefix churn).
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
  });

  it("respects custom threshold (no compaction when threshold raised)", () => {
    const msgs = buildHistory(10, 10);
    const out = compactSubAgentMessages(msgs, { thresholdChars: 500_000 });
    // No rewrite — every tool result still references the original object.
    for (let i = 3; i < msgs.length; i++) {
      if (msgs[i]?.role === "tool") {
        expect(out[i]).toBe(msgs[i]);
      }
    }
  });

  it("keepLastTurns=0 compacts every tool turn (no trailing window preserved)", () => {
    const msgs = buildHistory(10, 10);
    // Neutralize so high-value (idea 1) does not override keep=0 for this test's intent.
    for (const m of msgs) {
      if (m.role === "tool" && Array.isArray(m.content)) {
        (m.content as any)[0].toolName = "other_tool";
      }
    }
    const out = compactSubAgentMessages(msgs, { keepLastTurns: 0 });
    // Every tool message in the output is a compacted stub.
    for (let i = 0; i < out.length; i++) {
      if (out[i]?.role !== "tool") continue;
      const parts = out[i]!.content as unknown as ReadonlyArray<Record<string, unknown>>;
      const tr = parts[0] as { output: { value: string } };
      expect(tr.output.value).toMatch(/sub-agent compactor/);
    }
  });

  it("env override raises threshold → no compaction", () => {
    // The compactor itself doesn't read env (settings.ts does), but verify the
    // option pipeline does what callers expect.
    const msgs = buildHistory(10, 10);
    const out = compactSubAgentMessages(msgs, { thresholdChars: 1_000_000 });
    expect(cumulativeMessageChars(out)).toBe(cumulativeMessageChars(msgs));
  });

  // F2 — envelope counted in threshold
  it("envelopeChars contributes to threshold check (F2)", () => {
    const msgs = buildHistory(2, 5); // only ~10kb of messages
    // Without envelope: well below 80K → no compaction.
    const noEnv = compactSubAgentMessages(msgs);
    expect(cumulativeMessageChars(noEnv)).toBe(cumulativeMessageChars(msgs));
    // With 100K envelope: total > 80K → compactor fires (but only 2 turns
    // means everything is in the keep window, so still no-op).
    const withEnvInput = buildHistory(10, 5);
    for (const m of withEnvInput) {
      if (m.role === "tool" && Array.isArray(m.content)) {
        (m.content as any)[0].toolName = "other_tool";
      }
    }
    const withEnv = compactSubAgentMessages(withEnvInput, {
      thresholdChars: 80_000,
      envelopeChars: 100_000,
    });
    // 10 turns × 5kb ≈ 50K + 100K envelope = 150K → fires; older stubs land.
    let foundStub = false;
    for (const m of withEnv) {
      if (m.role !== "tool" || !Array.isArray(m.content)) continue;
      for (const p of m.content as ReadonlyArray<Record<string, unknown>>) {
        if (p.type !== "tool-result") continue;
        const o = (p as { output?: { value?: string } }).output;
        if (typeof o?.value === "string" && /elided by sub-agent compactor/.test(o.value)) {
          foundStub = true;
        }
      }
    }
    expect(foundStub).toBe(true);
  });

  // F1 (revised, A3 cache-stability) — compaction is IDEMPOTENT.
  //
  // Previously a second pass super-shrank existing stubs further, mutating
  // their content every round. In the agentic loop the compactor runs once
  // per streamText call, so an already-stubbed message changed bytes on every
  // call → the OpenAI prompt-cache prefix churned (forensics: 0% cache hit on
  // calls 1-4, only stabilising by call 5). Terminal stubs let the prefix
  // cache from call 2. The marginal extra shrink is not worth the cache loss.
  it("is idempotent (fixed point) — compacting twice equals once, keeping the cached prefix stable", () => {
    const msgs = buildHistory(12, 10);
    const once = compactSubAgentMessages(msgs);
    const twice = compactSubAgentMessages(once);
    expect(twice).toEqual(once);
  });

  it("does NOT rewrite an already-written stub on re-compaction (terminal stubs)", () => {
    const msgs = buildHistory(12, 10);
    const firstPass = compactSubAgentMessages(msgs);
    const total = cumulativeMessageChars(firstPass);
    // Force another pass with a lower threshold; existing stubs must be byte-identical.
    const secondPass = compactSubAgentMessages(firstPass, { thresholdChars: Math.floor(total / 2) });
    const stubsOf = (arr: ReadonlyArray<{ role: string; content: unknown }>): string[] =>
      arr
        .flatMap((m) =>
          Array.isArray(m.content)
            ? (m.content as ReadonlyArray<Record<string, unknown>>)
                .filter((p) => p.type === "tool-result")
                .map((p) => (p as { output?: { value?: string } }).output?.value)
            : [],
        )
        .filter((v): v is string => typeof v === "string" && /elided by sub-agent compactor/.test(v));
    // Every stub the first pass produced is present, byte-identical, after re-compaction.
    for (const s of stubsOf(firstPass)) {
      expect(stubsOf(secondPass)).toContain(s);
    }
  });

  // G1 — context-window-aware threshold
  it("contextWindowTokens overrides char threshold to fire earlier (G1)", () => {
    // 8K window × 0.5 ratio × 4 chars/token = 16K char budget.
    // Build 30K of messages — char-threshold 80K would NOT fire, but the
    // tiny window MUST trigger compaction.
    const msgs = buildHistory(6, 5); // ~30K chars
    // Neutral tool name so high-value heuristic (idea 1) does not force-keep everything.
    for (const m of msgs) {
      if (m.role === "tool" && Array.isArray(m.content)) {
        (m.content as any)[0].toolName = "other_tool";
      }
    }
    const out = compactSubAgentMessages(msgs, {
      thresholdChars: 80_000, // would normally skip
      contextWindowTokens: 8_000,
      contextFillRatio: 0.5,
    });
    // Earlier tool results stubbed.
    let stubbed = 0;
    for (const m of out) {
      if (m.role !== "tool" || !Array.isArray(m.content)) continue;
      for (const p of m.content as ReadonlyArray<Record<string, unknown>>) {
        if (p.type !== "tool-result") continue;
        const o = (p as { output?: { value?: string } }).output;
        if (typeof o?.value === "string" && /elided by sub-agent compactor/.test(o.value)) {
          stubbed += 1;
        }
      }
    }
    expect(stubbed).toBeGreaterThan(0);
  });

  // G2 — dynamic keepLastTurns shrinks when context is near full
  it("shrinks keepLastTurns when context fill ≥ 80% (G2)", () => {
    // Window 8K, message+envelope chars ≈ 7K tokens × 4 = 28K → 0.875 fill.
    // keepLastTurns starts at 5; should drop to 1 → more turns get stubbed.
    const msgs = buildHistory(10, 3); // ~30K chars ≈ 7.5K tokens
    // Neutral tool so high-value (idea 1) does not interfere with dynamic keepLast count.
    for (const m of msgs) {
      if (m.role === "tool" && Array.isArray(m.content)) {
        (m.content as any)[0].toolName = "other_tool";
      }
    }
    const out = compactSubAgentMessages(msgs, {
      thresholdChars: 10_000,
      keepLastTurns: 5,
      contextWindowTokens: 8_000,
      contextFillRatio: 0.3,
    });
    // Count NON-stubbed tool messages (these were kept verbatim).
    let kept = 0;
    for (const m of out) {
      if (m.role !== "tool" || !Array.isArray(m.content)) continue;
      for (const p of m.content as ReadonlyArray<Record<string, unknown>>) {
        if (p.type !== "tool-result") continue;
        const o = (p as { output?: { value?: string } }).output;
        if (typeof o?.value === "string" && !/elided/.test(o.value)) {
          kept += 1;
        }
      }
    }
    // Effective keepLast was 1 (not 5) → only 1 tool result kept verbatim.
    expect(kept).toBe(1);
  });

  // Idea 1: high-value tool results kept verbatim even when older than keepLast
  it("keeps high-value tool results (read_file/grep on src + error/PLAN) verbatim (idea 1)", () => {
    const msgs = buildHistory(8, 4);
    // Force a high-value marker in an early turn (index ~3-4)
    const earlyTool = msgs[3] as any;
    if (earlyTool?.content?.[0]) {
      earlyTool.content[0].output = { type: "text", value: "PLAN.md\nsrc/index.ts\nerror: critical" };
    }
    const out = compactSubAgentMessages(msgs, { thresholdChars: 10_000, keepLastTurns: 2 });
    // The early high-value one should not be stubbed.
    const earlyOut = out[3] as any;
    const val = earlyOut?.content?.[0]?.output?.value || "";
    expect(val).not.toMatch(/elided by .* compactor/);
  });

  // Idea 3: explicit keepToolIds bypasses elision
  it("respects keepToolIds (idea 3) — specific ids kept even if old", () => {
    const msgs = buildHistory(6, 5);
    const targetId = "call_2"; // early turn
    const out = compactSubAgentMessages(msgs, {
      thresholdChars: 10_000,
      keepLastTurns: 1,
      keepToolIds: [targetId],
    });
    let keptExplicit = false;
    for (const m of out) {
      if (m.role !== "tool" || !Array.isArray(m.content)) continue;
      const tr = (m.content as any)[0];
      if (tr?.toolCallId === targetId && typeof tr.output?.value === "string" && !/elided/.test(tr.output.value)) {
        keptExplicit = true;
      }
    }
    expect(keptExplicit).toBe(true);
  });

  it("elides low-value large read_file results while keeping high-value ones", () => {
    // Turn 1: large low-value read_file output (15000 chars of 'x', no ts/src/PLAN/error keywords)
    const lowValueOutput = "x".repeat(15000);
    // Turn 2: large high-value read_file output containing 'error'
    const highValueOutputWithError = "error: failed to load module\n" + "x".repeat(15000);
    // Turn 3: small source file read (5000 chars of 'x' containing 'src/index.ts')
    const highValueSourceOutput = "src/index.ts\n" + "x".repeat(5000);

    const msgs: ModelMessage[] = [
      { role: "system", content: "You are the agent." },
      { role: "user", content: "perform task" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call_low", toolName: "read_file", input: {} }],
      } as unknown as ModelMessage,
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_low",
            toolName: "read_file",
            output: { type: "text", value: lowValueOutput },
          },
        ],
      } as unknown as ModelMessage,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call_err", toolName: "read_file", input: {} }],
      } as unknown as ModelMessage,
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_err",
            toolName: "read_file",
            output: { type: "text", value: highValueOutputWithError },
          },
        ],
      } as unknown as ModelMessage,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call_src", toolName: "read_file", input: {} }],
      } as unknown as ModelMessage,
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_src",
            toolName: "read_file",
            output: { type: "text", value: highValueSourceOutput },
          },
        ],
      } as unknown as ModelMessage,
      // Add a couple of low-value turns to push past threshold and keepLast turns (keepLast=1)
      ...toolTurn(9, 10),
    ];
    // Force low value on the final kept turn
    (msgs[msgs.length - 1] as any).content[0].toolName = "other_tool";

    const out = compactSubAgentMessages(msgs, { thresholdChars: 10_000, keepLastTurns: 1 });

    // low-value large read_file MUST be elided
    const lowValMsg = out.find(
      (m) => m.role === "tool" && Array.isArray(m.content) && (m.content as any)[0]?.toolCallId === "call_low",
    );
    expect((lowValMsg?.content as any)[0].output.value).toMatch(/elided by sub-agent compactor/);

    // high-value large error read_file MUST NOT be elided
    const errValMsg = out.find(
      (m) => m.role === "tool" && Array.isArray(m.content) && (m.content as any)[0]?.toolCallId === "call_err",
    );
    expect((errValMsg?.content as any)[0].output.value).toBe(highValueOutputWithError);

    // high-value small source read_file MUST NOT be elided
    const srcValMsg = out.find(
      (m) => m.role === "tool" && Array.isArray(m.content) && (m.content as any)[0]?.toolCallId === "call_src",
    );
    expect((srcValMsg?.content as any)[0].output.value).toBe(highValueSourceOutput);
  });

  it("T1.1 — strips reasoning parts from old assistant turns when stripOldReasoning is enabled", () => {
    // Build history with reasoning parts in assistant messages
    const msgs: ModelMessage[] = [
      { role: "system", content: "You are an agent." },
      { role: "user", content: "fix the bug" },
    ];
    // Add 6 tool turns with reasoning in assistant messages
    for (let i = 1; i <= 6; i++) {
      msgs.push({
        role: "assistant",
        content: [
          { type: "reasoning", text: `Thinking about step ${i}... ${"x".repeat(3000)}` },
          { type: "text", text: `Step ${i} analysis` },
          { type: "tool-call", toolCallId: `call_${i}`, toolName: "bash", input: `echo ${i}` },
        ],
      } as unknown as ModelMessage);
      msgs.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `call_${i}`,
            toolName: "bash",
            output: { type: "text", value: bigText(`R${i}`, 2) },
          },
        ],
      } as unknown as ModelMessage);
    }

    const out = compactSubAgentMessages(msgs, {
      thresholdChars: 1000, // force compaction
      keepLastTurns: 2,
      stripOldReasoning: true,
    });

    // Old turns (1-4) should have reasoning stripped
    const oldAssistants = out.filter(
      (m, idx) => m.role === "assistant" && idx < out.length - 4, // before the last 2 turn pairs
    );
    for (const m of oldAssistants) {
      const content = m.content as Array<Record<string, unknown>>;
      if (!Array.isArray(content)) continue;
      const hasReasoning = content.some((p) => p.type === "reasoning");
      expect(hasReasoning).toBe(false);
    }

    // Recent turns (last 2) should still have reasoning
    const recentAssistants = out.filter((m, idx) => m.role === "assistant" && idx >= out.length - 4);
    for (const m of recentAssistants) {
      const content = m.content as Array<Record<string, unknown>>;
      if (!Array.isArray(content)) continue;
      const hasReasoning = content.some((p) => p.type === "reasoning");
      expect(hasReasoning).toBe(true);
    }
  });

  it.each([true, "all"] as const)("preserves replay reasoning in old turns and tail mode %s", (stripTailReasoning) => {
    const replayParts = [
      { type: "reasoning", text: "summary", providerOptions: { openai: { itemId: "rs_fixture" } } },
      { type: "reasoning", text: "", providerOptions: { openai: { reasoningEncryptedContent: "opaque" } } },
      { type: "reasoning", text: "", providerOptions: { anthropic: { signature: "signed" } } },
      { type: "reasoning", text: "", providerOptions: { anthropic: { redactedData: "opaque" } } },
    ] as const;
    const messages = buildHistory(6, 1).map((message): ModelMessage => {
      if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
      return {
        ...message,
        content: [...replayParts, { type: "reasoning", text: "discardable" }, ...message.content],
      };
    });
    const original = structuredClone(messages);
    const options = { thresholdChars: 0, keepLastTurns: 2, stripOldReasoning: true, stripTailReasoning };
    const compacted = compactSubAgentMessages(messages, options);
    expect(compactSubAgentMessages(compacted, options)).toEqual(compacted);
    expect(messages).toEqual(original);
    for (const [index, message] of compacted.entries()) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      const toolCallId = `call_${Math.floor(index / 2)}`;
      expect(message.content.at(-1)).toMatchObject({ type: "tool-call", toolCallId });
      expect(compacted[index + 1]?.content).toMatchObject([{ type: "tool-result", toolCallId }]);
      const keepNewestPlain = stripTailReasoning === true && index === compacted.length - 2;
      expect(message.content.slice(0, -1)).toEqual(
        keepNewestPlain ? [...replayParts, { type: "reasoning", text: "discardable" }] : replayParts,
      );
    }
  });

  it.each([
    true,
    false,
  ])("replays reasoning before the function call on the Responses wire (store=%s)", async (store) => {
    const messages: ModelMessage[] = [
      { role: "user", content: "Read the fixture." },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "",
            providerOptions: { openai: { itemId: "rs_fixture", reasoningEncryptedContent: "opaque" } },
          },
          {
            type: "tool-call",
            toolCallId: "call_fixture",
            toolName: "read_file",
            input: { path: "fixture.txt" },
            providerOptions: { openai: { itemId: "fc_fixture" } },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_fixture",
            toolName: "read_file",
            output: { type: "text", value: "contents" },
          },
        ],
      },
    ];
    const compacted = compactSubAgentMessages(messages, {
      thresholdChars: 0,
      keepLastTurns: 1,
      stripOldReasoning: true,
    });
    let input: unknown;
    const provider = createOpenAI({
      apiKey: "offline-fixture",
      fetch: async (_url, init) => {
        input = JSON.parse(String(init?.body)).input;
        return Response.json({ error: { message: "end of fixture" } }, { status: 400 });
      },
    });
    await expect(
      generateText({
        model: provider.responses("gpt-5.4"),
        messages: compacted,
        providerOptions: { openai: { store } },
        maxRetries: 0,
      }),
    ).rejects.toThrow("end of fixture");
    expect(input).toEqual([
      expect.objectContaining({ role: "user" }),
      store
        ? { type: "item_reference", id: "rs_fixture" }
        : { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "opaque" },
      expect.objectContaining(
        store
          ? { type: "item_reference", id: "fc_fixture" }
          : { type: "function_call", id: "fc_fixture", call_id: "call_fixture" },
      ),
      expect.objectContaining({
        type: "function_call_output",
        call_id: "call_fixture",
        output: expect.stringContaining("contents"),
      }),
    ]);
  });

  it("T1.1 — does NOT strip reasoning when stripOldReasoning is false (default)", () => {
    const msgs: ModelMessage[] = [
      { role: "system", content: "You are an agent." },
      { role: "user", content: "fix the bug" },
    ];
    for (let i = 1; i <= 4; i++) {
      msgs.push({
        role: "assistant",
        content: [
          { type: "reasoning", text: `Thinking... ${"x".repeat(3000)}` },
          { type: "tool-call", toolCallId: `call_${i}`, toolName: "bash", input: `echo ${i}` },
        ],
      } as unknown as ModelMessage);
      msgs.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `call_${i}`,
            toolName: "bash",
            output: { type: "text", value: bigText(`R${i}`, 2) },
          },
        ],
      } as unknown as ModelMessage);
    }

    const out = compactSubAgentMessages(msgs, {
      thresholdChars: 1000,
      keepLastTurns: 1,
      stripOldReasoning: false, // explicitly off
    });

    // All assistant messages should still have reasoning parts
    const assistants = out.filter((m) => m.role === "assistant");
    for (const m of assistants) {
      const content = m.content as Array<Record<string, unknown>>;
      if (!Array.isArray(content)) continue;
      const hasReasoning = content.some((p) => p.type === "reasoning");
      expect(hasReasoning).toBe(true);
    }
  });

  describe("sliceMessageHistory & Step 4 truncation", () => {
    it("preserves system prompt and user start while slicing excess messages", () => {
      const msgs: ModelMessage[] = [
        { role: "system", content: "system prompt" },
        { role: "user", content: "first prompt" },
        { role: "assistant", content: "first answer" },
        { role: "user", content: "second prompt" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-1", toolName: "bash", input: "ls" }],
        } as unknown as ModelMessage,
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "call-1", toolName: "bash", output: "file1" }],
        } as unknown as ModelMessage,
        { role: "assistant", content: "second answer" },
        { role: "user", content: "third prompt" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-2", toolName: "bash", input: "pwd" }],
        } as unknown as ModelMessage,
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "call-2", toolName: "bash", output: "/dir" }],
        } as unknown as ModelMessage,
        { role: "assistant", content: "third answer" },
      ];

      // Slicing to max 5 messages should start cleanly at a user message
      const sliced = sliceMessageHistory(msgs, 5);
      expect(sliced[0].role).toBe("system");
      expect(sliced[1].role).toBe("user");
      // Slicing walked backward to find a user message start that satisfies max 5.
      // Last messages:
      // assistant: third answer (idx 10) -> tool result 2 (idx 9) -> assistant call 2 (idx 8) -> user third prompt (idx 7).
      // That is 4 messages. Since kept must start with user, it stops at idx 7.
      // So kept messages are from idx 7 onwards: [user third prompt, assistant call 2, tool result 2, assistant third answer]
      expect(sliced).toHaveLength(5); // 1 system + 4 kept messages
      expect(sliced[1].content).toBe("third prompt");
    });

    it("does not orphaned tool-calls and tool-results", () => {
      const msgs: ModelMessage[] = [
        { role: "system", content: "system prompt" },
        { role: "user", content: "prompt" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-99", toolName: "bash", input: "whoami" }],
        } as unknown as ModelMessage,
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "call-99", toolName: "bash", output: "root" }],
        } as unknown as ModelMessage,
        { role: "assistant", content: "hello" },
      ];

      // Even if maxMessages is 2, it shouldn't split assistant call-99 and tool result-99.
      // Walking backward:
      // - assistant: hello (count 1)
      // - tool: result-99 (count 2, pendingToolCalls = {call-99})
      // - assistant: call-99 (count 3, pendingToolCalls = {})
      // - user: prompt (count 4, clean user start)
      // So it must keep 4 messages + 1 system = 5 messages.
      const sliced = sliceMessageHistory(msgs, 2);
      expect(sliced).toHaveLength(5);
      expect(sliced[1].role).toBe("user");
    });

    it("preserves identity when >30 messages but below threshold (regression: phantom compaction records)", () => {
      // Regression for session c43cc481a16e: 28 compaction records, 0 elisions.
      // Root cause: sliceMessageHistory created a new array BEFORE the threshold
      // check, so even when below threshold the returned array had a different
      // identity → caller fired recordCompaction falsely.
      const msgs = buildHistory(35, 1); // 35 turns ≈ 72 messages, ~35K chars
      const out = compactSubAgentMessages(msgs, {
        envelopeChars: 60_000, // total ≈ 95K
        thresholdChars: 200_000, // well above total → below threshold
      });

      // MUST be strict identity — no phantom compaction
      expect(out).toBe(msgs);
    });

    it("triggers slicing when threshold exceeded and messages count is > 30", () => {
      const msgs: ModelMessage[] = [
        { role: "system", content: "system" },
        { role: "user", content: "start" },
      ];
      for (let i = 0; i < 20; i++) {
        msgs.push({ role: "assistant", content: `helper ${i}` });
        msgs.push({ role: "user", content: `next question ${i}` });
      }

      const out = compactSubAgentMessages(msgs, {
        envelopeChars: 60_000, // total ≈ 61K
        thresholdChars: 50_000, // below threshold — compaction warranted
      });

      expect(out.length).toBeLessThanOrEqual(msgs.length);
      expect(out[0].role).toBe("system");
      expect(out[1].role).toBe("user");
    });
  });
});

describe("subagent-compactor: applyCompactionHysteresis (O3)", () => {
  // A user message + N appended tool turns; each "runCompaction" stub returns a
  // deterministic compacted array (marker) so we can assert freeze/hold/append.
  const msg = (id: string): ModelMessage => ({ role: "user", content: id }) as ModelMessage;
  const history = (n: number): ModelMessage[] => Array.from({ length: n }, (_, i) => msg(`m${i}`));

  it("first call over threshold compacts and freezes state", () => {
    const stripped = history(10);
    const compactedMarker = [msg("SYS"), msg("STUB")];
    const r = applyCompactionHysteresis({
      stripped,
      currChars: 200_000,
      hysteresis: 1.15,
      state: initCompactionHysteresisState(),
      runCompaction: () => compactedMarker,
    });
    expect(r.didRecompact).toBe(true);
    expect(r.compacted).toBe(compactedMarker);
    expect(r.state.frozenCompacted).toBe(compactedMarker);
    expect(r.state.frozenStrippedLen).toBe(10);
    expect(r.state.lastCompactTriggerChars).toBe(200_000);
  });

  it("holds the frozen prefix and appends only the new tail within the ceiling", () => {
    const frozen = [msg("SYS"), msg("STUB")];
    const state = { frozenCompacted: frozen, frozenStrippedLen: 10, lastCompactTriggerChars: 200_000 };
    // grew from 10 → 13 messages; chars 210k < 200k*1.15 = 230k → HOLD
    const stripped = history(13);
    let ran = false;
    const r = applyCompactionHysteresis({
      stripped,
      currChars: 210_000,
      hysteresis: 1.15,
      state,
      runCompaction: () => {
        ran = true;
        return [];
      },
    });
    expect(ran).toBe(false); // did NOT re-run the compactor
    expect(r.didRecompact).toBe(false);
    // prefix byte-stable: frozen prefix preserved, only the 3 new tail msgs appended
    expect(r.compacted.slice(0, 2)).toEqual(frozen);
    expect(r.compacted.length).toBe(5); // 2 frozen + 3 delta (m10,m11,m12)
    expect(r.compacted[2]).toEqual(msg("m10"));
  });

  it("re-compacts once growth passes the hysteresis ceiling", () => {
    const frozen = [msg("SYS")];
    const state = { frozenCompacted: frozen, frozenStrippedLen: 10, lastCompactTriggerChars: 200_000 };
    const stripped = history(20);
    const recompacted = [msg("SYS2")];
    // 240k > 200k*1.15 = 230k → RE-COMPACT
    const r = applyCompactionHysteresis({
      stripped,
      currChars: 240_000,
      hysteresis: 1.15,
      state,
      runCompaction: () => recompacted,
    });
    expect(r.didRecompact).toBe(true);
    expect(r.compacted).toBe(recompacted);
    expect(r.state.frozenCompacted).toBe(recompacted);
    expect(r.state.lastCompactTriggerChars).toBe(240_000);
  });

  it("hysteresis <= 1.0 disables freeze — always recompacts, never stores state", () => {
    const stripped = history(10);
    const marker = [msg("C")];
    const r = applyCompactionHysteresis({
      stripped,
      currChars: 200_000,
      hysteresis: 1.0,
      state: initCompactionHysteresisState(),
      runCompaction: () => marker,
    });
    expect(r.compacted).toBe(marker);
    expect(r.state.frozenCompacted).toBeNull(); // no freeze
  });

  it("under threshold (compactor no-op returns same ref) does not freeze", () => {
    const stripped = history(4);
    const r = applyCompactionHysteresis({
      stripped,
      currChars: 50_000,
      hysteresis: 1.15,
      state: initCompactionHysteresisState(),
      runCompaction: () => stripped, // no-op: returns same reference
    });
    expect(r.didRecompact).toBe(false);
    expect(r.compacted).toBe(stripped);
    expect(r.state.frozenCompacted).toBeNull();
  });
});
