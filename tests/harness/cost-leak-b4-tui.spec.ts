/**
 * tests/harness/cost-leak-b4-tui.spec.ts
 *
 * Phase D B4 — TUI E2E: top-level `prepareStep` compactor rewrites older
 * tool_result parts into short summary stubs once cumulative message-chars
 * exceed MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS.
 *
 * Strategy (fall-back per Phase D constraints): rather than synthesize a
 * full `task` tool round-trip through the production sub-agent registry,
 * we lower the top-level threshold to 10_000 and drive the production
 * top-level loop with multi-round `read_file` tool-calls against a single
 * 30k-char fixture file. The orchestrator's top-level streamText prepareStep
 * (src/orchestrator/orchestrator.ts ~line 4110) is the same code path that
 * fires under real workloads, so this exercises the production wiring end
 * to end — only the trigger is synthetic.
 *
 * Verification: the first turn retains its own reads. On the second turn,
 * older reads are compacted while the current read remains visible.
 *
 * Permission mode: the top-level agent is the orchestrator (b014c9b9). It keeps
 * native read_file, but in safe mode main's read_file/grep carry
 * `needsApproval` (src/orchestrator/tool-engine.ts, "Main's new direct reads use
 * the existing SDK/UI approval path in safe mode"), so the first read parks on
 * an approval card and the loop never reaches round 2 (measured: 1 main round,
 * then the turn ended "Task incomplete"). This spec is about compaction, so it
 * runs in auto-edit, where read_file is auto-approved (AUTO_EDIT_ALLOWED).
 */

import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bestEffortRemoveSync } from "../../src/__test-stubs__/cleanup";
import { type CostLeakHarness, exitTuiAndWaitForDump, spawnCostLeakHarness } from "./cost-leak-tui-helpers.js";
import { isMainAgentCall, loadDumpedRecordings } from "./recording.js";

const LARGE_PAYLOAD_CHARS = 30_000;

function buildToolCallRound(callId: string, filePath: string): unknown[] {
  return [
    { type: "stream-start", warnings: [] },
    {
      type: "tool-call",
      toolCallId: callId,
      toolName: "read_file",
      input: JSON.stringify({ file_path: filePath }),
    },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: undefined },
      usage: {
        inputTokens: { total: 50, noCache: 50, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 20, text: 20, reasoning: undefined },
      },
    },
  ];
}

function buildFinalTextRound(text: string): unknown[] {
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

describe("B4 TUI: top-level compaction preserves current-turn evidence", () => {
  let handle: CostLeakHarness | null = null;
  let payloadDir: string;

  beforeAll(async () => {
    // Pre-build large files the mock will reference. Use distinct files (and
    // distinct content) so the cross-turn dedup wrapper does not collapse
    // identical outputs into "[duplicate tool output detected]" — that
    // collapses content BEFORE compaction can see it, masking the invariant
    // we want to verify.
    payloadDir = mkdtempSync(join(tmpdir(), "muonroi-cl-b4-payload-"));
    for (let i = 1; i <= 4; i++) {
      const p = join(payloadDir, `big${i}.txt`);
      // Each file gets unique content so dedup hashes differ across rounds.
      const marker = `payload-${i}-${"ABCDEFGH".repeat(4)}\n`;
      writeFileSync(p, marker + "x".repeat(LARGE_PAYLOAD_CHARS - marker.length), "utf8");
    }

    // Force compactor to trigger on small fixtures by lowering the threshold
    // well below LARGE_PAYLOAD_CHARS. spawnCostLeakHarness inherits process.env
    // via helpers.ts, so this propagates to the child.
    // The settings.ts validator clamps the threshold to [50_000, 1_500_000];
    // anything outside that range silently falls back to the 200_000 default.
    // Use 50_000 (the minimum) so compaction kicks in as early as possible
    // given our ~30k per-round payload.
    process.env.MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS = "50000";
    process.env.MUONROI_TOP_LEVEL_COMPACT_KEEP_LAST = "1";

    handle = await spawnCostLeakHarness(
      {
        provider: "deepseek",
        modelId: "deepseek-v4-flash",
        stream: [
          buildToolCallRound("c1", join(payloadDir, "big1.txt")),
          buildToolCallRound("c2", join(payloadDir, "big2.txt")),
          buildToolCallRound("c3", join(payloadDir, "big3.txt")),
          buildFinalTextRound("B4_FIRST_TURN_DONE"),
          buildToolCallRound("c4", join(payloadDir, "big4.txt")),
          buildFinalTextRound("B4_SECOND_TURN_DONE"),
        ],
      },
      { permission: "auto-edit" },
    );
  }, 120_000);

  afterAll(() => {
    handle?.cleanup();
    bestEffortRemoveSync(payloadDir, "tests/harness/cost-leak-b4-tui.spec.ts");
  });

  it("elides older reads and preserves the current result on the wire", async () => {
    if (!handle) throw new Error("harness failed to spawn");

    handle.driver.type("please read the project source files and summarize the architecture for me");
    handle.driver.press("Enter");
    await handle.driver.wait_for({ selector: 'role=listitem name~="B4_FIRST_TURN_DONE"', timeoutMs: 60_000 });
    handle.driver.type("read a fourth source file and compare it to the prior three reads");
    handle.driver.press("Enter");
    await handle.driver.wait_for({ selector: 'role=listitem name~="B4_SECOND_TURN_DONE"', timeoutMs: 60_000 });

    await exitTuiAndWaitForDump(handle, 30_000);

    expect(existsSync(handle.dumpPath)).toBe(true);
    const calls = loadDumpedRecordings(handle.dumpPath).filter(isMainAgentCall);
    expect(calls.length).toBeGreaterThanOrEqual(6);
    const firstTurnFinal = JSON.stringify(calls[3]?.options.prompt ?? "");
    expect(firstTurnFinal).toContain("payload-1-");
    expect(firstTurnFinal).not.toContain("elided by top-level compactor");
    const secondTurnFinal = JSON.stringify(calls.at(-1)?.options.prompt ?? "");
    expect(secondTurnFinal).toContain("elided by top-level compactor");
    expect(secondTurnFinal).toContain("payload-4-");
  }, 150_000);
});
