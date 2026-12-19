import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bestEffortRemoveSync } from "../../src/__test-stubs__/cleanup";
import { planningArtifact } from "../../src/workflow/paths.js";
import { type HarnessContext, spawnHarness, waitUntil } from "./helpers.js";

/** Read a file the child may be writing; a transient failure (missing, EBUSY) means "not ready yet". */
function readIfPresent(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    console.debug(`[flow-native-flow.spec] read ${path} not ready: ${(err as Error).message}`);
    return "";
  }
}

function isParseableJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch (err) {
    console.debug(`[flow-native-flow.spec] config.json not complete yet: ${(err as Error).message}`);
    return false;
  }
}

async function waitForFiles(paths: string[], timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!paths.every(existsSync)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for planning artifacts: ${paths.join(", ")}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * FLOW native bootstrap E2E — verifies the turn-sync path in
 * message-processor actually creates the `.planning/` workspace in a
 * greenfield cwd when MUONROI_FLOW_NATIVE=1.
 *
 * The full plan→review→execute→verify→ship TOOL lifecycle is covered by
 * unit tests (src/workflow/__tests__/plan-council.test.ts etc.) which invoke the
 * dynamicTool execute functions directly. Driving those tool calls through
 * the agent loop here is blocked by the mock-llm layer yielding text-only
 * (no tool-call emission) — that's a mock-infra concern, not a regression.
 *
 * What this spec adds over flow-native.spec.ts (smoke): it dispatches a real
 * non-chitchat prompt and asserts the workspace artifacts land on disk.
 */
describe("flow-native greenfield bootstrap", () => {
  let ctx: HarnessContext;
  let greenfield: string;

  beforeAll(async () => {
    greenfield = mkdtempSync(join(tmpdir(), "flow-flow-"));
    ctx = await spawnHarness({
      cwd: greenfield,
      extraArgs: ["-k", "FAKE_KEY_FOR_TESTS", "-m", "deepseek-v4-flash"],
      env: {
        MUONROI_FLOW_NATIVE: "1",
        // This spec verifies the native turn-sync bootstrap. Keep PIL routing
        // local, skip interactive discovery, and bypass the optional assessor
        // so no unrelated card or model round can prevent turn sync.
        MUONROI_EE_BASE_URL: "http://127.0.0.1:1",
        MUONROI_PIL_DISCOVERY: "0",
        MUONROI_FLOW_ASSESSOR: "0",
        MUONROI_TEST_NO_KEYCHAIN: "1",
      },
      idleTimeoutMs: 30_000,
    });
    await ctx.driver.wait_for({ idle: true, timeoutMs: 30_000 });
    await ctx.driver.wait_for({ selector: "role=textbox", timeoutMs: 10_000 });
  }, 60_000);

  afterAll(() => {
    ctx?.cleanup();
    // Best-effort: on Windows the spawned child + flow-tools subprocesses can
    // briefly hold the temp cwd (EBUSY) — same guard helpers.ts uses for
    // tempHome. The OS reclaims the temp dir later; failure here is not a
    // regression of the behavior under test.
    if (greenfield) {
      bestEffortRemoveSync(greenfield, "tests/harness/flow-native-flow.spec.ts");
    }
  });

  it("bootstraps .planning/STATE.md + config.json on first non-chitchat turn", async () => {
    // A non-chitchat prompt that won't be gated out by PIL — the turn-sync
    // hook (message-processor.ts) calls ensureHost + syncWorkflowContext,
    // which must create the workspace even before any flow_* tool is called.
    ctx.driver.type("build a small counter app in src/");
    ctx.driver.press("Enter");

    // Wait for the turn to settle (mock-llm returns fast).
    await ctx.driver.wait_for({ idle: true, timeoutMs: 30_000 });

    // Path is resolved via planningArtifact, not hardcoded ".planning/": the
    // FLOW state tree cut over to the folded `.muonroi-flow/planning/` location
    // for fresh projects (src/workflow/paths.ts planningRoot). Using the helper keeps
    // this spec tracking the canonical location instead of the legacy split dir.
    const statePath = planningArtifact(greenfield, "STATE.md");
    const configPath = planningArtifact(greenfield, "config.json");
    // An idle event only says the TUI has been quiet. It can arrive between
    // submitting input and the turn-start FLOW bootstrap, so wait for the
    // artifacts that this test is actually responsible for proving.
    await waitForFiles([statePath, configPath]);
    expect(existsSync(statePath)).toBe(true);
    expect(existsSync(configPath)).toBe(true);

    // Existence is not content: the writers create the file in place
    // (writeFileSync), so under CPU load the file is observable empty for a
    // moment. Wait for the exact content asserted below, and assert on the text
    // that wait read: a second readFileSync here raced the child's turn-sync
    // rewrite and failed with EBUSY on Windows (harness run 2026-12-19, :126).
    let state = "";
    await waitUntil(
      () => {
        state = readIfPresent(statePath);
        return state.includes("Phase") && state.includes("Depth") && state.includes("Workflow Kind");
      },
      { timeoutMs: 30_000, label: "STATE.md to contain Phase, Depth and Workflow Kind" },
    );
    let configText = "";
    await waitUntil(
      () => {
        configText = readIfPresent(configPath);
        return isParseableJson(configText);
      },
      { timeoutMs: 30_000, label: "config.json to be parseable JSON" },
    );

    // STATE.md must carry the muonroi task-level extension fields.
    expect(state).toContain("Phase");
    expect(state).toContain("Depth");
    expect(state).toContain("Workflow Kind");

    // config.json must be valid JSON (created by flow-tools config-ensure-section
    // and/or config-bridge — both are acceptable bootstrap sources). The
    // flow-tools path owns the schema when it runs first; config-bridge only
    // writes when the file is absent.
    const config = JSON.parse(configText) as Record<string, unknown>;
    expect(config).toBeTypeOf("object");
    expect(Object.keys(config).length).toBeGreaterThan(0);
  }, 60_000);

  it("second turn does not corrupt STATE.md (read path is stable)", async () => {
    const statePath = planningArtifact(greenfield, "STATE.md");

    ctx.driver.type("what does the counter do?");
    ctx.driver.press("Enter");
    await ctx.driver.wait_for({ idle: true, timeoutMs: 30_000 });

    // STATE.md may be re-written by turn-sync (depth refresh) but must remain
    // valid markdown with the extension table intact — no truncation/corruption.
    // Read through the same tolerant reader: a rewrite in flight holds the file
    // (EBUSY on Windows) or leaves it momentarily empty; require two equal reads.
    let after = "";
    let previous: string | null = null;
    await waitUntil(
      () => {
        after = readIfPresent(statePath);
        const settled = after.length > 0 && after === previous;
        previous = after;
        return settled;
      },
      { timeoutMs: 30_000, label: "STATE.md to read back the same non-empty text twice" },
    );
    expect(after).toContain("Phase");
    expect(after).toContain("Depth");
    expect(after.length).toBeGreaterThan(50);
    // Phase field should still be a known value (turn-sync must not blank it).
    expect(/\|\s*Phase\s*\|\s*\S+/.test(after)).toBe(true);
    // Smoke: the prompt itself didn't leak into STATE.
    expect(after).not.toContain("what does the counter do");
  }, 60_000);
});
