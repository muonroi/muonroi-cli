/**
 * F5 — council research runs on a cheaper capable model.
 *
 * councilprobe-3 ($1.74): the grounding-verify pass ran on the flagship leader
 * (`runGroundingVerify(…, leaderModelId, …)`, $0.374 = 21% of the council), and
 * `pickResearchWebModel` returned the FIRST native-web model in catalog order —
 * a flagship whenever the catalog lists it before a cheaper web-capable model.
 * Research needs the capability (native web research, or Tavily for a
 * tool-capable model), not the flagship: pick by catalog tier, premium last.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamChunk } from "../../types/index.js";

interface Row {
  id: string;
  tier?: "fast" | "balanced" | "premium";
  nativeWebResearch?: boolean;
  supportsClientTools?: boolean;
}
let catalog: Row[] = [];
const mockHasTavilyKey = vi.fn();

vi.mock("../../models/registry.js", () => ({
  getModelInfo: (id: string) => catalog.find((m) => m.id === id),
  // Real semantics: first native-web row in CATALOG order that is in `reachable`.
  getWebResearchModel: (reachable?: ReadonlySet<string>) =>
    catalog.find((m) => m.nativeWebResearch === true && (!reachable || reachable.has(m.id))),
}));
vi.mock("../../mcp/mcp-keychain.js", () => ({ hasTavilyKey: () => mockHasTavilyKey() }));

const { pickResearchWebModel, runDebate } = await import("../debate.js");
const { logger } = await import("../../utils/logger.js");

import type { ClarifiedSpec, CouncilConfig, CouncilLLM, CouncilParticipant } from "../types.js";

// Catalog order puts the flagship FIRST — the order that put probe-3 research on it.
const FLAG: Row = { id: "flag", tier: "premium", nativeWebResearch: true };
const MID: Row = { id: "mid", tier: "balanced", nativeWebResearch: true };
const CHEAP: Row = { id: "cheap", tier: "fast", nativeWebResearch: true };

beforeEach(() => {
  catalog = [FLAG, MID, CHEAP];
  mockHasTavilyKey.mockReset();
  mockHasTavilyKey.mockResolvedValue(false);
  vi.restoreAllMocks();
});

const llm = {} as CouncilLLM;

describe("pickResearchWebModel — cheaper capable model first (F5)", () => {
  it("skips the flagship leader when a cheaper native-web model is reachable (balanced before fast)", async () => {
    expect(await pickResearchWebModel("flag", ["flag", "cheap", "mid"], llm)).toEqual({
      model: "mid",
      webTier: "native",
    });
  });

  it("falls to the fast tier when it is the only cheaper native-web model", async () => {
    expect(await pickResearchWebModel("flag", ["flag", "cheap"], llm)).toEqual({ model: "cheap", webTier: "native" });
  });

  it("keeps the flagship when it is the only capable model, and logs why at info", async () => {
    const info = vi.spyOn(logger, "info");
    expect(await pickResearchWebModel("flag", ["flag"], llm)).toEqual({ model: "flag", webTier: "native" });
    expect(info).toHaveBeenCalledWith(
      "orchestrator",
      expect.stringContaining("flagship"),
      expect.objectContaining({ model: "flag" }),
    );
  });

  it("with Tavily, a cheaper tool-capable model beats a premium native-web model", async () => {
    catalog = [FLAG, { id: "mid-text", tier: "balanced", nativeWebResearch: false }];
    mockHasTavilyKey.mockResolvedValue(true);
    expect(await pickResearchWebModel("flag", ["flag", "mid-text"], llm)).toEqual({
      model: "mid-text",
      webTier: "tavily",
    });
  });

  it("does not hand research to a model that cannot take client tools", async () => {
    catalog = [FLAG, { id: "mid-notools", tier: "balanced", nativeWebResearch: false, supportsClientTools: false }];
    mockHasTavilyKey.mockResolvedValue(true);
    expect(await pickResearchWebModel("flag", ["flag", "mid-notools"], llm)).toEqual({
      model: "flag",
      webTier: "native",
    });
  });

  it("no web capability anywhere: a premium candidate still yields to a cheaper tool-capable model", async () => {
    catalog = [
      { id: "flag-text", tier: "premium", nativeWebResearch: false },
      { id: "mid-text", tier: "balanced", nativeWebResearch: false },
    ];
    expect(await pickResearchWebModel("flag-text", ["flag-text", "mid-text"], llm)).toEqual({
      model: "mid-text",
      webTier: "none",
    });
  });
});

// ── Both council research call sites through the real runDebate generator ──

function makeSpec(): ClarifiedSpec {
  return {
    problemStatement: "Review plan P.",
    constraints: [],
    successCriteria: [],
    scope: "",
    rawQA: [],
  } as unknown as ClarifiedSpec;
}

describe("runDebate — first research and grounding-verify both leave the flagship (F5)", () => {
  it("routes the initial research AND the grounding-verify pass to the cheaper capable model", async () => {
    const isolatedModels: string[] = [];
    const runIsolatedTask = vi.fn(async (req: { description: string; modelId?: string }) => {
      isolatedModels.push(`${req.description.split(":")[0]}@${req.modelId}`);
      // S1c/R29 — citations must resolve under the council cwd (process.cwd() here).
      return { success: true, output: "## Grounding Check\n- claim holds [CONFIRMED via package.json:1]" };
    });
    const council = {
      generate: async () => "Healthy turn.",
      debate: async () => ({ text: "Healthy turn without tags.", toolCalls: [] }),
      research: async () => "## Research Findings\n- unused",
    } as unknown as CouncilLLM;
    const participants = [
      { role: "architect", model: "flag", position: "", stance: { name: "architect", lens: "design" } },
      { role: "qa", model: "mid", position: "", stance: { name: "qa", lens: "risk" } },
    ] as unknown as CouncilParticipant[];
    const config = {
      topic: "Review plan P",
      conversationContext: "",
      leaderModelId: "flag",
      participants,
      debatePlan: {
        intentSummary: "Review.",
        stances: [
          { name: "architect", lens: "design" },
          { name: "qa", lens: "risk" },
        ],
        outputShape: { kind: "decision", sections: [{ key: "rec", heading: "Rec", shape: "list" }], guardrails: [] },
        plannedRounds: 1,
      },
      researchSkipOverride: false,
      leaderNeedsResearch: true,
      runId: "sess-f5",
      runIsolatedTask,
    } as unknown as CouncilConfig;

    const chunks: StreamChunk[] = [];
    for await (const c of runDebate(makeSpec(), config, council)) chunks.push(c);

    expect(isolatedModels).toEqual(["Council research@mid", "Council grounding-verify@mid"]);
    // The grounding-verify message names the model that actually ran it.
    const gvSpeakers = chunks
      .map(
        (c) =>
          (c as { councilMessage?: { kind?: string; speaker?: { role?: string; model?: string } } }).councilMessage,
      )
      .filter((m) => m?.kind === "research" && m.speaker?.role === "verify")
      .map((m) => m?.speaker?.model);
    expect(gvSpeakers).toEqual(["mid"]);
  });
});
