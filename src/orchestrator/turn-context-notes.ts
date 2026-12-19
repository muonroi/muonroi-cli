// One job: keep a user turn's carried context current — refresh the
// model-visible session notes (EE guidance snapshot, recall-feedback nag) at
// turn start, and carry the approved plan over a bare continuation phrase
// (clearing it otherwise). Moved from MessageProcessor.run
// (message-processor.ts) unchanged; the driver calls the plan carry-over only
// after the system prompts are built, because they read the plan context.

import { isContinuationPhrase } from "../pil/layer1-intent.js";
import { getLastApprovedPlan } from "../storage/index.js";
import { logger } from "../utils/logger.js";
import { refreshRecallNag, refreshSessionGuidance } from "./session-guidance.js";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";

/** Refresh the EE session-guidance and recall-nag system notes for this turn. */
export async function refreshTurnSessionNotes(deps: MessageProcessorDeps): Promise<void> {
  // Inject accumulated EE session guidance as a system message so the model
  // is informed of past warnings before making tool decisions this turn.
  // Keep one current snapshot, including after resume or compaction.
  let guidanceContent: string | undefined;
  if (deps.sessionEEGuidance.size > 0) {
    const lines = Array.from(deps.sessionEEGuidance.entries()).map(([, g]) => {
      const pct = Math.round(g.confidence * 100);
      return `- [${g.toolName}] ${g.message} (Why: ${g.why}) [${pct}%]`;
    });
    guidanceContent = `[EE Session Guidance — avoid these patterns when using tools]\n${lines.join("\n")}`;
  }
  refreshSessionGuidance(deps.conversation, guidanceContent);

  // Fix 3: inject pending recall-feedback nudge as a system message the
  // model can actually see. Previously recall reminders were yield-content
  // (UI-only) — the model never read them. Inject at turn start so the
  // agent can batch-rate hints at the beginning of its next response,
  // before diving into the user's new task. Keep one current snapshot.
  let recallContent: string | undefined;
  try {
    const { sessionRecallLedger, isRecallLedgerEnabled, isRecallNagSuppressed } = await import(
      "../ee/recall-ledger.js"
    );
    // Suppressed when the caller declared this turn MACHINE-READ (see
    // recall-ledger.ts). The nag would otherwise instruct a sub-agent whose
    // only job is to emit a verdict marker to go do EE bookkeeping first.
    if (isRecallLedgerEnabled() && !isRecallNagSuppressed()) {
      const pending = sessionRecallLedger.takeReminderIds(deps.session?.id ?? null, 10);
      if (pending.length > 0) {
        const hintLines = pending.map(
          (p) => `  - ee_feedback(id="${p.id}", collection="${p.collection ?? "?"}", verdict=followed|ignored|noise)`,
        );
        recallContent =
          `↳ ${pending.length} earlier EE hint(s) still unrated. Rate the one(s) you actually ` +
          `acted on so the brain keeps what helped — this does NOT block the task; batch the ` +
          `ee_feedback call(s) alongside your work, don't stall the user's request on it.\n` +
          `Verdict: followed (you used it) | ignored (topical, didn't apply) | noise (wrong — needs reason).\n` +
          `${hintLines.join("\n")}\n` +
          `Rate once and move on — a hint you can't judge yet, leave for later; re-rating the same ` +
          `id does not help. If the brain is unreachable the verdict is queued, so never retry-loop on it.`;
      }
    }
  } catch (err) {
    logger.file("debug", "orchestrator", "Recall feedback reminder unavailable", { error: String(err) });
  }
  refreshRecallNag(deps.conversation, recallContent);
}

/** Keep (or re-hydrate) the approved plan on a continuation phrase; clear it on any other message. */
export function carryOverPlanContext(deps: MessageProcessorDeps, userMessage: string): void {
  // Phase 5 continuation fix: do not clear planContext on bare "tiếp tục"/"continue".
  // Re-hydrate from persisted approved plan if needed (cross-process or after abort).
  const _isCont = isContinuationPhrase(userMessage);
  if (!_isCont) {
    deps.setPlanContext(null);
  } else if (!deps.getPlanContext()) {
    const _p = getLastApprovedPlan(deps.session?.id ?? "");
    if (_p) deps.setPlanContext(_p);
  }
}
