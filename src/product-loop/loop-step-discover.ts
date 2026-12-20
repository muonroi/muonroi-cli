/**
 * The `discover` stage of runLoopDriver: probe the manifest and audit the repo,
 * merge the audit's prefills, build the conversation context (with the prior
 * chat), load prior-run memory, show the discovery card, write context.md and
 * state.md, close the phase budget and show the initial status card.
 */
import { phaseStart } from "../council/phase-events.js";
import { readArtifact, writeArtifact } from "../flow/artifact-io.js";
import { writeContextDoc } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { buildPriorContext } from "./cross-run-memory.js";
import { type DiscoveryResult, discoverProject } from "./discover.js";
import { buildWorkspaceDiscoveryCard } from "./loop-driver-cards.js";
import type { LoopDriverEnv, LoopDriverState } from "./loop-driver-env.js";
import { recordPhaseEnd, recordPhaseStart } from "./phase-budget.js";
import { additionalPrefills, auditAsContextBlock, auditRepo, type RepoAudit } from "./repo-audit.js";
import type { ProductStatusCardData } from "./types.js";

/**
 * Feature A — conversation handoff. Prepend a chat-derived conversation summary
 * to the loop-driver's repo-audit conversationContext under a clear heading, so
 * the clarifier + council debate inherit what the user discussed before running
 * `/ideal`. Returns `base` unchanged when there is no prior conversation.
 */
export function withPriorConversation(prior: string | undefined, base: string): string {
  const trimmed = prior?.trim();
  if (!trimmed) return base;
  const header = `## Prior conversation (from the chat before /ideal)\n${trimmed}`;
  return base.trim() ? `${header}\n\n${base}` : header;
}

export async function* runDiscoverStep(
  env: LoopDriverEnv,
  st: LoopDriverState,
): AsyncGenerator<StreamChunk, { kind: "next"; audit: RepoAudit }, unknown> {
  const { ctx, runDir, leaderModelId } = env;
  let discovery: DiscoveryResult | undefined;
  let audit: RepoAudit | undefined;
  yield phaseStart({
    phaseId: "loop:discover",
    kind: "research",
    label: "Project discovery",
  });
  const phaseMarker_discover = await recordPhaseStart({
    flowDir: ctx.flowDir,
    runId: ctx.runId,
    phase: "discover",
    sessionId: ctx.sessionId,
  });

  // Run shallow manifest probe and deep repo audit in parallel.
  const [discoveryResult, auditResult] = await Promise.all([discoverProject(ctx.cwd), auditRepo(ctx.cwd)]);
  discovery = discoveryResult;
  audit = auditResult;

  // Merge audit-derived prefills into discovery (manifest wins on conflict).
  for (const [dim, value] of additionalPrefills(audit).entries()) {
    if (!discovery.prefilled.has(dim)) {
      discovery.prefilled.set(dim, value);
      discovery.evidence.push({ dim, source: "repo-audit", value });
      discovery.notes.push(`Inferred from audit: ${dim}=${value}`);
    }
  }

  // Build conversationContext for clarifier + debate so prompts are
  // grounded in real repo state, not generic boilerplate.
  st.conversationContext = auditAsContextBlock(audit);

  // Feature A — conversation handoff. When the user discussed a topic in
  // chat and then ran `/ideal <vague reference>` (or entered via NL/tool),
  // the orchestrator threaded a recent-turns summary here. PREPEND it under
  // a clear heading so the clarifier + council debate inherit the discussion
  // instead of re-interviewing from scratch. Augments — never replaces — the
  // repo audit context.
  st.conversationContext = withPriorConversation(ctx.conversationContext, st.conversationContext);

  // P5 — cross-run workspace memory. prior.runs.length is still used
  // for the discovery card below to show how many prior runs were found.
  // The digest is no longer appended to conversationContext: PIL Layer 3
  // already does semantic T0/T1 injection on every LLM call via
  // /api/search, so the static digest was duplicating work and growing
  // the system prompt unbounded.
  const prior = await buildPriorContext({
    flowDir: ctx.flowDir,
    runId: ctx.runId,
    idea: ctx.idea,
    leaderModelId,
    llm: ctx.llm,
    optOut: ctx.skipPriorContext === true,
  });

  const discoveryCard = buildWorkspaceDiscoveryCard(discovery, audit, prior.runs.length);
  if (discoveryCard) {
    yield { type: "council_info_card", councilInfoCard: discoveryCard } as StreamChunk;
  }

  // Part A — persist prior-run context as a first-class context.md. The
  // digest is intentionally NOT re-injected into the live system prompt
  // (PIL Layer 3 already does semantic injection), but writing it to disk
  // makes it a reviewable, resumable surface — the run's inherited memory.
  try {
    const ctxParts = [`Prior runs on this workspace: ${prior.runs.length}`];
    if (prior.digest?.trim()) ctxParts.push("", prior.digest.trim());
    if (audit.hasProject) ctxParts.push("", "## Repo audit", st.conversationContext);
    await writeContextDoc(ctx.flowDir, ctx.runId, ctxParts.join("\n"));
  } catch {
    /* non-critical — context.md is a review surface, never blocks the FSM */
  }

  // Persist discovery evidence + repo audit so resume can replay.
  const stateMap = (await readArtifact(runDir, "state.md")) ?? { preamble: "", sections: new Map() };
  if (discovery.evidence.length > 0) {
    stateMap.sections.set(
      "Discovery",
      discovery.evidence.map((e) => `- ${e.dim}: ${e.value} (source: ${e.source})`).join("\n"),
    );
  }
  if (audit.hasProject) {
    stateMap.sections.set("Repo Audit", st.conversationContext);
  }
  await writeArtifact(runDir, "state.md", stateMap);

  const discoverWarn = await recordPhaseEnd({
    flowDir: ctx.flowDir,
    runId: ctx.runId,
    marker: phaseMarker_discover,
  });
  if (discoverWarn) {
    yield { type: "content", content: `\n> [spend] ${discoverWarn}\n` } as StreamChunk;
  }

  // Emit an initial product_status_card so the UI shows the status panel
  // immediately after discovery completes — before gather/research blocks
  // on user interaction. The card is updated again after each sprint.
  const initStatusCard: ProductStatusCardData = {
    sprintN: 0,
    totalSprints: ctx.flags.maxSprints,
    costSpent: 0,
    criteriaMet: 0,
    criteriaPartial: 0,
    criteriaUnmet: 0,
    currentStage: "gather",
  };
  yield { type: "product_status_card", productStatusCard: initStatusCard } as StreamChunk;

  return { kind: "next", audit };
}
