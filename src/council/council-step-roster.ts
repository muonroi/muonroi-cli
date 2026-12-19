/**
 * Council step R1 — the roster.
 *
 * ONE job: resolve the leader and the panel (task-aware selection, member tier
 * policy), stop when fewer than two providers are reachable, and announce who sits
 * (inline lines + the council_meta patch the context rail renders).
 */
import type { StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { isCouncilMultiProviderPreferred } from "../utils/settings.js";
import { isTaskAwarePanelEnabled } from "../workflow/flags.js";
import type { CouncilRunEnv, CouncilRunState, CouncilStepResult } from "./council-run-state.js";
import { reportDegraded } from "./degraded.js";
import { buildCouncilCandidatePool, resolveLeaderModelDetailed, resolveParticipants } from "./leader.js";
import { enforceMemberTierPolicy, pinnedMemberModels, selectTaskAwarePanel } from "./panel-select.js";

/** Who leads and who debates, plus what the later steps reuse from the selection. */
export interface CouncilPanel {
  leaderResolution: Awaited<ReturnType<typeof resolveLeaderModelDetailed>>;
  leaderModelId: string;
  participants: Awaited<ReturnType<typeof resolveParticipants>>;
  pinnedMembers: Set<string>;
  panelPool: Awaited<ReturnType<typeof buildCouncilCandidatePool>> | undefined;
  leaderSelectedPanel: boolean;
}

export async function* runRosterStep(
  env: CouncilRunEnv,
  state: CouncilRunState,
  topic: string,
): AsyncGenerator<StreamChunk, CouncilStepResult<CouncilPanel>, unknown> {
  const { sessionModelId, options, llm, onDegraded, stats, costAware, terminalDone } = env;
  // ── Resolve models ──────────────────────────────────────────────────────────
  const leaderResolution = await resolveLeaderModelDetailed(sessionModelId);
  const leaderModelId = leaderResolution.modelId;
  let participants = await resolveParticipants(sessionModelId, isCouncilMultiProviderPreferred());

  // U3 — task-aware panel: let the leader read the task and pick which reachable
  // models should debate it, instead of the prompt-blind capability roster.
  // Fails open to the default roster on any provider/parse failure.
  // S1d — members default to balanced/fast catalog tiers: a flagship member
  // needs a user pin (roleModels) or a leader-stated reason; the decision is
  // recorded on the council trace. The leader's own model is not affected.
  const pinnedMembers = pinnedMemberModels();
  let panelPool: Awaited<ReturnType<typeof buildCouncilCandidatePool>> | undefined;
  let leaderSelectedPanel = false;
  if (participants.length >= 2 && isTaskAwarePanelEnabled()) {
    try {
      const pool = await buildCouncilCandidatePool(participants);
      panelPool = pool;
      const taskAware = yield* selectTaskAwarePanel({
        topic,
        pool,
        leaderModelId,
        llm,
        onDegraded,
        pinnedModels: pinnedMembers,
        onTierDecision: (d) => {
          state.panelTierDecision = d;
        },
      });
      if (taskAware && taskAware.length >= 2) {
        participants = taskAware;
        leaderSelectedPanel = true;
      }
    } catch (err) {
      // Fail-open — keep the default roster, but never silently.
      logger.error("orchestrator", "[council] task-aware panel selection threw, keeping the default roster", {
        leaderModelId,
        error: describeError(err).message,
      });
      reportDegraded(onDegraded, "panel_select", err);
    }
  }
  // S1d — the default roster (task-aware panel off, or its selection fell back:
  // still reported "degraded" above) gets the same member tier policy; with no
  // leader selection there is no leader reason, so only a pin keeps a flagship.
  if (participants.length >= 2 && !leaderSelectedPanel) {
    try {
      const pool = panelPool ?? (await buildCouncilCandidatePool(participants));
      const applied = enforceMemberTierPolicy(participants, pool, {
        pinned: pinnedMembers,
        source: "default_roster",
      });
      participants = applied.roster;
      state.panelTierDecision = applied.decision;
      if (applied.decision) {
        logger.info("orchestrator", "[council] member tier policy applied to the default roster", {
          leaderModelId,
          ...applied.decision,
        });
      }
    } catch (err) {
      // Keep the roster as resolved; the policy is a cost guard, not a gate.
      logger.error("orchestrator", "[council] member tier policy failed on the default roster, keeping it", {
        leaderModelId,
        error: describeError(err).message,
      });
    }
  }

  if (participants.length < 2) {
    const noReachableProviderMsg = "No reachable provider. Check API keys in user-settings.json or environment.";
    stats.bailReason = { kind: "no-reachable-participants", detail: noReachableProviderMsg };
    yield {
      type: "content",
      content: `\n${noReachableProviderMsg}\n`,
    };
    yield* terminalDone();
    return { halted: true };
  }

  // When the TUI Context Rail is active it renders the leader/panel/cost data as
  // ambient sidebar rows from the council_meta patch below, so emitting the same
  // data inline would both duplicate it AND read as a roster "decided" before any
  // task assessment. Railless sinks (headless, telegram) keep the inline summary.
  const suppressInlineMeta = options?.suppressInlineMeta === true;
  if (!suppressInlineMeta) {
    if (leaderResolution.promotedFrom) {
      yield {
        type: "content",
        content:
          `\n> Leader auto-promoted within session provider: \`${leaderResolution.promotedFrom.modelId}\`` +
          `${leaderResolution.promotedFrom.tier ? ` (${leaderResolution.promotedFrom.tier})` : ""}` +
          ` → \`${leaderModelId}\`. Synthesis benefits from the highest tier available on the same provider. ` +
          `Set \`roleModels.leader\` to override.\n`,
      };
    }
    yield {
      type: "content",
      // Show models only — the `implement/verify/research` roles are internal
      // cost-tier routing slots, NOT debate personas (those are task-adaptive and
      // shown in the Debate Plan card once assigned). Printing the slot names here
      // misleadingly implied implementation intent on analysis/decision topics.
      content: `\n> Leader: \`${leaderModelId}\` · Panel: ${participants.map((p) => `\`${p.model}\``).join(", ")}${costAware ? " · Cost-aware sub-tasks: ON" : ""}\n`,
    };
  }
  // P3 — mirror the leader/panel/cost metadata as a structured council_meta patch
  // so the context rail can show it as rows instead of transcript spam. The round
  // budget/ceiling arrive later from inside runDebate (locals unavailable here).
  yield {
    type: "council_meta",
    councilMeta: {
      topic,
      leader: leaderModelId,
      panel: participants.map((p) => p.model),
      costAware,
    },
  };
  return {
    halted: false,
    leaderResolution,
    leaderModelId,
    participants,
    pinnedMembers,
    panelPool,
    leaderSelectedPanel,
  };
}
