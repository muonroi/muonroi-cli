import { splitCouncilSystem } from "../council/council-brief.js";
import type { CouncilLLM } from "../council/types.js";
import { detectProviderForModel } from "../providers/runtime.js";
import { recordProductSpend } from "./cost-scoper.js";

/**
 * Heuristic role tag from the system prompt. Cheap pattern match — lets the
 * cost report break out PO/Customer/moderator/leader spend without changing
 * the CouncilLLM signature. Unknown → undefined (entry still tagged callsite).
 */
/**
 * Exported so `detectRoleFromSystem(ITEM_RULING_SYSTEM_PROMPT)` can be pinned
 * by a test — a mismatch here means item-debate ruling calls silently fall
 * back to `role: undefined` in `usage forensics`, indistinguishable from
 * every other unlabeled call (measured: this happened until the branch below
 * was added, since `ITEM_RULING_SYSTEM_PROMPT` never matched any existing
 * check).
 */
export function detectRoleFromSystem(system: string): string | undefined {
  // R1 fix round 2 (H): a council system string leads with the shared DATA
  // block (problem statement, parent context); a problem mentioning "leader"
  // and "council" tagged every member/eval call as "leader". Only the last
  // system message — the call's own instructions — names its role.
  const s = (splitCouncilSystem(system).at(-1) ?? system).toLowerCase();
  if (s.startsWith("you are the product owner")) return "po";
  if (s.startsWith("you are the customer")) return "customer";
  if (s.startsWith("you are the debate moderator")) return "moderator";
  // C5 — item-debate-runner.ts's per-item ruling call. Checked before the
  // generic "leader"+"council" pair below: that prompt says "leader" but
  // never "council", so it would fall through to `judge`/undefined without
  // this branch, and `usage forensics` could not separate its cost from
  // every other unlabeled call.
  if (s.startsWith("you are the leader of a product-engineering debate panel")) return "item-debate-ruling";
  if (s.includes("leader") && s.includes("council")) return "leader";
  if (s.includes("judge")) return "judge";
  return undefined;
}

/**
 * Wraps a CouncilLLM so every model call's spend is METERED against the monthly
 * and per-product ledgers (cost-scoper). It never refuses a call: `/ideal` has no
 * spend cap (user decision). It used to reserve against `--max-cost` and the
 * monthly cap first, and throw `Cost cap breached` on either breach.
 */
export function createProductLlm(base: CouncilLLM, runId: string): CouncilLLM {
  return {
    // `onDiagnostics` (7th param) is forwarded so the council candidate-failure
    // forensics survive this wrapper. `signal` (6th param) is now forwarded too
    // (D3) — this wrapper used to hardcode `undefined` regardless of what a
    // caller passed, so an in-flight `generate` call could never be cancelled;
    // the item-debate ruling call (item-debate-runner.ts's `requestItemRuling`)
    // is the first caller that passes an explicit per-call signal and needs
    // Esc/its own deadline to actually reach the provider mid-call, not just
    // gate whether the NEXT call is issued. An already-aborted signal rejects
    // BEFORE `base.generate` is ever called (no cost recorded, no retry, no
    // fallback — mirrors the same guard in orchestrator/retry-stream.ts). A
    // signal that aborts mid-call rejects through `base.generate`'s own
    // AbortError, which `classifyStreamError` (retry-classifier.ts) already
    // classifies as non-transient — this wrapper adds no retry or fallback of
    // its own either way.
    async generate(modelId, system, prompt, maxTokens, _onUsage, signal, onDiagnostics) {
      if (signal?.aborted) {
        throw new DOMException("Aborted before first attempt", "AbortError");
      }
      const provider = detectProviderForModel(modelId);
      const estIn = Math.ceil((system.length + prompt.length) / 4);
      const startedAt = Date.now();
      // Capture real usage from the underlying council LLM via the onUsage
      // side-channel (added in Session 4). When the provider returns no usage
      // we fall back to chars/4 — preserves prior behavior.
      let captured: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | undefined;
      const text = await base.generate(
        modelId,
        system,
        prompt,
        maxTokens,
        (u) => {
          captured = u;
        },
        signal,
        onDiagnostics,
      );
      const actualIn = captured?.inputTokens && captured.inputTokens > 0 ? captured.inputTokens : estIn;
      const actualOut =
        captured?.outputTokens && captured.outputTokens > 0
          ? captured.outputTokens
          : Math.max(1, Math.ceil(text.length / 4));
      await recordProductSpend(
        { provider, model: modelId, actualInputTokens: actualIn, actualOutputTokens: actualOut, estInputTokens: estIn },
        runId,
        {
          callsite: "sprint.generate",
          role: detectRoleFromSystem(system),
          systemChars: system.length,
          promptChars: prompt.length,
          cachedInputTokens: captured?.cachedInputTokens,
          durationMs: Date.now() - startedAt,
        },
      );
      return text;
    },
    async research(modelId, topic, conversationContext, signal) {
      const provider = detectProviderForModel(modelId);
      const estIn = Math.ceil((topic.length + conversationContext.length) / 4);
      const startedAt = Date.now();
      let captured: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | undefined;
      const text = await base.research(modelId, topic, conversationContext, signal, undefined, undefined, (u) => {
        captured = u;
      });
      const actualIn = captured?.inputTokens && captured.inputTokens > 0 ? captured.inputTokens : estIn;
      const actualOut =
        captured?.outputTokens && captured.outputTokens > 0
          ? captured.outputTokens
          : Math.max(1, Math.ceil(text.length / 4));
      await recordProductSpend(
        { provider, model: modelId, actualInputTokens: actualIn, actualOutputTokens: actualOut, estInputTokens: estIn },
        runId,
        {
          callsite: "sprint.research",
          role: "researcher",
          systemChars: topic.length,
          promptChars: conversationContext.length,
          cachedInputTokens: captured?.cachedInputTokens,
          durationMs: Date.now() - startedAt,
        },
      );
      return text;
    },
    // debate() delegates to base with EVERY argument: runCouncil (debate.ts) passes the trace
    // callback, { enableVerificationTools } and the per-speaker usage sink, and dropping them
    // turned verification tools off and emptied the rail's panel ledger for sprint councils.
    // Run-scoped spend (recordProductSpend) for debate is still not recorded here; the provider
    // layer's recordCouncilUsage aggregate covers its cost.
    async debate(modelId, system, prompt, signal, persistTrace, options, onUsage) {
      return base.debate(modelId, system, prompt, signal, persistTrace, options, onUsage);
    },
  };
}
