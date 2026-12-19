// Task 4b — per-step annotations must be append-only on the main tool loop.
//
// tool-engine's prepareStep appends notes (convergence mirror, completion
// scope guidance, compaction consult / pre-warning / compaction notice,
// [Tool batching], scope reminder) INTO the last tool result for one request
// only. The next step's SDK history carries the tool result bare, so the
// request diverged from the previous one at that message and the provider's
// prompt-cache boundary never matched again. Also pins that the cross-turn
// request-history replay never stores an annotated message (a replayed
// annotation would be duplicated by the next turn's re-application).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMessage } from "ai";
import { expect, it, vi } from "vitest";
import { installMockModel, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import { flushArtifactDiskWrites } from "../../ee/artifact-cache.js";
import { loadCatalog, MODELS } from "../../models/registry.js";
import { closeDatabase } from "../../storage/db.js";
import { appendMessages } from "../../storage/transcript.js";
import * as settings from "../../utils/settings.js";
import { DelegationManager } from "../delegations.js";
import { Agent } from "../orchestrator.js";
import { RequestHistory } from "../request-history.js";
import { StickyAnnotations } from "../scope-reminder.js";

// Capture the size inputs the main loop hands the compactor.
const compactorEnvelopes: number[] = [];
vi.mock("../subagent-compactor.js", async (original) => {
  const actual = await original<typeof import("../subagent-compactor.js")>();
  return {
    ...actual,
    compactSubAgentMessages: (...args: Parameters<typeof actual.compactSubAgentMessages>) => {
      compactorEnvelopes.push(args[1]?.envelopeChars ?? 0);
      return actual.compactSubAgentMessages(...args);
    },
    estimateCompactionPressure: (...args: Parameters<typeof actual.estimateCompactionPressure>) => {
      compactorEnvelopes.push(args[1]?.envelopeChars ?? 0);
      return actual.estimateCompactionPressure(...args);
    },
  };
});
vi.mock("../../pil/pipeline.js", () => ({ runPipeline: () => new Promise(() => {}) }));
vi.mock("../../ee/intercept.js", async (original) => ({
  ...(await original<typeof import("../../ee/intercept.js")>()),
  getDefaultEEClient: () => ({
    promptStale: async () => null,
    extract: async () => null,
    routeFeedback: async () => null,
  }),
}));

type PromptMsg = { role: string; content: unknown };

function toolResultOf(prompt: ReadonlyArray<PromptMsg>, toolCallId: string): number {
  return prompt.findIndex(
    (m) =>
      m.role === "tool" &&
      Array.isArray(m.content) &&
      (m.content as Array<{ type?: string; toolCallId?: string }>).some(
        (p) => p.type === "tool-result" && p.toolCallId === toolCallId,
      ),
  );
}

/** Text of every tool-result output in a prompt message (annotations land there). */
function toolOutputText(m: PromptMsg): string {
  return JSON.stringify(
    (m.content as Array<{ type?: string; output?: unknown }>).filter((p) => p.type === "tool-result"),
  );
}

async function runTurn(sticky: "default" | "off", opts: { recompactEveryStep?: boolean } = {}) {
  await loadCatalog();
  const chosen = MODELS.find(
    (row) =>
      row.tier === "premium" &&
      row.provider &&
      row.contextWindow >= 128000 &&
      row.supportsClientTools !== false &&
      !row.id.startsWith("claude"),
  );
  if (!chosen) throw new Error("No eligible non-Claude catalog fixture");
  const cwd = process.cwd(),
    home = mkdtempSync(join(tmpdir(), "sticky-annotations-"));
  const env: Record<string, string | undefined> = {
    HOME: home,
    USERPROFILE: home,
    MUONROI_CLI_HOME: home,
    MUONROI_AUTH_DIR: join(home, "auth"),
    MUONROI_ENV_FILE: join(home, ".env"),
    MUONROI_FLOW_NATIVE: "0",
    MUONROI_PROGRESSIVE_CONTEXT: "1",
    MUONROI_SILENT_ROTATION_THRESHOLD: "10000000",
    MUONROI_TOP_LEVEL_COMPACT_THRESHOLD_CHARS: "10000",
    MUONROI_TOP_LEVEL_COMPACT_KEEP_LAST: "1",
    MUONROI_EE_BASE_URL: "http://127.0.0.1:1",
    MUONROI_STICKY_ANNOTATIONS: sticky === "off" ? "0" : undefined,
    // 0 = hysteresis off, so the compactor runs (and reports its size inputs) every step.
    MUONROI_COMPACT_HYSTERESIS: opts.recompactEveryStep ? "0" : undefined,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.chdir(home);
  closeDatabase();
  mkdirSync(join(home, ".muonroi-cli"), { recursive: true });
  writeFileSync(
    join(home, ".muonroi-cli/settings.json"),
    JSON.stringify({ routerSubSessions: false, peakHourPolicy: { enabled: false } }),
  );
  vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id !== chosen.id);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  const remember = vi.spyOn(RequestHistory.prototype, "remember");
  const retained = vi.spyOn(StickyAnnotations.prototype, "retainedChars");
  // Calls through; its results are the host ACK sweeps the turn fires without awaiting.
  const ackSweeps = vi.spyOn(DelegationManager.prototype, "acknowledgeProcessed");
  compactorEnvelopes.length = 0;
  const handle = installMockModel({
    fixture: {
      autoClassify: true,
      stream: [
        toolCallStream({ toolCallId: "sticky-a", toolName: "worker_models", input: {} }),
        toolCallStream({ toolCallId: "sticky-b", toolName: "worker_models", input: {} }),
        textOnlyStream("STICKY_DONE"),
      ],
    },
  });
  const agent = new Agent("fixture-key", undefined, chosen.id, 8, {
    executionRole: "orchestrator",
    persistSession: true,
    permissionMode: "yolo",
  });
  const source: ModelMessage[] = [];
  for (let n = 0; n < 12; n++)
    source.push(
      { role: "user", content: `Completed historical task ${n}` },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: `old-${n}`, toolName: "fixture_read", input: { file: `file-${n}` } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `old-${n}`,
            toolName: "fixture_read",
            output: { type: "text", value: `HISTORICAL_PAYLOAD_${n} ` + "old evidence ".repeat(1500) },
          },
        ],
      },
      { role: "assistant", content: `Closed historical task ${n}` },
    );
  agent.getConversationForTest().restore(source, appendMessages(agent.getSessionId()!, source));
  try {
    for await (const chunk of agent.processMessage("Inspect eligible models twice and summarize"))
      expect(chunk.type).not.toBe("error");
    const calls = handle.model.doStreamCalls
      .filter((call) => call.tools?.some((t) => t.name === "worker_models"))
      .map((call) => call.prompt as unknown as PromptMsg[]);
    const remembered = remember.mock.calls.map((args) => JSON.stringify(args[1]));
    const retainedByStep = retained.mock.results.map((r) => r.value as number);
    return { calls, remembered, retainedByStep, envelopes: [...compactorEnvelopes] };
  } finally {
    await agent.cleanup();
    // The turn leaves fire-and-forget disk work behind: host ACK sweeps
    // (Agent.acknowledgeProcessedResults) and artifact-cache appends
    // (recordArtifact). Drain both while the temp home still exists, so none
    // of them writes into a removed directory and logs after the file ends
    // ("Closing rpc while onUserConsoleLog was pending").
    await Promise.allSettled(ackSweeps.mock.results.map((r) => r.value));
    await flushArtifactDiskWrites();
    handle.uninstall();
    closeDatabase();
    vi.restoreAllMocks();
    process.chdir(cwd);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

it("keeps every annotated tool result byte-identical on later steps and out of request history", async () => {
  const { calls, remembered } = await runTurn("default");
  // Two tool steps + the final answer, all inside ONE streamText loop.
  expect(calls.length).toBe(3);
  const sent = calls[1]!;
  const cut = toolResultOf(sent, "sticky-a");
  expect(cut).toBeGreaterThan(0);
  // Step 1's tail tool result was annotated (otherwise this test is vacuous)…
  expect(toolOutputText(sent[cut]!)).toMatch(/\[(step \d+ mirror|Tool batching|context compacted|scope)/);
  // …and step 2 repeats the same bytes through that message.
  expect(JSON.stringify(calls[2]!.slice(0, cut + 1))).toBe(JSON.stringify(sent.slice(0, cut + 1)));
  // Step 2's own annotation landed on its new tail only.
  const tail = toolResultOf(calls[2]!, "sticky-b");
  expect(toolOutputText(calls[2]![tail]!)).toContain("[step 2 mirror]");
  // Request-history replay stores the compacted, annotation-free history only.
  expect(remembered.length).toBeGreaterThan(0);
  for (const r of remembered) {
    expect(r).not.toMatch(/\[step \d+ mirror\]|\[Tool batching|\[context compacted at step/);
  }
}, 60000);

it("kill switch MUONROI_STICKY_ANNOTATIONS=0 restores the transient annotations", async () => {
  const { calls } = await runTurn("off");
  expect(calls.length).toBe(3);
  const cut = toolResultOf(calls[1]!, "sticky-a");
  expect(toolOutputText(calls[1]![cut]!)).toMatch(/\[(step \d+ mirror|Tool batching|context compacted|scope)/);
  const laterCut = toolResultOf(calls[2]!, "sticky-a");
  expect(JSON.stringify(calls[2]!.slice(0, laterCut + 1))).not.toBe(JSON.stringify(calls[1]!.slice(0, cut + 1)));
}, 60000);

it("counts retained annotation chars in the size the main loop hands the compactor", async () => {
  const on = await runTurn("default", { recompactEveryStep: true });
  // One retainedChars per tool step: step 0 and 1 retain nothing yet (step 0's
  // note took the system-message fallback), step 2 retains step 1's notes.
  expect(on.retainedByStep.length).toBe(3);
  expect(on.retainedByStep[2]).toBeGreaterThan(0);
  // Exactly the note text step 2 re-sends on step 1's tool result.
  const step2 = on.calls[2]!;
  const value = JSON.parse(toolOutputText(step2[toolResultOf(step2, "sticky-a")]!))[0].output.value as string;
  expect(on.retainedByStep[2]).toBe(value.length - value.indexOf("\n\n["));
  // System prompt and tools are fixed within the loop, so the compactor's
  // envelope grows by exactly the retained chars between step 0 and step 2.
  expect(on.envelopes.at(-1)! - on.envelopes[0]!).toBe(on.retainedByStep[2]);

  const off = await runTurn("off", { recompactEveryStep: true });
  expect(off.envelopes.at(-1)! - off.envelopes[0]!).toBe(0);
}, 90000);
