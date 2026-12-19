/**
 * runDebate's grounding-verify pass.
 *
 * One job: at most once per debate, when grounding is weak, have an isolated
 * sub-agent fact-check the debate's load-bearing claims, validate every citation
 * against the repo, and record what it verified on the debate state
 * (`groundingVerify*`, `verifiedEvidence`). Runs before the round evaluation that
 * can stop the debate, and once more after the loop for a debate that ended early.
 */
import type { StreamChunk } from "../types/index.js";
import {
  formatVerifiedEvidence,
  logDroppedCitations,
  summarizeGroundingVerify,
  UNCHECKED_WEB_LABEL,
  validateGroundingCitations,
} from "./citation-validate.js";
import { pickResearchWebModel } from "./debate-calls.js";
import {
  computeEvidenceDensity,
  countCitations,
  GROUNDING_VERIFY_THRESHOLD,
  groundingVerifyEnabled,
  runGroundingVerify,
} from "./debate-conductor.js";
import type { DebateEnv, DebateRunState } from "./debate-run-state.js";
import { tracedAsync } from "./llm.js";
import { phaseDone, phaseStart } from "./phase-events.js";

/** `ranAtRound`: the round whose evaluation follows, or "post" after the round loop. */
export async function* runGroundingVerifyPass(
  env: DebateEnv,
  state: DebateRunState,
  ranAtRound: number | "post",
): AsyncGenerator<StreamChunk, void, unknown> {
  const {
    isolatedTask,
    externalTopic,
    signal,
    exchangeLogs,
    budgetBlocks,
    leaderModelId,
    fallbackPool,
    llm,
    spec,
    citationCwd,
  } = env;
  if (state.groundingVerifyRan) return;
  const preText = [...exchangeLogs.values()].flat().join("\n\n");
  if (
    !isolatedTask ||
    externalTopic ||
    !groundingVerifyEnabled() ||
    signal?.aborted ||
    computeEvidenceDensity(preText) >= GROUNDING_VERIFY_THRESHOLD
  ) {
    return;
  }
  state.groundingVerifyRan = true;
  if (budgetBlocks("grounding_verify")) return;
  const runIsolatedTask = isolatedTask;
  const gvStart = Date.now();
  // F5 — same cheaper-capable-model rule as research (was: leaderModelId).
  const { model: gvModel } = await pickResearchWebModel(leaderModelId, fallbackPool, llm);
  yield phaseStart({
    phaseId: "phase:grounding-verify",
    kind: "grounding_verify",
    label: "Grounding verification",
    detail: "verifying claims against evidence",
  });
  const gvTraces: string[] = [];
  // T-obs (M6): "failed" unless the verifier reports otherwise.
  const gvEnd: { outcome: "ok" | "empty" | "failed" } = { outcome: "failed" };
  const gvOut = yield* tracedAsync(
    () =>
      runGroundingVerify(
        runIsolatedTask,
        gvModel,
        spec.problemStatement,
        preText,
        (t) => gvTraces.push(t),
        (o) => {
          gvEnd.outcome = o;
        },
      ),
    { phase: "research", label: "Verifying claims against evidence", role: "verify" },
  );
  for (const t of gvTraces) yield { type: "council_status" as const, content: t };
  yield phaseDone({
    phaseId: "phase:grounding-verify",
    kind: "grounding_verify",
    label: "Grounding verification",
    startedAt: gvStart,
  });
  if (!gvOut) {
    state.groundingVerifyTrace = summarizeGroundingVerify(
      undefined,
      ranAtRound,
      gvModel,
      gvEnd.outcome === "ok" ? "empty" : gvEnd.outcome,
    );
    return;
  }
  // R29 — validate citations before anything counts or is fed.
  const validated = validateGroundingCitations(gvOut, citationCwd);
  state.groundingVerifyTrace = summarizeGroundingVerify(validated, ranAtRound, gvModel, "ok");
  if (validated.dropped.length > 0) {
    logDroppedCitations(validated, gvModel, citationCwd);
    yield {
      type: "council_status" as const,
      content:
        `[grounding-verify] dropped ${validated.dropped.length} unresolvable citation(s): ` +
        validated.dropped
          .slice(0, 3)
          .map((d) => `${d.citation} (${d.reason})`)
          .join("; "),
    };
  }
  // Only fold into the density input when it produced file-verified
  // citations — appending pure [UNVERIFIED] output would LOWER density, and
  // URL-only rows are unchecked so they never count (fix round 1, I3).
  if (countCitations(validated.text) > 0) {
    state.groundingVerifyText = validated.text;
  }
  // Fed to the evaluations + synthesis: file-verified rows, plus URL-only rows
  // under an explicit "unchecked web evidence" label.
  const fed = formatVerifiedEvidence(validated);
  if (fed) {
    state.verifiedEvidence = fed;
    yield {
      type: "council_message" as const,
      councilMessage: {
        kind: "research" as const,
        speaker: { role: "verify", model: gvModel },
        text:
          validated.webRows.length > 0
            ? `${validated.text}\n${UNCHECKED_WEB_LABEL}\n${validated.webRows.join("\n")}`
            : validated.text,
      },
    };
  }
}
