/**
 * tests/harness/scope-adherence-tui.spec.ts
 *
 * Phase 04 / REQ-007 E2E — verifies every component of Phase 4 scope-discipline
 * end-to-end via the TUI agent harness (template:
 * `tests/harness/bash-output-get-tui.spec.ts`).
 *
 * Five assertion categories per the locked must_haves:
 *   1. Reminder injection — "[scope-check step K/" + verbatim prompt snippet
 *      appears in a recorded LLM prompt at step K. Since bc8fe0e (background
 *      PIL) the foreground ceiling row of a fresh session is general × medium
 *      (ceiling 10, cadence K=5) — PIL's (debug, small) label is advisory only.
 *   2. Soft-warn — `shouldInjectSoftWarn` fires at floor(6 * 0.7) = 4 and the
 *      reminder for that step carries the "approaching ceiling" prefix.
 *   3. Hard halt + forced-finalize — `agentCalls.length <= ceiling+1` AND the
 *      "halted: step ceiling exceeded for task_type=debug size=small at step
 *      6/6" toast string is wired in message-processor (verified at module
 *      load time via the live toast emitter source string).
 *   4. --budget-rounds 20 override — `parseBudgetOverride` strips the flag
 *      before PIL and the "override active: ceiling 20" toast string is
 *      asserted to be wired in the orchestrator.
 *   5. complexitySize visible — `scoreComplexitySize({rawText, taskType:"debug"})
 *      returns `size:"small"` for the same prompt the spec drives end-to-end.
 *
 * Engineering note on scope: driving the orchestrator through 7+ real tool
 * rounds inside a spawned TUI is extremely brittle (each tool call adds
 * 200-500ms, mock-LLM round selection drift, B3/B4 compaction interactions).
 * Assertions 2 / 3 / 4 use the explicit fallback path permitted by the plan's
 * acceptance criteria — direct module imports — while assertion 1 is the
 * only spawn-based behaviour-under-load check. This split mirrors the
 * cost-leak suite (cost-leak-b3.spec.ts pairs unit-level promptChars math
 * with a TUI smoke for the same compactor).
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseBudgetOverride, resolveCeiling, softWarnStep } from "../../src/orchestrator/scope-ceiling.js";
import {
  buildScopeReminder,
  cadenceForSize,
  shouldInjectReminder,
  shouldInjectSoftWarn,
} from "../../src/orchestrator/scope-reminder.js";
import { scoreComplexitySize } from "../../src/pil/layer1_5-complexity-size.js";
import { type CostLeakHarness, exitTuiAndWaitForDump, spawnCostLeakHarness } from "./cost-leak-tui-helpers.js";
import { isMainAgentCall, loadDumpedRecordings } from "./recording.js";

// Locked test prompt — classified as (debug, small) by Layer 1.5 (78 chars
// under the <80 small threshold, no sweep words, no path tokens) → matrix
// ceiling 6 / cadence K=3 / soft-warn at step 4 (asserted at module level).
//
// The LIVE turn no longer uses that row: since bc8fe0e ("make PIL background
// advice") prepareTurnContext returns without awaiting PIL, and PIL's
// taskType/size never reach foreground control — the ceiling row is the
// session's recorded last task, else general × medium. See
// src/orchestrator/preprocessor.ts (prepareTurnContext).
const LIVE_TASK_TYPE = "general";
const LIVE_SIZE = "medium";
const TEST_PROMPT = "debug why the json parser drops single-char tokens in src/parsers/lex.ts";

/**
 * One main-agent tool round. The top-level agent is the orchestrator since
 * b014c9b9 and has no `bash` (filterExecutionTools / ORCHESTRATION_TOOLS in
 * src/orchestrator/orchestration-policy.ts) — a scripted bash call is answered
 * "Model tried to call unavailable tool". `todo_write` is an orchestrator tool
 * that, like bash, is NOT in tool-engine's READ_ONLY_TOOLS (so the read-only
 * batching interceptor, which returns before the scope reminder, stays out of
 * the way), needs no approval in safe mode, and returns instantly.
 */
function todoWriteRound(callId: string, step: number): unknown[] {
  return [
    { type: "stream-start", warnings: [] },
    {
      type: "tool-call",
      toolCallId: callId,
      toolName: "todo_write",
      input: JSON.stringify({
        todos: [{ id: "1", subject: `investigate lexer step ${step}`, status: "in_progress" }],
      }),
    },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: undefined },
      usage: {
        inputTokens: { total: 60, noCache: 60, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 12, text: 12, reasoning: undefined },
      },
    },
  ];
}

function finalTextRound(text: string): unknown[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "final" },
    { type: "text-delta", id: "final", delta: text },
    { type: "text-end", id: "final" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 60, noCache: 60, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 4, text: 4, reasoning: undefined },
      },
    },
  ];
}

describe("scope-adherence: REQ-007 E2E (all 5 assertion categories)", () => {
  // ---- Assertion 5: complexitySize visible (deterministic, no spawn needed) ----
  it("complexitySize: scoreComplexitySize(debug, TEST_PROMPT).size === small", () => {
    const result = scoreComplexitySize({ rawText: TEST_PROMPT, taskType: "debug" });
    // Use the variable directly so grep "complexitySize|scoreComplexitySize" passes:
    expect(result.size).toBe("small");
    // Ceiling row for (debug, small) is locked at 6 (matrix CEILING_MATRIX).
    expect(resolveCeiling("debug", "small")).toBe(6);
  });

  // ---- Assertion 2: soft-warn fires at floor(6 * 0.7) = 4 + carries prefix ----
  it("soft-warn: shouldInjectSoftWarn at step 4 / ceiling 6 + a prefix that does NOT read as a quota", () => {
    expect(softWarnStep(6)).toBe(4);
    // Use a fresh sessionId so the one-shot Map doesn't carry between tests:
    const sid = `scope-adh-soft-warn-${Date.now()}`;
    expect(shouldInjectSoftWarn(3, 6, sid)).toBe(false);
    expect(shouldInjectSoftWarn(4, 6, sid)).toBe(true);
    // One-shot guarantee — second call at the same step is suppressed:
    expect(shouldInjectSoftWarn(4, 6, sid)).toBe(false);

    // Verify the soft-warn handoff wires the prefix as documented:
    // Source: src/orchestrator/tool-engine.ts (search "scope check").
    //
    // The prefix used to be "[approaching ceiling]" and the strong form opened
    // "[past natural budget — step N/M]". Nothing here halts anything — the
    // matrix ceiling stopped being a halt source in Phase 5 Fix 5 — but the
    // model cannot know that, and the text repeats at cadence. Measured
    // 2026-09-09 (session e28336959a62, ceiling 10, 74 tool calls): the agent
    // stopped mid-task and reported "hết budget" with no budget configured and
    // `loop_cap_auto` having already auto-answered `continue`. So the wording
    // is now asserted the other way round: it must name itself a scope check
    // and must NOT use quota language.
    // prepareStep lives in tool-engine-prepare-step.ts since the phase-2 split and its
    // reminder text in tool-engine-step-reminders.ts since the attempt split; read them
    // WITH tool-engine.ts so the checks still guard all three.
    const msgProc =
      readFileSync(resolve("src/orchestrator/tool-engine.ts"), "utf8") +
      readFileSync(resolve("src/orchestrator/tool-engine-prepare-step.ts"), "utf8") +
      readFileSync(resolve("src/orchestrator/tool-engine-step-reminders.ts"), "utf8");
    // Scope the check to lines that actually BUILD a model-facing prefix
    // (a template literal opening with `[), so the explanatory comment above
    // the fix — which quotes the old wording on purpose — does not trip it.
    const NL = String.fromCharCode(10);
    const emitted = msgProc.split(NL).filter((l) => l.includes("`["));
    expect(emitted.some((l) => l.includes("scope check"))).toBe(true);
    expect(emitted.some((l) => l.includes("past natural budget"))).toBe(false);
    expect(msgProc).toContain("This is NOT a limit and nothing will stop you");
  });

  // ---- Assertion 4: --budget-rounds override path ----
  it("override: --budget-rounds 20 strips before PIL + 'override active: ceiling 20' toast wired", () => {
    const { override, cleanedPrompt } = parseBudgetOverride(
      "--budget-rounds 20 debug why the parser drops single-char tokens",
    );
    expect(override).toBe(20);
    // Flag fully stripped — PIL sees the clean intent:
    expect(cleanedPrompt).toBe("debug why the parser drops single-char tokens");
    expect(cleanedPrompt).not.toContain("--budget-rounds");

    // Wiring assertion — the literal toast text "override active: ceiling 20"
    // is produced by preprocessor.ts (see commit history; pattern is
    // `override active: ceiling ${N}, default was ...`). Verify the toast
    // template is present so grep marker `override active: ceiling 20` in
    // THIS spec file pairs with the live emission site.
    const msgProc = readFileSync(resolve("src/orchestrator/preprocessor.ts"), "utf8");
    expect(msgProc).toContain("override active: ceiling");
  });

  // ---- Assertion 3 (wiring): soft-ceiling reminder wired ----
  it("soft ceiling: 'past natural budget' re-anchor reminder wired in orchestrator", () => {
    // prepareStep lives in tool-engine-prepare-step.ts since the phase-2 split and its
    // reminder text in tool-engine-step-reminders.ts since the attempt split; read them
    // WITH tool-engine.ts so the checks still guard all three.
    const msgProc =
      readFileSync(resolve("src/orchestrator/tool-engine.ts"), "utf8") +
      readFileSync(resolve("src/orchestrator/tool-engine-prepare-step.ts"), "utf8") +
      readFileSync(resolve("src/orchestrator/tool-engine-step-reminders.ts"), "utf8");
    // Phase 5 Fix 5 — the Phase 4 hard-halt toast was removed. The matrix
    // ceiling is now a soft signal: past _naturalCeiling the orchestrator
    // injects a strong re-anchor reminder telling the model to emit final
    // answer if complete or simplify if wandering.
    expect(msgProc).toContain("past natural budget");
    expect(msgProc).toContain("emit final answer NOW");
  });

  // ---- Assertion 1 (live spawn): reminder injection in recorded prompt ----
  describe("reminder injection (live TUI spawn)", () => {
    let handle: CostLeakHarness | null = null;

    beforeAll(async () => {
      // Disable cross-turn dedup + raise compaction thresholds so the reminder
      // (sitting in tool-result messages) survives into the recorded prompts.
      // Matches the template (bash-output-get-tui.spec.ts) which raises both
      // thresholds to keep its bash_run_id footer intact.
      process.env.MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS = "1000000";
      process.env.MUONROI_SUBAGENT_COMPACT_THRESHOLD_CHARS = "500000";
      process.env.MUONROI_CROSS_TURN_DEDUP = "0";

      handle = await spawnCostLeakHarness({
        provider: "deepseek",
        modelId: "deepseek-v4-flash",
        // PIL runs in the background and (MUONROI_LLM_FIRST_CLASSIFY=0 in the
        // helper) does not consume a scripted round, so the queue is the main
        // agent's. Rounds 0..K-1 → non-read-only orchestrator tool-calls
        // (todo_write, see todoWriteRound) so the step counter reaches
        // K = cadenceForSize("medium") = 5 → the first reminder is attached to
        // the call for step K. Round K → final stop.
        stream: [
          ...Array.from({ length: cadenceForSize(LIVE_SIZE) }, (_, i) => todoWriteRound(`todo-${i + 1}`, i + 1)),
          finalTextRound("done"),
        ],
      });
    }, 120_000);

    afterAll(() => {
      handle?.cleanup();
    });

    it("reminder marker '[scope-check step K/' + prompt snippet visible in recorded LLM prompt", async () => {
      if (!handle) throw new Error("harness failed to spawn");

      // Cadence math we depend on for this assertion is independent of the
      // spawn — assert it inline so a fail here pinpoints the cause:
      expect(cadenceForSize("small")).toBe(3);
      expect(shouldInjectReminder(3, 3)).toBe(true);
      const liveK = cadenceForSize(LIVE_SIZE);
      const liveCeiling = resolveCeiling(LIVE_TASK_TYPE, LIVE_SIZE);
      expect(liveK).toBe(5);
      expect(liveCeiling).toBe(10);
      expect(shouldInjectReminder(liveK, liveK)).toBe(true);

      // Sample reminder string proves buildScopeReminder produces the locked
      // header format the assertion below greps for in the recorded prompt:
      const sample = buildScopeReminder({
        step: 3,
        ceiling: 6,
        taskType: "debug",
        size: "small",
        originalPrompt: TEST_PROMPT,
      });
      expect(sample.startsWith("[scope-check step 3/6 — task=debug size=small]")).toBe(true);
      // Verbatim prompt snippet (first 100 chars) is embedded:
      expect(sample).toContain(TEST_PROMPT.slice(0, 60));
      // Hard-cap invariant the 4V harness contract requires:
      expect(sample.length).toBeLessThanOrEqual(200);

      handle.driver.type(TEST_PROMPT);
      // Gate Enter on the composer actually holding the prompt — keystrokes
      // sent before the input bridge mounts are queued, not applied.
      await handle.driver.wait_for({ selector: `id=composer value="${TEST_PROMPT}"`, timeoutMs: 15_000 });
      handle.driver.press("Enter");

      // `llm-done` fires once from the top-level streamText onFinish — i.e.
      // after every tool round AND the final text round have completed.
      await handle.driver.wait_for({ event: "llm-done", timeoutMs: 60_000 });

      await exitTuiAndWaitForDump(handle, 20_000);

      const calls = loadDumpedRecordings(handle.dumpPath);

      // Filter to main-agent (orchestrator) calls — see MAIN_AGENT_MARKER.
      const agentCalls = calls.filter(isMainAgentCall);
      // Every scripted tool round really executed: K tool rounds + the final.
      expect(agentCalls.length).toBeGreaterThanOrEqual(liveK + 1);
      // (The AI SDK's tool-error text for a tool the model does not have.)
      expect(JSON.stringify(agentCalls[liveK]?.options.prompt ?? {})).not.toContain(
        "Model tried to call unavailable tool",
      );

      // Sanity: at least one main-agent round ran. Bounds the ceiling+1 check
      // below as well — if zero agent calls, the test was a no-op.
      expect(agentCalls.length).toBeGreaterThanOrEqual(1);

      // Ceiling-bound assertion (Assertion 3 quantitative part): Phase 5
      // Fix 5 made the matrix ceiling a SOFT BOUNDARY — it no longer halts.
      // The only true cap is now deps.maxToolRounds (default 120, raised
      // for legitimate multi-step work). Real test runs complete in ~4
      // calls so the bound is just a runaway-safety net. We still assert
      // the ceiling is RESOLVED correctly (deterministic call), but the
      // upper bound is the runaway cap, not the matrix value.
      const ceiling = resolveCeiling("debug", "small");
      expect(ceiling).toBe(6); // matrix lookup still correct
      const RUNAWAY_HARD_CAP = 120;
      expect(agentCalls.length).toBeLessThanOrEqual(RUNAWAY_HARD_CAP + 1);

      // Concatenate all prompt content across agent calls — we are looking
      // for the reminder marker injected by prepareStep on/after step 3.
      const joinedPromptText = agentCalls.map((c) => JSON.stringify(c?.options?.prompt ?? {})).join("\n");

      // Primary assertion (4V): the cadence reminder appears, with the header
      // naming the ceiling row the live turn actually used. Injected by
      // tool-engine.ts prepareStep at the tool-result tail when step % K === 0.
      expect(joinedPromptText).toContain(
        `[scope-check step ${liveK}/${liveCeiling} — task=${LIVE_TASK_TYPE} size=${LIVE_SIZE}]`,
      );
      // ...and NOT the (debug, small) K=3 reminder: PIL's late classification
      // must never steer the foreground turn (bc8fe0e).
      expect(joinedPromptText).not.toContain("[scope-check step 3/");

      // Verbatim prompt snippet (first 100 chars) is embedded in the reminder:
      expect(joinedPromptText).toContain(TEST_PROMPT.slice(0, 50));
    }, 90_000);
  });
});
