/**
 * One job: tell the outside world about a compaction — EE (stale-suggestion notice before,
 * checkpoint extract + surfaced id after), the pre-compact transcript snapshot, the PreCompact /
 * PostCompact hooks and the `compaction` interaction log (moved from
 * CompactionRunner.compactForContext). Every notice is fail-open: a failure is logged, never thrown.
 *
 * The hook functions return the hook promise instead of awaiting it, so the caller's single `await`
 * keeps the unsplit method's microtask order (a fire-and-forget failure logs where it did).
 */

import { getDefaultEEClient, getLastSurfacedState, updateLastSurfacedState } from "../ee/intercept.js";
import { getTenantId } from "../ee/tenant.js";
import { emitTranscriptToDisk } from "../ee/transcript-emit.js";
import type { PostCompactHookInput, PreCompactHookInput } from "../hooks/types";
import { logInteraction } from "../storage/index.js";
import { logger } from "../utils/logger.js";
import type { PreparedCompaction } from "./compaction";
import type { CompactionBudgetResult } from "./compaction-budget.js";
import type { CompactionView } from "./compaction-view.js";

type CompactionTrigger = "manual" | "auto";

/**
 * Before the summarizer: EE stale-suggestion notice (fire-and-forget), transcript snapshot, then the
 * PreCompact hook. Returns the hook promise (it never rejects); the caller awaits it.
 */
export function announceCompaction(
  view: CompactionView,
  trigger: CompactionTrigger,
  signal: AbortSignal,
): Promise<unknown> {
  // Fire-and-forget: notify EE of stale suggestions before compaction
  const { surfacedIds, timestamp } = getLastSurfacedState();
  if (surfacedIds.length > 0) {
    getDefaultEEClient()
      .promptStale({
        state: { surfacedIds, timestamp },
        nextPromptMeta: { trigger: "auto-compact", cwd: view.bash.getCwd(), tenantId: getTenantId() },
      })
      .catch((err: unknown) => {
        // Fire-and-forget: a stale-suggestion notice must not block compaction.
        logger.debug("orchestrator", "[compactForContext] EE promptStale failed", {
          sessionId: view.session?.id,
          error: (err as Error)?.message,
        });
      });
  }

  // Emit pre-compact transcript snapshot so lessons survive the rewrite.
  try {
    emitTranscriptToDisk(view.conversation.view(), view.session?.id ?? null, "cli-compact", view.bash.getCwd());
  } catch (err) {
    // Fail-open: the snapshot is for lesson extraction; compaction proceeds without it.
    logger.warn("orchestrator", "[compactForContext] pre-compact transcript snapshot failed", {
      sessionId: view.session?.id,
      error: (err as Error)?.message,
    });
  }

  const preCompactInput: PreCompactHookInput = {
    hook_event_name: "PreCompact",
    trigger,
    session_id: view.session?.id,
    cwd: view.bash.getCwd(),
  };
  return view.fireHook(preCompactInput, signal).catch((err: unknown) => {
    logger.warn("orchestrator", "[compactForContext] PreCompact hook failed", {
      sessionId: view.session?.id,
      error: (err as Error)?.message,
    });
  });
}

/** After the rebuild: EE checkpoint extract (fire-and-forget) and this compaction's surfaced id. */
export function extractCompactionCheckpoint(
  view: CompactionView,
  summary: string,
  preparation: PreparedCompaction,
): void {
  // EE anti-mù (Phase 1 of docs/ee-anti-mu-compaction-plan.md): immediately extract the fresh structured checkpoint summary
  // so pilContext / layer3 search / ee.query can recall exact prior ✔ DONE items + progress for the rest of this long session
  // (and sub-agents) even after further B3/B4 rewrites. Uses same client + fail-open pattern as promptStale above (1449).
  // Transcript is the summary itself (not full history) to keep it small and focused on task state.
  getDefaultEEClient()
    .extract(
      {
        transcript: `[Context checkpoint summary]\n${summary}`,
        projectPath: view.bash.getCwd(),
        meta: {
          source: "cli-compact-checkpoint",
          sessionId: view.session?.id ?? undefined,
          iteration: view.compactionIteration,
          tokensBefore: preparation.tokensBefore,
        },
      },
      AbortSignal.timeout(1500),
    )
    .catch((err: unknown) => {
      // Fail-open: the checkpoint is already persisted locally; EE recall is a bonus.
      logger.debug("orchestrator", "[compactForContext] EE checkpoint extract failed", {
        sessionId: view.session?.id,
        error: (err as Error)?.message,
      });
    });

  // Mark as surfaced for prompt-stale reconciliation (per plan Phase 1).
  updateLastSurfacedState([`compact-checkpoint-${view.compactionIteration}`]);
}

/** The PostCompact hook. Returns the hook promise (it never rejects); the caller awaits it. */
export function firePostCompactHook(
  view: CompactionView,
  trigger: CompactionTrigger,
  signal: AbortSignal,
): Promise<unknown> {
  const postCompactInput: PostCompactHookInput = {
    hook_event_name: "PostCompact",
    trigger,
    session_id: view.session?.id,
    cwd: view.bash.getCwd(),
  };
  return view.fireHook(postCompactInput, signal).catch((err: unknown) => {
    logger.warn("orchestrator", "[compactForContext] PostCompact hook failed", {
      sessionId: view.session?.id,
      error: (err as Error)?.message,
    });
  });
}

/** What the `compaction` interaction row records; `count` is the stats count after this compaction. */
export interface CompactionInteraction {
  readonly count: number;
  readonly preparation: PreparedCompaction;
  readonly tokensAfter: number;
  readonly saved: number;
  readonly pct: string;
  readonly isLongSession: boolean;
  readonly usedMechanicalSummary: boolean;
  readonly summaryModelId: string;
  readonly budget: CompactionBudgetResult;
}

/** The `compaction` interaction row (fail-open). */
export function logCompactionInteraction(view: CompactionView, interaction: CompactionInteraction): void {
  const { count, preparation, tokensAfter, saved, pct, isLongSession, usedMechanicalSummary, summaryModelId, budget } =
    interaction;
  // Interaction log: compaction
  try {
    if (view.session) {
      logInteraction(view.session.id, "compaction", {
        data: {
          count,
          tokensBefore: preparation.tokensBefore,
          tokensAfter,
          saved,
          pct,
          isLongSession,
          summaryModel: usedMechanicalSummary ? null : summaryModelId,
          budgetLevel: budget.level,
          budgetStubbedToolResults: budget.stubbedToolResults,
          budgetStrippedReasoning: budget.strippedReasoningParts,
          budgetTruncatedTexts: budget.truncatedTexts,
          budgetDroppedMessages: budget.droppedMessages,
        },
      });
    }
  } catch (err) {
    // Fail-open: logInteraction is itself fail-open; this guards the data assembly.
    logger.warn("orchestrator", "[compactForContext] compaction interaction log failed", {
      sessionId: view.session?.id,
      error: (err as Error)?.message,
    });
  }
}
