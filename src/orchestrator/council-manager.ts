// CouncilManager — extracted from orchestrator.ts as part of Phase 12.1-02.
//
// Owns council state (resolvers + buffers + stats + synthesis/continuation
// flags) and helper logic (_councilGenerate, _councilResearch, prompt builders,
// outcome parser/executor, candidate resolution). The public council generators
// (runCouncilV2, runProductLoopV1) remain on Agent because
// they invoke Agent-private methods (processMessage, appendCompletedTurn,
// runTask) heavily — those methods delegate INTO this manager for sub-pieces.
// The legacy runCouncilRound was deleted as dead code (orchestrator split, 2026-12-19).
//
// Zero behavioral changes — every method body is copied verbatim from the
// original orchestrator.ts (see commit history), only `this.xxx` → `this.deps.xxx()`
// transposition where the field/method originally lived on Agent.

import { type ModelMessage, stepCountIs } from "ai";
import type { IntentKind, QuestionResponder } from "../council/types.js";
import { getTextModelsForProvider } from "../models/registry.js";
import { loadKeyForProvider, ProviderKeyMissingError } from "../providers/keychain.js";
import {
  createProviderFactoryAsync,
  detectProviderForModel,
  hasProviderFactory,
  resolveMaxOutputTokensParam,
  resolveModelRuntime,
  resolveTemperatureParam,
} from "../providers/runtime.js";
import { generateTextStreamed } from "../providers/streamed-generate.js";
import { ALL_PROVIDER_IDS, type ProviderId } from "../providers/types.js";
import { getRoutedModelByTier } from "../router/peak-hour.js";
import { appendSystemMessage } from "../storage/index.js";
import type { BashTool } from "../tools/bash";
import { createBuiltinTools } from "../tools/registry.js";
import type { AgentMode, StreamChunk } from "../types/index";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { logger } from "../utils/logger.js";
import { isProviderDisabled, type ModelRole } from "../utils/settings";
import { COUNCIL_COLOR_BG, COUNCIL_COLOR_RESET, COUNCIL_ROLE_COLORS, type CouncilOutcome } from "./agent-options";
import { extractUserContent, getCompactionSummaryText, isCompactionSummaryMessage } from "./compaction";
import { beginInteractivePause, endInteractivePause } from "./interactive-pause.js";
import { createNoProgressStopWhen } from "./no-progress-guard.js";

/**
 * U1 — defense-in-depth bound on `_cardAnsweredQuestionIds` (see its JSDoc).
 * Generous: a single `/ideal` run realistically answers on the order of tens
 * of cards, not hundreds. Exported only so the leak-prevention regression
 * test can drive the eviction path deterministically without a magic number.
 */
export const MAX_CARD_ANSWERED_IDS = 200;

/**
 * Defense-in-depth bound on `_withdrawnQuestionIds`, mirroring
 * {@link MAX_CARD_ANSWERED_IDS}. A withdrawn id is only ever ADDED (on
 * timeout/abort/error) and never explicitly drained the way an answered id
 * is, so without a bound a long-running process that withdraws many cards
 * would grow this set forever. Generous for the same reason: realistically
 * tens of withdrawn cards per run, not hundreds.
 */
export const MAX_WITHDRAWN_QUESTION_IDS = 200;

/** Result of `CouncilManager.respondToQuestion` — what actually happened to the answer. */
export interface RespondToQuestionResult {
  /** True iff a live resolver consumed the answer this call (the normal path). */
  applied: boolean;
  /**
   * True iff `questionId` was already WITHDRAWN (its waiter gave up — timeout,
   * abort, or the run ending) before this answer arrived. The answer was
   * logged and NOT applied to anything; callers must show the user a notice
   * rather than treating this as a normal accepted answer.
   */
  stale: boolean;
  /** Present when `stale` — the withdrawal reason recorded by `withdrawQuestion`. */
  staleReason?: string;
}

/**
 * Dependency callbacks the CouncilManager needs to reach back into Agent state
 * without holding a circular reference.
 */
export interface CouncilManagerDeps {
  /** Current session model id. */
  getModelId(): string;
  /** Current session id (for appendSystemMessage / memory). */
  getSessionId(): string | null;
  /** Whether a SessionStore is attached (gates memory writes). */
  hasSessionStore(): boolean;
  /** Read-only view of current conversation messages (for context builder). */
  getMessages(): ReadonlyArray<ModelMessage>;
  /** Current bash tool — needed for research-tool createBuiltinTools wiring. */
  getBash(): BashTool;
  /** Current agent mode — needed for createBuiltinTools. */
  getMode(): AgentMode;
}

/**
 * CouncilManager — extracted council subsystem.
 *
 * Owns: resolver/buffer maps, stats, synthesis/continuation flags, and helper
 * generators (_councilGenerate, _councilResearch, prompt builders, outcome
 * parser/executor, candidate resolution).
 *
 * The generator entrypoints (runCouncilV2/runProductLoopV1; the legacy
 * runCouncilRound was deleted as dead code, 2026-12-19)
 * remain on Agent because they touch Agent-private methods (processMessage,
 * appendCompletedTurn) — they delegate inwards via this manager for helpers.
 */
export class CouncilManager {
  // ---- Mutable state (was Agent private fields) ----
  private _lastSynthesis: string | null = null;
  /**
   * Post-debate action the user chose on the last runCouncilV2 (e.g.
   * "continue_session", "save_exit"). Relayed to the auto-council caller
   * (tool-engine) so it can honor the choice instead of always continuing.
   */
  private _lastPostDebateAction: string | null = null;
  /**
   * The intent kind the user locked on the last runCouncilV2's launch card
   * (`spec.intentKind`, task-2). Relayed to the auto-council caller
   * (tool-engine) alongside `lastPostDebateAction` so `postDebateContinuation`
   * resolves the run's authoritative kind (`resolveRunKind`) instead of
   * falling back to the post-hoc synthesis regex. `null` when the launch card
   * never ran (suppressPreDebateCards / sprintPlanningMode) — the fallback is correct
   * there.
   */
  private _lastIntentKind: IntentKind | null = null;
  private _isContinuation = false;
  private _questionResolvers = new Map<string, (answer: string) => void>();
  private _preflightResolvers = new Map<string, (approved: boolean) => void>();
  private _bufferedQuestionAnswers = new Map<string, string>();
  private _bufferedPreflightApprovals = new Map<string, boolean>();
  /**
   * U1 — questionIds answered WITH their question text, i.e. via the
   * interactive UI askcard (only `use-app-logic.tsx`'s answer handler passes
   * `questionText` to {@link respondToQuestion}; headless's
   * `handleCouncilChunk` never does). Consumed exactly once by
   * `wasAnsweredByCard` right after the generator's `await
   * respondToQuestion(id)` resolves, so the council echo sites know the UI
   * already rendered a paired question+answer transcript record and must not
   * echo the answer again.
   *
   * Every KNOWN card-answering site that never echoes (and therefore never
   * calls `wasAnsweredByCard`) actively drains its own questionId right after
   * receiving the answer — see `collectSpecEdit` / the launch-card edit loop
   * in `council/index.ts` and `buildLiveTuiAsk` in `product-loop/gather.ts`.
   * `MAX_CARD_ANSWERED_IDS` below is a defense-in-depth bound, not the primary
   * mechanism: it protects against a FUTURE non-echoing call site that forgets
   * to drain, at the cost of that one entry going stale rather than growing
   * this set unbounded across a long-running process.
   */
  private _cardAnsweredQuestionIds = new Set<string>();
  /**
   * questionIds whose waiter has GIVEN UP (timeout, abort, or the run
   * ending) before an answer arrived — see `withdrawQuestion`. Once a
   * questionId lands here, a LATE `respondToQuestion` call for it is
   * reported as stale (logged, not applied) instead of either resolving a
   * dangling promise nobody is listening to (the session 697419024ec8 defect:
   * an answer that arrived 46 minutes after the gate timed out vanished with
   * no trace) or silently buffering into `_bufferedQuestionAnswers` forever.
   * Bounded the same way as `_cardAnsweredQuestionIds` — see
   * `MAX_WITHDRAWN_QUESTION_IDS`.
   */
  private _withdrawnQuestionIds = new Map<string, { reason: string; at: number }>();
  /** One-shot watchdog-pause releasers for cards currently awaiting a human. */
  private _pauseReleasers = new Set<() => void>();
  /** Council telemetry — counts API calls and tracks debate start time. */
  public stats: { calls: number; startMs: number } = { calls: 0, startMs: 0 };

  constructor(private deps: CouncilManagerDeps) {}

  // ---- State accessors (replace direct field reads from Agent inline sites) ----
  get lastSynthesis(): string | null {
    return this._lastSynthesis;
  }
  setLastSynthesis(v: string | null): void {
    this._lastSynthesis = v;
  }
  get lastPostDebateAction(): string | null {
    return this._lastPostDebateAction;
  }
  setLastPostDebateAction(v: string | null): void {
    this._lastPostDebateAction = v;
  }
  get lastIntentKind(): IntentKind | null {
    return this._lastIntentKind;
  }
  setLastIntentKind(v: IntentKind | null): void {
    this._lastIntentKind = v;
  }
  get isContinuation(): boolean {
    return this._isContinuation;
  }
  setContinuation(v: boolean): void {
    this._isContinuation = v;
  }
  resetStats(startMs?: number): void {
    this.stats = { calls: 0, startMs: startMs ?? 0 };
  }

  // ---- Public responder API (delegated from Agent.respondToCouncilQuestion etc) ----
  respondToQuestion(questionId: string, answer: string, questionText?: string): RespondToQuestionResult {
    if (process.env.MUONROI_DEBUG_LEADER === "1") {
      process.stderr.write(
        `[responder] respondToCouncilQuestion: ${JSON.stringify({
          questionId,
          answerPreview: answer.slice(0, 40),
          hadResolver: this._questionResolvers.has(questionId),
          pendingResolverCount: this._questionResolvers.size,
        })}\n`,
      );
    }
    // Stale-answer check FIRST, before anything else touches state: a
    // withdrawn questionId must never mark `_cardAnsweredQuestionIds`, never
    // resolve a resolver (there is none left — `withdrawQuestion` removed
    // it), and never fall into the headless-buffer branch. See the JSDoc on
    // `_withdrawnQuestionIds`.
    const withdrawn = this._withdrawnQuestionIds.get(questionId);
    if (withdrawn) {
      logger.warn("orchestrator", "[council-manager] stale council answer — question no longer awaited", {
        questionId,
        withdrawnReason: withdrawn.reason,
        withdrawnAgoMs: Date.now() - withdrawn.at,
        answerPreview: answer.slice(0, 80),
      });
      return { applied: false, stale: true, staleReason: withdrawn.reason };
    }
    // U1 — record BEFORE resolving/buffering so `wasAnsweredByCard` sees it
    // regardless of which branch below fires. Only the interactive UI card
    // passes `questionText` (see the JSDoc on `_cardAnsweredQuestionIds`).
    if (questionText) {
      // Defense-in-depth bound (see the JSDoc on `_cardAnsweredQuestionIds`):
      // evict the OLDEST entry (Set iteration order = insertion order) before
      // adding, so a call site that forgets to drain cannot grow this set
      // unbounded across a long-running process.
      if (this._cardAnsweredQuestionIds.size >= MAX_CARD_ANSWERED_IDS) {
        const oldest = this._cardAnsweredQuestionIds.values().next().value;
        if (oldest !== undefined) this._cardAnsweredQuestionIds.delete(oldest);
      }
      this._cardAnsweredQuestionIds.add(questionId);
    }
    const resolver = this._questionResolvers.get(questionId);
    if (resolver) {
      resolver(answer);
      this._questionResolvers.delete(questionId);
      if (questionText) {
        import("../workflow/phase-sync.js")
          .then(({ appendClarificationToContext }) => {
            const cwd = this.deps.getBash().getCwd();
            appendClarificationToContext(cwd, questionText, answer);
          })
          .catch(() => {});
      }
      return { applied: true, stale: false };
    }
    // Headless auto-answer: response arrived before the generator registered
    // its resolver. Buffer it; `createQuestionResponder` will drain it.
    this._bufferedQuestionAnswers.set(questionId, answer);
    return { applied: false, stale: false };
  }

  /**
   * U1 — consume-on-read: true iff `questionId`'s answer was passed with its
   * question text (i.e. answered via the interactive UI card). Deletes the
   * entry so a stale flag can never leak into a LATER, unrelated question that
   * happens to reuse an id (ids are `crypto.randomUUID()`, so reuse is not
   * expected in practice, but consuming keeps this correct either way).
   */
  private wasAnsweredByCard(questionId: string): boolean {
    return this._cardAnsweredQuestionIds.delete(questionId);
  }

  /**
   * Test-only. Asserts the U1 leak-prevention contract: every card-answered
   * questionId is eventually consumed (by an echo site or an explicit drain)
   * or evicted by the `MAX_CARD_ANSWERED_IDS` bound — this set must not grow
   * unbounded across a run. See `_cardAnsweredQuestionIds`'s JSDoc.
   */
  _cardAnsweredCountForTests(): number {
    return this._cardAnsweredQuestionIds.size;
  }

  /**
   * A waiter gave up on `questionId` before an answer arrived — deadline
   * elapsed, the run aborted, or an error tore the turn down. Removes any
   * resolver still registered (so a LATE answer can no longer silently
   * resolve a promise nobody is listening to any more) and records the
   * withdrawal so `respondToQuestion` reports that late answer as stale
   * instead of swallowing it. See the JSDoc on `_withdrawnQuestionIds`.
   *
   * Does NOT release the interactive-pause watchdog hold — that is handled
   * uniformly by `releasePendingWaits()` in the council run's `finally`
   * (orchestrator.ts), which fires once the whole turn ends, not per-card.
   */
  withdrawQuestion(questionId: string, reason: string): void {
    this._questionResolvers.delete(questionId);
    if (this._withdrawnQuestionIds.size >= MAX_WITHDRAWN_QUESTION_IDS) {
      const oldestKey = this._withdrawnQuestionIds.keys().next().value;
      if (oldestKey !== undefined) this._withdrawnQuestionIds.delete(oldestKey);
    }
    this._withdrawnQuestionIds.set(questionId, { reason, at: Date.now() });
  }

  /** Test-only. Asserts `_withdrawnQuestionIds` obeys its bound. */
  _withdrawnCountForTests(): number {
    return this._withdrawnQuestionIds.size;
  }

  respondToPreflight(preflightId: string, approved: boolean): void {
    const resolver = this._preflightResolvers.get(preflightId);
    if (resolver) {
      resolver(approved);
      this._preflightResolvers.delete(preflightId);
    } else {
      this._bufferedPreflightApprovals.set(preflightId, approved);
    }
  }

  createQuestionResponder(signal?: AbortSignal): QuestionResponder {
    const responder: QuestionResponder = (questionId: string) =>
      new Promise<string>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        const buffered = this._bufferedQuestionAnswers.get(questionId);
        if (buffered !== undefined) {
          if (process.env.MUONROI_DEBUG_LEADER === "1") {
            process.stderr.write(
              `[responder] drain-buffered: ${JSON.stringify({ questionId, bufferedSize: this._bufferedQuestionAnswers.size })}\n`,
            );
          }
          this._bufferedQuestionAnswers.delete(questionId);
          resolve(buffered);
          return;
        }
        if (process.env.MUONROI_DEBUG_LEADER === "1") {
          process.stderr.write(
            `[responder] register-resolver: ${JSON.stringify({ questionId, totalResolvers: this._questionResolvers.size + 1 })}\n`,
          );
        }
        // A parked card blocks the turn on a HUMAN, and no chunks flow while
        // they read it — so both watchdogs must be held open (see
        // interactive-pause.ts). Without this the 120s turn-idle watchdog counts
        // reading time as "no output" and kills a turn that is not hung: session
        // d22397a9e47d had askcard_open 10:24:19.284 → error/watchdog
        // 10:26:19.275 = 119.991s, discarding ~20.5 min of council work because
        // the killed turn never reached appendMessages. Only the `ask_user` TOOL
        // path was bracketed; every council card was not.
        const release = this.holdWatchdogOpen();
        const abort = () => {
          this.withdrawQuestion(questionId, "turn cancelled");
          release();
          reject(signal?.reason);
        };
        signal?.addEventListener("abort", abort, { once: true });
        this._questionResolvers.set(questionId, (answer) => {
          signal?.removeEventListener("abort", abort);
          release();
          resolve(answer);
        });
      });
    // U1 — side-channel so the echo sites can tell (right after `await`) that
    // this questionId was answered via the interactive card. See the JSDoc on
    // `QuestionResponder.wasAnsweredByCard` in council/types.ts.
    responder.wasAnsweredByCard = (questionId: string) => this.wasAnsweredByCard(questionId);
    // Withdrawal — see the JSDoc on `QuestionResponder.withdraw` in
    // council/types.ts and `withdrawQuestion` above.
    responder.withdraw = (questionId: string, reason: string) => this.withdrawQuestion(questionId, reason);
    return responder;
  }

  createPreflightResponder(): (preflightId: string) => Promise<boolean> {
    return (preflightId: string) =>
      new Promise<boolean>((resolve) => {
        const buffered = this._bufferedPreflightApprovals.get(preflightId);
        if (buffered !== undefined) {
          this._bufferedPreflightApprovals.delete(preflightId);
          resolve(buffered);
          return;
        }
        // Same human-wait bracket as createQuestionResponder above.
        const release = this.holdWatchdogOpen();
        this._preflightResolvers.set(preflightId, (approved) => {
          release();
          resolve(approved);
        });
      });
  }

  /**
   * Bracket a blocking human wait: suppress both watchdogs now, and hand back a
   * one-shot releaser. Registered in {@link _pauseReleasers} so an ABANDONED
   * card (turn aborted, generator unwound by the watchdog) can still be released
   * by {@link releasePendingWaits} — an abandoned card never resolves, and a
   * leaked pauseDepth would suppress the turn watchdog for the whole process.
   */
  private holdWatchdogOpen(): () => void {
    beginInteractivePause();
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this._pauseReleasers.delete(release);
      endInteractivePause();
    };
    this._pauseReleasers.add(release);
    return release;
  }

  /**
   * Release every outstanding human-wait pause. Call from the council run's
   * `finally` so a turn that was aborted mid-card cannot leave the watchdog
   * permanently suppressed. Idempotent.
   */
  releasePendingWaits(): void {
    for (const release of [...this._pauseReleasers]) release();
    this._pauseReleasers.clear();
  }

  // ---- Council sub-call helpers ----

  /**
   * Generate a single text completion using the model's runtime — used by
   * round/synthesis/conv-check phases. Increments stats.calls.
   */
  async generate(modelId: string, system: string, prompt: string, maxTokens = 2048): Promise<string> {
    const providerId = detectProviderForModel(modelId);
    await ensureCouncilProvider(providerId);
    const runtime = resolveModelRuntime(modelId);
    const { text } = await generateTextStreamed({
      model: runtime.model,
      system,
      prompt,
      // `maxTokens` is a VISIBLE-output budget. On a reasoning model the
      // provider's max_tokens is shared with the thinking block, so a literal
      // sized for the answer alone is spent before any answer is emitted (see
      // resolveMaxOutputTokens). Callers below pass 2048 / 1024 / 256.
      ...resolveMaxOutputTokensParam(runtime, maxTokens),
      ...resolveTemperatureParam(runtime, 0.7),
      ...(runtime.providerOptions ? { providerOptions: runtime.providerOptions } : {}),
    });
    this.stats.calls++;
    return text;
  }

  /**
   * Research phase: runs a model with tools (bash, grep, read_file, search_web)
   * to gather real data about the topic before discussion. Returns a structured
   * research findings string. Errors are caught and rendered as a fallback report.
   */
  async research(modelId: string, topic: string, conversationContext: string, signal?: AbortSignal): Promise<string> {
    const providerId = detectProviderForModel(modelId);
    await ensureCouncilProvider(providerId);
    const runtime = resolveModelRuntime(modelId);

    // Build tool set with bash, grep, read_file for codebase research
    const researchTools = createBuiltinTools(this.deps.getBash(), this.deps.getMode(), {
      // research phase intentionally has no runTask/runDelegation handlers
      sessionId: this.deps.getSessionId() ?? undefined,
    });

    const systemPrompt =
      `You are a research specialist. Your job is to gather FACTS about the topic below.\n\n` +
      `## Instructions\n` +
      `- Use available tools (bash, read_file, grep) to investigate the codebase and find relevant files, code, or configurations\n` +
      `- Search for existing patterns, implementations, or decisions related to the topic\n` +
      `- Report EXACT findings: file paths, function names, error messages, code snippets\n` +
      `- Do NOT make assumptions or speculate — only report what you find\n` +
      `- If you can't find anything relevant, say so explicitly\n\n` +
      `## Output Format\n` +
      `After your investigation, produce a research report with:\n` +
      `## Research Findings\n` +
      `- [fact 1 with source]\n` +
      `- [fact 2 with source]\n\n` +
      `## Key Evidence\n` +
      `- [code snippets or file paths that are most relevant]\n\n` +
      `## Gaps\n` +
      `- [what we don't know yet or couldn't verify]\n`;

    const userPrompt = conversationContext
      ? `## Context\n${conversationContext}\n\n---\n\n## Research Topic\n${topic}\n\nInvestigate the codebase and report your findings.`
      : `## Research Topic\n${topic}\n\nInvestigate the codebase and report your findings.`;

    try {
      const { text } = await generateTextStreamed({
        model: runtime.model,
        system: systemPrompt,
        prompt: userPrompt,
        tools: researchTools,
        // No step count inside `/ideal` (user decision: no limits); stop instead
        // when steps only repeat earlier calls with the same results.
        stopWhen: isIdealRunUnlimited() ? createNoProgressStopWhen() : stepCountIs(10),
        ...resolveMaxOutputTokensParam(runtime, 4096),
        ...resolveTemperatureParam(runtime, 0.3),
        ...(runtime.providerOptions ? { providerOptions: runtime.providerOptions } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      });
      this.stats.calls++;
      return text;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return `## Research Findings\n[Research failed: ${errMsg}]\n\n## Gaps\n- Could not complete research due to error`;
    }
  }

  buildDiscussPrompt(
    phase: "open" | "respond" | "followup" | "convergence-check",
    ctx: {
      speakerRole: string;
      partnerRole: string;
      topic: string;
      speakerPosition?: string;
      partnerPosition?: string;
      exchangeHistory?: string;
      round?: number;
      conversationContext?: string;
      runningSummary?: string;
    },
  ): { system: string; prompt: string } {
    switch (phase) {
      case "open":
        return {
          system:
            `You are a ${ctx.speakerRole} specialist. You are entering a discussion with a ${ctx.partnerRole} specialist about a technical topic.\n\n` +
            (ctx.conversationContext
              ? `## Conversation Context (before this discussion)\n${ctx.conversationContext}\n\n---\n\n`
              : "") +
            `Share your analysis naturally — explain your reasoning, the trade-offs you see, and what concerns you.\n` +
            `End by asking the ${ctx.partnerRole} for their perspective on your analysis. What do they see differently?`,
          prompt: `Topic for discussion:\n${ctx.topic}`,
        };

      case "respond":
        return {
          system:
            `You are a ${ctx.speakerRole} specialist in a discussion with a ${ctx.partnerRole} specialist.\n\n` +
            `A colleague shared their analysis below. Give your honest take:\n` +
            `- Where you agree, say so briefly and build on it\n` +
            `- Where you disagree, explain why with your own reasoning — not to attack, but to offer a different lens\n` +
            `- Share what you think they might be missing from your ${ctx.speakerRole} perspective\n\n` +
            `End with a question back to them: based on your analysis, what's their view? Do they agree, or do they see it differently?`,
          prompt:
            `Their analysis (${ctx.partnerRole}):\n${ctx.partnerPosition}\n\n` +
            `Your own analysis for context:\n${ctx.speakerPosition}`,
        };

      case "followup":
        return {
          system:
            `You are a ${ctx.speakerRole} specialist continuing a discussion (round ${ctx.round}) with a ${ctx.partnerRole} specialist.\n\n` +
            (ctx.runningSummary
              ? `## Discussion State So Far\n${ctx.runningSummary}\n\n` +
                `Focus on UNRESOLVED points only. Do not repeat agreed positions.\n\n`
              : "") +
            `Read their latest response and the exchange so far. Then:\n` +
            `- If they raised valid points, acknowledge them and update your thinking\n` +
            `- If you still disagree on something, explain why — bring new evidence or a different angle, not the same argument again\n` +
            `- If you've changed your mind on something, say so explicitly\n\n` +
            `Be concise. End with: do you agree with where we've landed? Or is there something we're still seeing differently?`,
          prompt:
            `Discussion so far:\n${ctx.exchangeHistory}\n\n` +
            `Their latest response (${ctx.partnerRole}):\n${ctx.partnerPosition}`,
        };

      case "convergence-check":
        return {
          system:
            `Analyze this discussion between a ${ctx.speakerRole} and a ${ctx.partnerRole}. ` +
            `Respond with ONLY a JSON object, no other text:\n` +
            `{"converged": true/false, "reason": "one sentence explaining why"}`,
          prompt: `Discussion:\n${ctx.exchangeHistory}`,
        };
    }
  }

  async generateRoundSummary(
    exchangeLogs: Map<string, string[]>,
    topic: string,
    round: number,
    modelId: string,
  ): Promise<string> {
    const allExchanges = [...exchangeLogs.values()].flat().slice(-6).join("\n\n");
    return this.generate(
      modelId,
      "Summarize this discussion in 3-5 bullet points. Focus on:\n" +
        "1. Points where participants AGREE\n" +
        "2. Points still in DISPUTE (with each side's core argument)\n" +
        "3. New EVIDENCE or perspectives raised this round\n" +
        "Be concise — one line per bullet. No preamble.",
      `Round ${round} discussion on: ${topic}\n\n${allExchanges}`,
      512,
    );
  }

  /**
   * Build conversation context for council discussion from current session messages.
   * Extracts: compaction summary, recent conversation (user + analytical assistant),
   * key decisions/outcomes/plans.
   * Limited to ~8000 tokens (~32K chars) to balance depth vs cost.
   */
  buildContext(): string {
    const messages = this.deps.getMessages();
    const parts: string[] = [];

    // 1. Compaction summary (first message if it's a summary)
    if (messages.length > 0) {
      const first = messages[0];
      if (isCompactionSummaryMessage(first)) {
        const summary = getCompactionSummaryText(first);
        if (summary) {
          parts.push(`## Session Context (from compaction summary)\n${summary}`);
        }
      }
    }

    // 2. Recent conversation turns — user + analytical assistant messages.
    //    Previously only captured user messages, losing assistant analysis,
    //    code changes, and decisions made during the session.
    const conversationTurns: string[] = [];
    for (let i = messages.length - 1; i >= 0 && conversationTurns.length < 8; i--) {
      const msg = messages[i];
      if (msg.role === "user") {
        const text = typeof msg.content === "string" ? msg.content : extractUserContent(msg.content);
        if (text.trim()) {
          conversationTurns.unshift(`[User] ${text.slice(0, 3000).trim()}`);
        }
      } else if (msg.role === "assistant") {
        const text = typeof msg.content === "string" ? msg.content : extractUserContent(msg.content);
        // Only include analytical assistant turns (≥80 chars of text — excludes pure tool-call results)
        if (text.trim().length >= 80) {
          conversationTurns.unshift(`[Assistant] ${text.slice(0, 1500).trim()}`);
        }
      }
    }
    if (conversationTurns.length > 0) {
      parts.push(`## Recent Conversation\n${conversationTurns.join("\n\n")}`);
    }

    // 3. Key decisions from system messages (task outcomes, council results, plans, etc.)
    const decisionMsgs: string[] = [];
    for (const msg of messages) {
      if (msg.role !== "system" || typeof msg.content !== "string") continue;
      const c = msg.content;
      if (
        c.includes("[Council Memory]") ||
        c.includes("[Council Decision]") ||
        c.includes("[Council Action Items]") ||
        c.includes("[Council Plan Update]") ||
        c.includes("[Decision]") ||
        c.includes("[Task Completed]") ||
        c.includes("[NEEDS HUMAN REVIEW]")
      ) {
        decisionMsgs.push(c);
      }
    }
    if (decisionMsgs.length > 0) {
      parts.push(`## Key Decisions\n${decisionMsgs.slice(-4).join("\n\n")}`);
    }

    const combined = parts.join("\n\n---\n\n");
    // ~8K token budget (char/4 ≈ token count; cap raised from original 12K chars)
    if (combined.length > 32000) {
      return `${combined.slice(0, 32000)}\n\n[... context truncated to fit token budget]`;
    }
    return combined;
  }

  parseOutcome(synthesisText: string, _topic: string): CouncilOutcome | null {
    try {
      const jsonMatch = synthesisText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return null;
      const parsed = JSON.parse(jsonMatch[0]) as Partial<CouncilOutcome>;
      if (!parsed.type || !parsed.summary) return null;
      return {
        type: parsed.type,
        summary: parsed.summary,
        agreed: parsed.agreed ?? [],
        tradeoffs: parsed.tradeoffs ?? [],
        recommendation: parsed.recommendation ?? "",
        actionItems: parsed.actionItems,
        planUpdate: parsed.planUpdate,
        resolvedQuestion: parsed.resolvedQuestion,
      };
    } catch {
      return null;
    }
  }

  async *executeOutcome(outcome: CouncilOutcome, topic: string): AsyncGenerator<StreamChunk, void, unknown> {
    const sessionId = this.deps.getSessionId();
    switch (outcome.type) {
      case "decision":
        if (sessionId) {
          try {
            appendSystemMessage(
              sessionId,
              `[Council Decision]\nTopic: ${topic}\n${outcome.summary}\nAgreed: ${outcome.agreed.join("; ")}\nRecommendation: ${outcome.recommendation}`,
            );
          } catch {
            /* non-critical */
          }
        }
        yield { type: "content", content: `\n> Decision recorded.\n` };
        break;

      case "action_items":
        if (outcome.actionItems?.length) {
          const itemsText = outcome.actionItems.map((item, i) => `${i + 1}. ${item}`).join("\n");
          yield { type: "content", content: `\n### Action Items\n${itemsText}\n` };
          if (sessionId) {
            try {
              appendSystemMessage(sessionId, `[Council Action Items]\nTopic: ${topic}\n${itemsText}`);
            } catch {
              /* non-critical */
            }
          }
        }
        break;

      case "plan_update":
        if (outcome.planUpdate) {
          try {
            const { ensureFlowDir } = await import("../flow/scaffold.js");
            const { getActiveRunId, updateRunFile } = await import("../flow/run-manager.js");
            const { readArtifact } = await import("../flow/artifact-io.js");
            const nodePath = await import("node:path");
            const flowDir = await ensureFlowDir(this.deps.getBash().getCwd());
            const runId = await getActiveRunId(flowDir);
            if (runId) {
              const currentPlan = await readArtifact(nodePath.join(flowDir, "runs", runId), "roadmap.md");
              if (currentPlan) {
                currentPlan.sections.set("Council Update", outcome.planUpdate);
                await updateRunFile(flowDir, runId, "roadmap.md", currentPlan);
                yield { type: "content", content: `\n> Plan updated with council recommendations.\n` };
              }
            }
          } catch {
            /* flow dir may not exist — non-critical */
          }
          if (sessionId) {
            try {
              appendSystemMessage(sessionId, `[Council Plan Update]\nTopic: ${topic}\n${outcome.planUpdate}`);
            } catch {
              /* non-critical */
            }
          }
        }
        break;

      case "resolve_question":
        if (outcome.resolvedQuestion) {
          yield { type: "content", content: `\n> Question resolved: ${outcome.resolvedQuestion.question}\n` };
          if (sessionId) {
            try {
              appendSystemMessage(
                sessionId,
                `[Council Resolution]\nQ: ${outcome.resolvedQuestion.question}\nA: ${outcome.resolvedQuestion.answer}`,
              );
            } catch {
              /* non-critical */
            }
          }
        }
        break;
    }
  }

  hasMultiProviderConfig(roleModels: Partial<Record<ModelRole, string>>): boolean {
    const providers = new Set<string>();
    for (const modelId of Object.values(roleModels)) {
      if (modelId) providers.add(detectProviderForModel(modelId));
    }
    return providers.size >= 2;
  }

  /**
   * When the session's default provider is disabled, find the first
   * non-disabled provider with a reachable key and return its model.
   * Falls back to the session model if no alternative is available.
   */
  async resolveNonDisabledFallback(): Promise<{ modelId: string }> {
    const fallbackProviders: readonly ProviderId[] = ALL_PROVIDER_IDS;
    for (const p of fallbackProviders) {
      if (!isProviderDisabled(p)) {
        const key = await loadKeyForProvider(p).catch(() => null);
        if (key) {
          const m = getRoutedModelByTier("balanced", p);
          // Guard: getModelByTier may return a model from a different provider
          // when the preferred provider has no model for the requested tier.
          if (m && m.provider === p) return { modelId: m.id };
          const models = getTextModelsForProvider(p);
          if (models.length > 0) return { modelId: models[0].id };
        }
      }
    }
    // All fallback providers also disabled or unreachable — keep session model
    return { modelId: this.deps.getModelId() };
  }

  async resolveSameProviderCandidates(
    providerId: ProviderId,
    roles: ModelRole[],
  ): Promise<Array<{ role: ModelRole; model: string }>> {
    const canReach = await loadKeyForProvider(providerId)
      .then(() => true)
      .catch(() => false);
    if (!canReach) return [];

    const providerModels = getTextModelsForProvider(providerId);
    if (providerModels.length === 0) {
      return roles.map((role) => ({ role, model: this.deps.getModelId() }));
    }

    const tierPreference: Record<string, Array<"fast" | "balanced" | "premium">> = {
      implement: ["balanced", "premium", "fast"],
      verify: ["premium", "balanced", "fast"],
      research: ["fast", "balanced", "premium"],
    };

    const usedModels = new Set<string>();
    const candidates: Array<{ role: ModelRole; model: string }> = [];

    for (const role of roles) {
      const prefs = tierPreference[role] ?? ["balanced", "fast", "premium"];
      let picked = providerModels.find((m) => prefs.some((t) => m.tier === t) && !usedModels.has(m.id));
      if (!picked) picked = providerModels.find((m) => !usedModels.has(m.id));
      if (!picked) picked = providerModels[0];

      candidates.push({ role, model: picked.id });
      usedModels.add(picked.id);
    }

    return candidates;
  }

  // ---- Color helpers (re-exposed so orchestrator inline sites can stay tight) ----
  static readonly ROLE_COLORS = COUNCIL_ROLE_COLORS;
  static readonly COLOR_BG = COUNCIL_COLOR_BG;
  static readonly COLOR_RESET = COUNCIL_COLOR_RESET;
}

/**
 * Internal: register a provider factory using the shared runtime factory, so a
 * council sub-call on a provider the session never built can still resolve.
 * Mirrors `createProvider` in orchestrator.ts to keep council sub-calls
 * decoupled from Agent state.
 */
async function ensureCouncilProvider(providerId: ProviderId): Promise<void> {
  if (hasProviderFactory(providerId)) return;
  let apiKey: string | undefined;
  try {
    apiKey = await loadKeyForProvider(providerId);
  } catch (error) {
    logger.file("debug", "orchestrator", `[council] key lookup for ${providerId}: ${(error as Error).message}`);
    if (!(error instanceof ProviderKeyMissingError)) throw error;
  }
  await createProviderFactoryAsync(providerId, { apiKey });
}
