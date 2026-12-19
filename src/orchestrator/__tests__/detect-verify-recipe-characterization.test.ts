/**
 * detect-verify-recipe-characterization.test.ts — pins the CURRENT behaviour of
 * `Agent.detectVerifyRecipe` before it moves out of orchestrator.ts (Agent split
 * phase 2, cluster A). No test exercised it at b0d48e76.
 *
 * Three outcomes, in priority order:
 * 1. the LLM verify-detect turn (through `runTaskRequest`, which callers spy)
 *    returns parseable recipe JSON -> the normalized LLM recipe;
 * 2. otherwise a recognizable manifest on disk -> the deterministic recipe;
 * 3. otherwise null.
 * A throwing turn is logged and falls through to the deterministic path.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCatalog, MODELS } from "../../models/registry.js";
import type { SandboxSettings } from "../../utils/settings.js";
import * as settings from "../../utils/settings.js";
import {
  buildVerifyDetectPrompt,
  inferVerifyProjectProfile,
  normalizeVerifyRecipe,
  shouldTrustDeterministicRecipe,
} from "../../verify/entrypoint.js";
import { Agent } from "../orchestrator.js";

// biome-ignore lint/suspicious/noExplicitAny: private Agent members are reached the same way other orchestrator tests do
type AnyAgent = any;

const LLM_RECIPE = {
  ecosystem: "node",
  appKind: "cli",
  appLabel: "fixture cli",
  testCommands: ["bun run test"],
  smokeKind: "none",
};

let modelId: string;
let home: string;
let cwd: string;
let agent: AnyAgent;

beforeAll(async () => {
  await loadCatalog();
  const found = MODELS.find((row) => row.provider);
  if (!found) throw new Error("No catalog fixture with a provider");
  modelId = found.id;
});

beforeEach(() => {
  vi.spyOn(settings, "isModelDisabled").mockImplementation((id) => id !== modelId);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  cwd = process.cwd();
  home = mkdtempSync(join(tmpdir(), "detect-verify-"));
  process.chdir(home);
  agent = new Agent("fixture-key", undefined, modelId, 5, {
    persistSession: false,
    executionRole: "infrastructure",
  });
});

afterEach(async () => {
  await agent.cleanup();
  process.chdir(cwd);
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function writeNodeManifest(): void {
  writeFileSync(join(home, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "vitest run" } }));
}

describe("Agent.detectVerifyRecipe", () => {
  it("returns the normalized LLM recipe and forwards cwd, settings and the abort signal to runTaskRequest", async () => {
    writeNodeManifest();
    const runTask = vi
      .spyOn(agent, "runTaskRequest")
      .mockResolvedValue({ success: true, output: `Recipe follows:\n${JSON.stringify(LLM_RECIPE)}\nDone.` });
    const sandbox: SandboxSettings = { ports: ["3000:3000"] };
    const signal = new AbortController().signal;

    const recipe = await agent.detectVerifyRecipe(sandbox, signal);

    expect(recipe).toStrictEqual(normalizeVerifyRecipe(LLM_RECIPE));
    expect(runTask).toHaveBeenCalledTimes(1);
    const bashCwd = agent.bash.getCwd();
    expect(runTask).toHaveBeenCalledWith(
      {
        agent: "verify-detect",
        description: "Detect verification recipe",
        prompt: buildVerifyDetectPrompt(bashCwd, sandbox),
      },
      undefined,
      signal,
    );
  });

  it("without explicit settings builds the prompt from the bash tool's sandbox settings", async () => {
    const sandbox: SandboxSettings = { ports: ["4100:4100"] };
    agent.setSandboxSettings(sandbox);
    const runTask = vi.spyOn(agent, "runTaskRequest").mockResolvedValue({ success: false, output: "" });

    await agent.detectVerifyRecipe();

    expect((runTask.mock.calls[0]![0] as { prompt: string }).prompt).toBe(
      buildVerifyDetectPrompt(agent.bash.getCwd(), agent.getSandboxSettings()),
    );
    expect(runTask.mock.calls[0]![2]).toBeUndefined();
  });

  it("falls back to the deterministic recipe when the LLM output has no recipe JSON", async () => {
    writeNodeManifest();
    vi.spyOn(agent, "runTaskRequest").mockResolvedValue({ success: true, output: "no json here" });

    const recipe = await agent.detectVerifyRecipe();

    const expected = inferVerifyProjectProfile(agent.bash.getCwd(), agent.getSandboxSettings()).recipe;
    expect(shouldTrustDeterministicRecipe(expected)).toBe(true);
    expect(recipe).toStrictEqual(expected);
  });

  it("falls back when the LLM JSON does not normalize, and when the turn reports failure", async () => {
    writeNodeManifest();
    const expected = inferVerifyProjectProfile(agent.bash.getCwd(), agent.getSandboxSettings()).recipe;
    vi.spyOn(agent, "runTaskRequest")
      .mockResolvedValueOnce({ success: true, output: JSON.stringify({ ecosystem: "node" }) })
      .mockResolvedValueOnce({ success: false, output: JSON.stringify(LLM_RECIPE) });

    expect(await agent.detectVerifyRecipe()).toStrictEqual(expected);
    expect(await agent.detectVerifyRecipe()).toStrictEqual(expected);
  });

  it("logs a throwing turn and still uses the deterministic fallback", async () => {
    writeNodeManifest();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(agent, "runTaskRequest").mockRejectedValue(new Error("detect boom"));

    const recipe = await agent.detectVerifyRecipe();

    expect(errors).toHaveBeenCalledWith("[orchestrator] verify-detect turn failed: detect boom");
    expect(recipe).toStrictEqual(inferVerifyProjectProfile(agent.bash.getCwd(), agent.getSandboxSettings()).recipe);
  });

  it("returns null in an unrecognized directory when the LLM gives nothing", async () => {
    vi.spyOn(agent, "runTaskRequest").mockResolvedValue({ success: true, output: "" });

    expect(await agent.detectVerifyRecipe()).toBeNull();
  });
});
