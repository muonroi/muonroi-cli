/**
 * The research panel of runLoopDriver: build the four stances (with the
 * ecosystem bias when it applies), map them onto the council roster, and route
 * the Researcher to a reachable model with native web research (recording a
 * flagship it had to use, or degraded confidence when there is none).
 */
import { pinnedMemberModels } from "../council/panel-select.js";
import type { CouncilParticipant } from "../council/types.js";
import { type LoopDriverEnv, type LoopDriverState, logLoopEvent } from "./loop-driver-env.js";

export async function selectResearchPanel(env: LoopDriverEnv, st: LoopDriverState) {
  const { ctx, leaderModelId, councilParticipants } = env;
  // Part E — web-research confidence for this run, filled when the
  // Researcher stance is (re)assigned to a web-capable model below.
  let researchWebConfidence: { confidence: "native" | "degraded"; model?: string } | undefined;
  // Build stances. When ecosystem bias is enabled (default), augment the
  // Researcher/Architect/Skeptic lenses so the debate prioritizes
  // muonroi-docs MCP queries + existing BB package composition over
  // greenfield reasoning.
  let stances: Array<{ name: string; lens: string }> = [
    { name: "Researcher", lens: "Focus on technical implementation details and codebase constraints" },
    { name: "Cost-Controller", lens: "Focus on budget, resources, and complexity trade-offs" },
    { name: "Skeptic", lens: "Focus on identifying risks, edge cases, and potential points of failure" },
    { name: "Architect", lens: "Focus on high-level structure, scalability, and long-term maintainability" },
  ];
  try {
    const { shouldApplyEcosystemBias, buildEcosystemResearchSeed } = await import("./discovery-ecosystem.js");
    if (shouldApplyEcosystemBias({ cwd: process.cwd() })) {
      const seed = buildEcosystemResearchSeed();
      stances = stances.map((s) => {
        if (s.name === "Researcher") return { ...s, lens: seed.researcherLens };
        if (s.name === "Architect") return { ...s, lens: seed.architectLens };
        if (s.name === "Skeptic") return { ...s, lens: seed.skepticLens };
        return s;
      });
    }
  } catch (err) {
    logLoopEvent(ctx, "council_error", {
      phase: "research",
      stage: "ecosystem-bias",
      error: err instanceof Error ? err.message : String(err),
      severity: "warn",
    });
    /* graceful — fallback to generic stances */
  }

  // Map 4 stances onto resolved council participants. If we have fewer
  // resolved participants than stances, repeat the leader model so every
  // stance has a valid model id. runCouncil uses the same trim-or-repeat
  // pattern (council/index.ts:166-173).
  const participants: CouncilParticipant[] = stances.map((s, i) => {
    const cp = councilParticipants[i % Math.max(1, councilParticipants.length)];
    return {
      role: (s.name === "Researcher" ? "research" : (cp?.role ?? "implement")) as any,
      model: cp?.model ?? leaderModelId,
      position: "",
      stance: s,
    };
  });

  // Part E — the Researcher stance MUST prefer a model with NATIVE online
  // web research (its own web_search/browsing), so the research phase gets
  // real online facts rather than codebase-only reasoning. If a web-capable
  // model is reachable this session, route the Researcher to it; otherwise
  // record degraded confidence into research.md (the fallback add-in path
  // — Tavily/MCP — is untrusted per the owner's Part E principle).
  const { modelHasNativeWebResearch, getWebResearchModel, getModelInfo } = await import("../models/registry.js");
  const reachableIds = new Set<string>([...councilParticipants.map((p) => p.model), leaderModelId].filter(Boolean));
  const researcherIdx = participants.findIndex((p) => p.stance?.name === "Researcher");
  if (researcherIdx >= 0) {
    const current = participants[researcherIdx]!.model;
    if (!modelHasNativeWebResearch(current)) {
      // ONLY reroute to a web-native model that is actually REACHABLE this
      // session. A model whose provider has no factory wired (e.g. grok/xai
      // when only opencode-go is authed) would fail council participant
      // creation ("no factory for model's provider") and wedge the debate —
      // so if no reachable web-native model exists, degrade gracefully and
      // KEEP the current reachable model rather than swap in a dead id.
      // S1d — prefer a non-flagship web model (reachableIds includes the
      // leader); a flagship stays only when it is the only web-capable one.
      const cheaperIds = new Set([...reachableIds].filter((id) => getModelInfo(id)?.tier !== "premium"));
      const webModel = getWebResearchModel(cheaperIds) ?? getWebResearchModel(reachableIds);
      if (webModel) {
        participants[researcherIdx]!.model = webModel.id;
        researchWebConfidence = { confidence: "native", model: webModel.id };
        if (webModel.tier === "premium" && !pinnedMemberModels().has(webModel.id)) {
          const entry = { model: webModel.id, basis: "no_cheaper_candidate" as const };
          st.panelTierPolicy = st.panelTierPolicy
            ? { ...st.panelTierPolicy, flagshipMembers: [...st.panelTierPolicy.flagshipMembers, entry] }
            : { source: "default_roster", flagshipMembers: [entry], excludedFlagship: [] };
          logLoopEvent(ctx, "council_panel_tier", {
            phase: "research",
            reason: "Researcher stance: no non-flagship native web-research model is reachable",
            ...st.panelTierPolicy,
          });
        }
      } else {
        researchWebConfidence = { confidence: "degraded" };
        logLoopEvent(ctx, "research_web_degraded", {
          phase: "research",
          reason: "no reachable native_web_research model",
          researcherModel: current,
        });
      }
    } else {
      researchWebConfidence = { confidence: "native", model: current };
    }
  }

  return { participants, researchWebConfidence };
}
