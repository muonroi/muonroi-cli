/**
 * Building-Block context for runLoopDriver's research debate: decide whether BB
 * is active (intent trace, else inferred from the idea) and prepend the BB
 * context block to the conversation the debate reads.
 */
import { fetchBBContext, inferBBFromPrompt, renderBBContextBlock } from "../ee/bb-retrieval.js";
import { type LoopDriverEnv, type LoopDriverState, logLoopEvent } from "./loop-driver-env.js";

export async function injectBBContext(env: LoopDriverEnv, st: LoopDriverState): Promise<void> {
  const { ctx } = env;
  // CB-1 — BB-aware context injection. Runs before council debate fires so
  // the research stances have access to relevant BB recipes and rules.
  //
  // Two activation paths:
  //   1. Filesystem-based: IntentDetectionTrace.targetFramework set by
  //      detectBBFramework() (point-to-existing on an existing BB tree).
  //   2. Prompt-based fallback: when targetFramework is undefined (empty
  //      cwd / fresh init-new), infer from the user's idea against the
  //      bb-recipes collection. Threshold 0.60 catches canonical BB
  //      intents ("fraud detection", "loan approval", "multi-tenant",
  //      "decision table FEEL") while rejecting generic prompts.
  let bbActive = ctx._intentTrace?.targetFramework === "muonroi-building-block";
  if (!bbActive) {
    try {
      bbActive = await inferBBFromPrompt(ctx.idea);
      if (bbActive && ctx._intentTrace) {
        ctx._intentTrace.targetFramework = "muonroi-building-block";
      }
    } catch (err) {
      logLoopEvent(ctx, "council_error", {
        phase: "research",
        stage: "bb-infer",
        error: err instanceof Error ? err.message : String(err),
        severity: "warn",
      });
      /* graceful degrade — never block the research phase */
    }
  }
  if (bbActive) {
    try {
      const bbCtx = await fetchBBContext(ctx.idea);
      const bbBlock = renderBBContextBlock(bbCtx);
      if (bbBlock) {
        st.conversationContext = `${bbBlock}\n\n${st.conversationContext}`;
      }
    } catch (err) {
      logLoopEvent(ctx, "council_error", {
        phase: "research",
        stage: "bb-context",
        error: err instanceof Error ? err.message : String(err),
        severity: "warn",
      });
      /* graceful degrade — never block the research phase */
    }
  }
}
