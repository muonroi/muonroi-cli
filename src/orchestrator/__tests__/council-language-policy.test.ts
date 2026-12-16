/**
 * R1 fix round 2 (N1) — R35's fixed output language must apply ONLY to
 * workflow / machine-built contract councils (plan review, verify council, or a
 * caller that passes outputLanguage). A TUI Agent defaults to the orchestrator
 * role, so `/council <topic>` and convene_council go through startCouncil,
 * which always sets a default outputContract; the detached runner passes that
 * as synthesisOutputContract. Round 1 therefore flipped every interactive
 * council to English when councilLanguage was unset.
 *
 * This pins the real path: root runCouncilV2 → startCouncil → the stored brief
 * → the detached runner's options (councilBriefRunOptions, used by
 * src/index.ts) → infrastructure runCouncilV2 → runCouncil options.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getTestModels, registerTestProviderFactories } from "../../__test-helpers__/catalog-fixtures.js";
import { loadCatalog, MODELS } from "../../models/registry.js";
import * as settings from "../../utils/settings.js";

const runCouncilOptions = vi.hoisted(() => [] as unknown[]);
vi.mock("../../council/index.js", () => ({
  runCouncil: async function* (...args: unknown[]) {
    runCouncilOptions.push(args[8]);
    yield { type: "content", content: "ADVICE" };
    yield { type: "done" };
    return "ADVICE";
  },
  extractReadableSynthesis: (value: string) => value,
  buildNeutralPostCouncilContinuation: (value: string) => `Continue from ${value}`,
}));

const { Agent } = await import("../orchestrator.js");
const { councilBriefRunOptions } = await import("../delegations.js");

beforeAll(async () => {
  await loadCatalog();
  registerTestProviderFactories();
});
afterEach(() => {
  vi.restoreAllMocks();
  runCouncilOptions.length = 0;
});

type Brief = Parameters<typeof councilBriefRunOptions>[0];

async function briefFromSlashCouncil(): Promise<Brief> {
  vi.spyOn(settings, "isModelDisabled").mockReturnValue(false);
  vi.spyOn(settings, "isProviderDisabled").mockReturnValue(false);
  const low = MODELS.find((row) => row.provider && row.supportsClientTools !== false)!;
  const root = new Agent("fixture-key", undefined, low.id, 1, { persistSession: false });
  const internal = root as unknown as { delegations: { startCouncil: (b: Brief) => Promise<unknown> } };
  const start = vi
    .spyOn(internal.delegations, "startCouncil")
    .mockResolvedValue({ success: true, output: "jobId=durable-council" });
  try {
    for await (const _chunk of root.runCouncilV2("Explicit topic")) {
      /* drain */
    }
    expect(start).toHaveBeenCalledTimes(1);
    return start.mock.calls[0]![0] as Brief;
  } finally {
    await root.cleanup();
  }
}

describe("N1 — user-requested councils keep the auto language", () => {
  it("/council via startCouncil stores a contract brief with no language policy", async () => {
    const brief = await briefFromSlashCouncil();
    expect(brief.outputContract.trim().length).toBeGreaterThan(0);
    expect(brief.languagePolicy).toBeUndefined();
    expect(brief.outputLanguage).toBeUndefined();
  });

  it("the detached runner hands runCouncil the contract but no language policy", async () => {
    const brief = await briefFromSlashCouncil();
    const options = councilBriefRunOptions(brief);
    expect(options.synthesisOutputContract).toBe(brief.outputContract);
    const cwd = mkdtempSync(join(tmpdir(), "council-language-policy-"));
    const agent = new Agent("fixture-key", undefined, getTestModels().fast, 2, {
      persistSession: false,
      executionRole: "infrastructure",
    });
    vi.spyOn((agent as unknown as { bash: { getCwd: () => string } }).bash, "getCwd").mockReturnValue(cwd);
    try {
      for await (const _chunk of agent.runCouncilV2(brief.topic, {
        infrastructure: true,
        skipClarification: true,
        skipPil: true,
        suppressPostDebate: true,
        returnOnly: true,
        ...options,
      })) {
        /* drain */
      }
    } finally {
      await agent.cleanup();
      rmSync(cwd, { recursive: true, force: true });
    }
    expect(runCouncilOptions).toHaveLength(1);
    const passed = runCouncilOptions[0] as { synthesisOutputContract?: string; languagePolicy?: string };
    expect(passed.synthesisOutputContract).toBe(brief.outputContract);
    expect(passed.languagePolicy).toBeUndefined();
  });

  it("a workflow brief with a fixed policy reaches runCouncil with it", async () => {
    const options = councilBriefRunOptions({
      topic: "Review PLAN.md",
      reason: "r",
      context: "c",
      outputContract: "verdict",
      languagePolicy: "fixed",
    });
    expect(options).toEqual({ synthesisOutputContract: "verdict", languagePolicy: "fixed" });
  });
});
