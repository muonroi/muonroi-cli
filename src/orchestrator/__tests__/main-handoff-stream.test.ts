import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { installMockModel, textOnlyStream, toolCallStream } from "../../agent-harness/mock-model.js";
import { createHeadlessJsonlEmitter } from "../../headless/output.js";
import { loadCatalog } from "../../models/registry.js";
import { closeDatabase, getDatabase } from "../../storage/db.js";
import * as settings from "../../utils/settings.js";
import { Agent } from "../orchestrator.js";
import * as stallWatchdog from "../stall-watchdog.js";

vi.mock("../../pil/llm-classify.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../pil/llm-classify.js")>()),
  classifySubSessionAction: async () => ({
    action: "SPAWN_SUB_SESSION",
    confidence: 0.98,
    reason: "controlled handoff",
  }),
}));

/**
 * Drive ONE complete helper → main handoff turn at the production idle budget
 * (MUONROI_TURN_IDLE_MS unset → 120s) so the turn path's one-time
 * first-execution cost (lazy `await import(...)`s, cold module caches) is paid
 * before any scenario arms its short TURN_IDLE_MS watchdog.
 *
 * Why: the scenarios below measure whether main's ACCEPTANCE step survives the
 * generic turn watchdog. But the helper turn runs first under the same short
 * idle budget, and part of its pre-stream setup is deliberately unpinged: from
 * `pre-stream.providerRedetect.end` to `pre-stream.toolEngine.end`, after which
 * tool-engine pings right before streamText ("a setup phase that issues no
 * request at all still fires"). Breadcrumbs on the dev box, cold helper turn:
 * that stretch took 127 ms / 106 ms (two runs) vs 15 ms / 12 ms for the same
 * code in the warm acceptance turn of the SAME run. A windows-latest runner
 * pushed it past 150 ms and the helper was killed — "assistant turn produced no
 * output for 0s", CI run 42164466582 — and only in `slow`, the file's first
 * scenario. With this warm-up the measured helper's stretch is 66 ms, and at a
 * 100 ms (70 ms) idle budget the helper is killed 0/6 (0/6) times instead of
 * 3/6 (4/6) without it. A genuinely hung await still never resolves, so the
 * warm-up hides nothing the watchdog exists to catch.
 */
async function warmHandoffTurnPath(): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-handoff-warm-"));
  const previousCwd = process.cwd();
  const envKeys = ["HOME", "USERPROFILE", "MUONROI_FORCE_ROUTING_CLASSIFY", "MUONROI_EE_BASE_URL"];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  fs.mkdirSync(path.join(home, ".muonroi-cli"));
  fs.writeFileSync(path.join(home, ".muonroi-cli", "settings.json"), JSON.stringify({ routerSubSessions: true }));
  process.chdir(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.MUONROI_FORCE_ROUTING_CLASSIFY = "1";
  process.env.MUONROI_EE_BASE_URL = "http://127.0.0.1:1";
  closeDatabase();
  await loadCatalog();
  const handle = installMockModel({
    fixture: { autoClassify: true, stream: [textOnlyStream("WARM_HELPER"), textOnlyStream("WARM_MAIN")] },
  });
  try {
    const agent = new Agent("test-key", undefined, "deepseek-v4-flash", 2, {
      persistSession: true,
      executionRole: "infrastructure",
    });
    const emitter = createHeadlessJsonlEmitter(agent.getSessionId()!);
    let output = "";
    for await (const chunk of agent.processMessage("What is the sum of two and two?", emitter.observer)) {
      emitter.consumeChunk(chunk);
      if (chunk.type === "content") output += chunk.content ?? "";
    }
    emitter.flush();
    // A warm-up that silently did nothing would leave the cold path in place.
    if (!output.includes("WARM_MAIN")) throw new Error(`handoff warm-up did not complete: ${output.slice(0, 200)}`);
  } finally {
    handle.uninstall();
    closeDatabase();
    process.chdir(previousCwd);
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

/**
 * Timing for the acceptance scenarios. What they prove: main's acceptance step is
 * judged by the provider stall watchdog (re-promptable), never by the generic turn
 * idle watchdog — which stays alive only through the first-token progress pings.
 *
 * TURN_IDLE_MS must exceed the turn's longest UNPINGED stretch, the one described
 * above: the last `preStreamPhase` ping → tool-engine setup → compaction's ping
 * (compaction.ts:112). Measured per turn (instrumented, 20 ms ping interval): idle box
 * p50 64 / max 84 ms (40 turns); beside the orchestrator suite at 4 workers p50 95 /
 * p99 218 / max 218 ms (80 turns). At the old 150 ms a full idle window fit inside
 * that stretch — windows-latest CI run 50473731804 killed "wedged". 750 ms is 3.4×
 * the loaded max.
 *
 * Every hang below must still outlast TWO idle windows (the pre-request ping buys
 * one re-arm), so the test FAILS if the first-token pings stop: with tool-engine's
 * first-token pinger disabled, "slow", "wedged" and "abort-ignored" end in "Turn ended
 * by watchdog" (3/3 runs).
 */
const TURN_IDLE_MS = 750;
const PROVIDER_STALL_MS = 2500; // > 2 × TURN_IDLE_MS
const SLOW_FIRST_BYTE_MS = 2000; // > 2 × TURN_IDLE_MS, < PROVIDER_STALL_MS
const PROVIDER_PROGRESS_MS = 2 * PROVIDER_STALL_MS; // the stall guard, not the progress guard, fires
// mid-loop's second step hangs unpinged until the stall fires, so its idle budget
// sits above the stall (same 3.3 s margin as before).
const MID_LOOP_IDLE_MS = PROVIDER_STALL_MS + 3_300;

describe("main handoff with real MessageProcessor and mock SDK stream", () => {
  beforeAll(warmHandoffTurnPath, 30_000);

  it.each([
    "slow",
    "wedged",
    "abort-ignored",
    "cancel",
    "mid-loop",
  ] as const)("handles %s acceptance without the generic turn watchdog", async (scenario) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-handoff-stall-"));
    const previousCwd = process.cwd();
    const envKeys = [
      "HOME",
      "USERPROFILE",
      "MUONROI_FORCE_ROUTING_CLASSIFY",
      "MUONROI_EE_BASE_URL",
      "MUONROI_TURN_IDLE_MS",
      "MUONROI_TURN_PROGRESS_PING_INTERVAL_MS",
    ];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    fs.mkdirSync(path.join(home, ".muonroi-cli"));
    fs.writeFileSync(path.join(home, ".muonroi-cli", "settings.json"), JSON.stringify({ routerSubSessions: true }));
    fs.writeFileSync(path.join(home, "evidence.txt"), "verified tool evidence");
    process.chdir(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.MUONROI_FORCE_ROUTING_CLASSIFY = "1";
    process.env.MUONROI_EE_BASE_URL = "http://127.0.0.1:1";
    process.env.MUONROI_TURN_IDLE_MS = String(scenario === "mid-loop" ? MID_LOOP_IDLE_MS : TURN_IDLE_MS);
    process.env.MUONROI_TURN_PROGRESS_PING_INTERVAL_MS = "20";
    closeDatabase();
    await loadCatalog();
    const stallSpy = vi.spyOn(settings, "getProviderStallTimeoutMs").mockReturnValue(PROVIDER_STALL_MS);
    const progressSpy = vi.spyOn(settings, "getProviderProgressTimeoutMs").mockReturnValue(PROVIDER_PROGRESS_MS);
    const backoffSpy = vi.spyOn(stallWatchdog, "stallRepromptBackoffMs").mockReturnValue(20);
    const handle = installMockModel({
      fixture: {
        autoClassify: true,
        stream: [
          textOnlyStream("HELPER_EVIDENCE"),
          ...(scenario === "mid-loop"
            ? [
                toolCallStream({
                  toolCallId: "evidence-read",
                  toolName: "read_file",
                  input: { file_path: path.join(home, "evidence.txt") },
                }),
              ]
            : []),
          textOnlyStream("MAIN_FINAL"),
        ],
      },
    });
    const original = handle.model.doStream.bind(handle.model);
    let mainCalls = 0;
    let agent: Agent;
    let resumedWithToolResult = false;
    const doStreamSpy = vi.spyOn(handle.model, "doStream").mockImplementation(async (options) => {
      const main = JSON.stringify(options.prompt).includes("[Helper receipt:") && !!options.tools?.length;
      if (main) {
        mainCalls++;
        if (scenario === "mid-loop" && mainCalls === 2) return await new Promise<never>(() => {});
        if (scenario === "mid-loop" && mainCalls === 3)
          resumedWithToolResult = JSON.stringify(options.prompt).includes("verified tool evidence");
        if (scenario === "cancel") {
          setTimeout(() => agent.abort(), 50);
          return await new Promise<never>(() => {});
        }
        if (scenario === "abort-ignored") return await new Promise<never>(() => {});
        if (scenario === "wedged" && mainCalls === 1) {
          return await new Promise<never>((_, reject) => {
            const abort = () => reject(options.abortSignal!.reason);
            if (options.abortSignal!.aborted) abort();
            else options.abortSignal!.addEventListener("abort", abort, { once: true });
          });
        }
        if (scenario === "slow") await new Promise((resolve) => setTimeout(resolve, SLOW_FIRST_BYTE_MS));
        const parts =
          scenario === "mid-loop" && mainCalls === 1
            ? toolCallStream({
                toolCallId: "evidence-read",
                toolName: "read_file",
                input: { file_path: path.join(home, "evidence.txt") },
              })
            : textOnlyStream("MAIN_FINAL");
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              controller.close();
            },
          }),
        };
      }
      return original(options);
    });
    try {
      agent = new Agent("test-key", undefined, "deepseek-v4-flash", 2, {
        persistSession: true,
        executionRole: "infrastructure",
      });
      const parentId = agent.getSessionId()!;
      const chunks = [];
      const emitter = createHeadlessJsonlEmitter(parentId);
      let jsonOutput = "";
      for await (const c of agent.processMessage("What is the sum of two and two?", emitter.observer)) {
        chunks.push(c);
        jsonOutput += emitter.consumeChunk(c).stdout ?? "";
      }
      jsonOutput += emitter.flush().stdout ?? "";
      const errors = chunks
        .filter((c) => c.type === "error")
        .map((c) => c.content)
        .join("\n");
      expect(errors).not.toContain("Turn ended by watchdog");
      expect(agent.getSessionId()).toBe(parentId);
      expect((agent as unknown as { abortController: AbortController | null }).abortController).toBeNull();
      if (scenario === "cancel") {
        expect(mainCalls).toBe(1);
        expect(
          chunks
            .filter((c) => c.type === "content")
            .map((c) => c.content)
            .join(""),
        ).toContain("Cancelled");
      } else if (scenario === "abort-ignored") {
        expect(errors).toContain("Model not responding");
        expect(mainCalls).toBe(2);
      } else {
        expect(
          chunks
            .filter((c) => c.type === "content")
            .map((c) => c.content)
            .join(""),
        ).toContain("MAIN_FINAL");
        expect(jsonOutput).toContain("MAIN_FINAL");
        expect(mainCalls).toBe(scenario === "mid-loop" ? 3 : scenario === "wedged" ? 2 : 1);
        if (scenario === "mid-loop") {
          expect(resumedWithToolResult).toBe(true);
          expect(
            chunks.filter((c) => c.type === "tool_result" && c.toolCall?.function.name === "read_file"),
          ).toHaveLength(1);
        }
      }
      expect(
        JSON.stringify(getDatabase().prepare("SELECT message_json FROM messages WHERE session_id=?").all(parentId)),
      ).toContain("Helper receipt");
    } finally {
      doStreamSpy.mockRestore();
      stallSpy.mockRestore();
      progressSpy.mockRestore();
      backoffSpy.mockRestore();
      handle.uninstall();
      closeDatabase();
      process.chdir(previousCwd);
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 15_000);

  it("streams main's own answer after isolated helper evidence", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "muonroi-handoff-stream-"));
    const previousCwd = process.cwd();
    const previousEnv = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      MUONROI_FORCE_ROUTING_CLASSIFY: process.env.MUONROI_FORCE_ROUTING_CLASSIFY,
      MUONROI_EE_BASE_URL: process.env.MUONROI_EE_BASE_URL,
    };
    fs.mkdirSync(path.join(home, ".muonroi-cli"));
    fs.writeFileSync(path.join(home, ".muonroi-cli", "settings.json"), JSON.stringify({ routerSubSessions: true }));
    process.chdir(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.MUONROI_FORCE_ROUTING_CLASSIFY = "1";
    process.env.MUONROI_EE_BASE_URL = "http://127.0.0.1:1";
    closeDatabase();
    await loadCatalog();
    const handle = installMockModel({
      fixture: {
        autoClassify: true,
        stream: [
          textOnlyStream("HELPER_EVIDENCE: the value is four."),
          textOnlyStream("MAIN_FINAL: verified answer is four."),
        ],
      },
    });
    const originalStream = handle.model.doStream.bind(handle.model);
    const helperRequests: Array<{ prompt: string; tools: string[] }> = [];
    const streamSpy = vi.spyOn(handle.model, "doStream").mockImplementation(async (options) => {
      const prompt = JSON.stringify(options.prompt);
      if (options.tools?.length && prompt.includes("You are executing a sub-task delegated by the Main Session")) {
        helperRequests.push({ prompt, tools: options.tools.map((tool) => tool.name) });
      }
      return originalStream(options);
    });
    try {
      const agent = new Agent("test-key", undefined, "deepseek-v4-flash", 2, {
        persistSession: true,
        executionRole: "infrastructure",
      });
      const parentId = agent.getSessionId()!;
      const chunks = [];
      for await (const chunk of agent.processMessage("What is the sum of two and two?")) chunks.push(chunk);
      const output = chunks
        .filter((c) => c.type === "content")
        .map((c) => c.content ?? "")
        .join("");
      expect(output).toContain("MAIN_FINAL");
      expect(output).not.toContain("HELPER_EVIDENCE");
      expect(agent.getSessionId()).toBe(parentId);
      const rows = getDatabase().prepare("SELECT message_json FROM messages WHERE session_id = ?").all(parentId);
      expect(JSON.stringify(rows)).toContain("Helper receipt");
      expect(JSON.stringify(rows)).toContain("MAIN_FINAL");
      expect(helperRequests.length).toBeGreaterThan(0);
      for (const request of helperRequests) {
        expect(request.tools).toContain("read_file");
        expect(request.tools).not.toContain("respond_general");
        expect(request.prompt).toContain("plain assistant text");
        expect(request.prompt).not.toContain("MUST return your final response using");
      }
    } finally {
      streamSpy.mockRestore();
      handle.uninstall();
      closeDatabase();
      process.chdir(previousCwd);
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30_000);
});
