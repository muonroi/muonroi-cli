/**
 * Context compaction of an Agent (moved from orchestrator.ts, Agent split phase 2):
 * the delegation-ledger carry, compactForContext and the post-turn trigger.
 *
 * The Agent creates one lazily and keeps compactForContext, postTurnCompact,
 * carryDelegationLedgerAfterCompaction and restoreDelegationLedgerIfPending as
 * one-line delegators (tests call and spy them). The state the bodies read stays on
 * the Agent: the private accessors below are late-bound views over the host, so
 * the moved bodies read `this.session`, `this.conversation`, ... exactly as they did,
 * and a test-time swap of an Agent field or a spy on an Agent method is seen here.
 * postTurnCompact and the ledger restore call back through the host
 * (`this.host.compactForContext`, `this.host.carryDelegationLedgerAfterCompaction`)
 * so they still go through the Agent's methods.
 */

import type { ModelMessage } from "ai";
import { recordArtifact } from "../ee/artifact-cache.js";
import { getDefaultEEClient, getLastSurfacedState, updateLastSurfacedState } from "../ee/intercept.js";
import { getTenantId } from "../ee/tenant.js";
import { emitTranscriptToDisk } from "../ee/transcript-emit.js";
import type { executeEventHooks } from "../hooks/index";
import type { PostCompactHookInput, PreCompactHookInput } from "../hooks/types";
import { detectProviderForModel } from "../providers/runtime.js";
import { statusBarStore } from "../state/status-bar-store.js";
import {
  appendCompaction,
  getNextMessageSequence,
  loadRawTranscript,
  logInteraction,
  setLatestCompactionShrink,
} from "../storage/index.js";
import type { BashTool } from "../tools/bash";
import type { SessionInfo, UsageSource } from "../types/index";
import { appendCostLog } from "../usage/cost-log.js";
import { appendDecisionLog } from "../usage/decision-log.js";
import { projectCostUSD } from "../usage/estimator.js";
import { delegationNoticeIdentity } from "../utils/background-jobs.js";
import { logger } from "../utils/logger.js";
import {
  getAutoCompactAbsoluteFloorTokens,
  getAutoCompactMinNewTokens,
  getAutoCompactThresholdPct,
  isAutoCompactAfterTurnEnabled,
} from "../utils/settings";
import type { LegacyProvider } from "./agent-options";
import { getCompactionFocus } from "./compact-request.js";
import {
  buildMechanicalCompactionStub,
  type CompactionSettings,
  type CompactionUsage,
  createCompactionSummaryMessage,
  estimateConversationTokens,
  extractUserContent,
  generateCompactionSummary,
  getBilledCompactionUsage,
  getCompactionSummaryText,
  isCompactionSummaryMessage,
  isCompactionThrash,
  isOriginalRequestMessage,
  POST_TURN_MIN_TOKENS,
  prepareCompaction,
  proposeCompaction,
  reconcileCheckpointSummary,
  retainOriginalUserRequest,
  shouldCompactContext,
} from "./compaction";
import { enforceCompactionBudget, type PersistedShrinkSpec, toSeqRanges } from "./compaction-budget.js";
import { buildCompactionCustomInstructions } from "./compaction-consult.js";
import {
  clearCompactionModelCooldown,
  isCompactionModelCoolingDown,
  markCompactionModelCooldown,
} from "./compaction-model-cooldown.js";
import { markProposerStalled } from "./compaction-stall-notice.js";
import type { ConversationState } from "./conversation-state.js";
import {
  createDelegationLedgerMessage,
  formatDelegationLedger,
  isDelegationLedgerMessage,
} from "./delegation-ledger.js";
import type { DelegationManager } from "./delegations";
import { reinjectTaggedSessionStartAcrossCompaction } from "./message-processor.js";
import type { ExecutionRole } from "./orchestration-policy.js";

export interface CompactionRunnerHost {
  getSession(): SessionInfo | null;
  getConversation(): ConversationState;
  getBash(): BashTool;
  getModelId(): string;
  getPinnedSeqs(): Set<number>;
  getExecutionRole(): ExecutionRole;
  getDelegations(): DelegationManager;
  isDelegationLedgerRestorePending(): boolean;
  setDelegationLedgerRestorePending(pending: boolean): void;
  getCompactedThisTurn(): boolean;
  setCompactedThisTurn(compacted: boolean): void;
  recordUsage(
    usage?: {
      totalTokens?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
    },
    source?: UsageSource,
    model?: string,
    providerOptionsShape?: string | null,
  ): void;
  getPromptCacheSessionId(): string | undefined;
  getCompactionSettings(contextWindow?: number): CompactionSettings;
  fireHook(
    input: Parameters<typeof executeEventHooks>[0],
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof executeEventHooks>>>;
  noteCacheCompaction(): void;
  getContextProtection(): Promise<import("./working-context.js").ContextProtection>;
  compactForContext(
    provider: LegacyProvider,
    system: string,
    contextWindow: number,
    signal: AbortSignal,
    settings?: CompactionSettings,
    force?: boolean,
  ): Promise<boolean>;
  carryDelegationLedgerAfterCompaction(): Promise<void>;
  resolveCompactModel(): string;
}

export class CompactionRunner {
  constructor(private readonly host: CompactionRunnerHost) {}

  /** Compaction statistics tracking count and total tokens saved. */
  private _compactionStats: { count: number; totalSaved: number } = { count: 0, totalSaved: 0 };
  /** Token count immediately after the last successful compaction (or null if none yet this
   *  session). Used by the cross-turn anti-thrash guard in postTurnCompact. */
  private _lastCompactionTokensAfter: number | null = null;

  /** A new session starts with no compaction history (Agent.startNewSession). */
  resetForNewSession(): void {
    this._compactionStats = { count: 0, totalSaved: 0 };
    this._lastCompactionTokensAfter = null;
  }

  getCompactionStats(): { count: number; totalSaved: number } {
    return { ...this._compactionStats };
  }

  private get session(): SessionInfo | null {
    return this.host.getSession();
  }
  private get conversation(): ConversationState {
    return this.host.getConversation();
  }
  private get bash(): BashTool {
    return this.host.getBash();
  }
  private get modelId(): string {
    return this.host.getModelId();
  }
  private get _pinnedSeqs(): Set<number> {
    return this.host.getPinnedSeqs();
  }
  private get executionRole(): ExecutionRole {
    return this.host.getExecutionRole();
  }
  private get delegations(): DelegationManager {
    return this.host.getDelegations();
  }
  private get _delegationLedgerRestorePending(): boolean {
    return this.host.isDelegationLedgerRestorePending();
  }
  private set _delegationLedgerRestorePending(pending: boolean) {
    this.host.setDelegationLedgerRestorePending(pending);
  }
  private get _compactedThisTurn(): boolean {
    return this.host.getCompactedThisTurn();
  }
  private set _compactedThisTurn(compacted: boolean) {
    this.host.setCompactedThisTurn(compacted);
  }
  private recordUsage(...args: Parameters<CompactionRunnerHost["recordUsage"]>): void {
    this.host.recordUsage(...args);
  }
  private getPromptCacheSessionId(): string | undefined {
    return this.host.getPromptCacheSessionId();
  }
  private getCompactionSettings(contextWindow?: number): CompactionSettings {
    return this.host.getCompactionSettings(contextWindow);
  }
  private fireHook(
    ...args: Parameters<CompactionRunnerHost["fireHook"]>
  ): ReturnType<CompactionRunnerHost["fireHook"]> {
    return this.host.fireHook(...args);
  }
  private noteCacheCompaction(): void {
    this.host.noteCacheCompaction();
  }
  private getContextProtection(): ReturnType<CompactionRunnerHost["getContextProtection"]> {
    return this.host.getContextProtection();
  }
  private _resolveCompactModel(): string {
    return this.host.resolveCompactModel();
  }

  /**
   * The live delegation ledger to carry across a compaction, or null when this
   * is not a main session, nothing is live, or the registry cannot be read.
   * Never throws: a ledger fault must not block the compaction it follows.
   */
  private async loadCompactionDelegations(): Promise<Awaited<ReturnType<DelegationManager["ledgerSnapshot"]>>> {
    if (this.executionRole !== "orchestrator" || process.env.MUONROI_BACKGROUND_CHILD === "1") return [];
    try {
      return await this.delegations.ledgerSnapshot();
    } catch (err) {
      logger.warn("orchestrator", "[compaction] delegation ledger snapshot failed; compacting without it", {
        sessionId: this.session?.id,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined,
      });
      return [];
    }
  }

  /**
   * Manual `/compact` replaces history with `[summary]` outside
   * `compactForContext`; this re-attaches the host ledger to that result.
   * Drops any stale ledger and inserts the fresh one right after a leading
   * compaction summary.
   */
  async carryDelegationLedgerAfterCompaction(): Promise<void> {
    const delegations = await this.loadCompactionDelegations();
    const ledger = formatDelegationLedger(delegations);
    const acknowledged = new Set(
      delegations
        .filter((entry) => entry.acknowledged && entry.resultVersion)
        .map((entry) => `${entry.id}:${entry.resultVersion}`),
    );
    const keep = this.conversation
      .view()
      .map(
        (m) =>
          !isDelegationLedgerMessage(m) &&
          !(m.role === "system" && acknowledged.has(delegationNoticeIdentity(m.content) ?? "")),
      );
    const messages = this.conversation.view().filter((_, i) => keep[i]);
    const seqs = this.conversation.seqs().filter((_, i) => keep[i]);
    if (isCompactionSummaryMessage(messages[0]) && this.session) {
      const cwd = this.bash.getCwd();
      const { WorkingContext, retainWorkingContext } = await import("./working-context.js");
      const history = messages.some((message) => message.role === "user" || isOriginalRequestMessage(message))
        ? messages
        : loadRawTranscript(this.session.id);
      const original = retainOriginalUserRequest(history, messages);
      if (original && !messages.includes(original)) {
        messages.splice(1, 0, original);
        seqs.splice(1, 0, null);
      }
      const workingReceipt =
        process.env.MUONROI_PROGRESSIVE_CONTEXT !== "0" ? retainWorkingContext(history, this.session.id, cwd) : null;
      if (workingReceipt && history !== messages) {
        messages.splice(1, 0, workingReceipt);
        seqs.splice(1, 0, null);
      }
      if (workingReceipt || delegations.length) {
        const summary = getCompactionSummaryText(messages[0])!;
        messages[0] = createCompactionSummaryMessage(
          reconcileCheckpointSummary(summary, {
            workingRevision: workingReceipt
              ? new WorkingContext(this.session.id, cwd, history).snapshot().revision
              : undefined,
            hasDelegationLedger: delegations.length > 0,
          }),
        );
      }
    }
    if (ledger) {
      const at = isCompactionSummaryMessage(messages[0]) ? 1 : 0;
      messages.splice(at, 0, createDelegationLedgerMessage(ledger));
      seqs.splice(at, 0, null);
    }
    this.conversation.restore(messages, seqs);
  }

  /**
   * Re-attach a FRESH ledger after main's history was reloaded from storage
   * (`--session` resume / picker relaunch, or the parent reload after a helper
   * sub-session). The 0ce416b0 ledger is message-region only and never
   * persisted, so without this a resumed orchestrator saw no live workers until
   * its next compaction — the exact blind spot that caused the duplicate
   * dispatch in session 4edc02516a92. Same placement and stale-replacement as
   * the compaction carry; regenerated from the registry, never a stored copy.
   * One-shot: the flag is cleared before the await so a concurrent idle-tick
   * and turn start cannot both insert (and the carry is idempotent anyway).
   */
  async restoreDelegationLedgerIfPending(): Promise<void> {
    if (!this._delegationLedgerRestorePending) return;
    this._delegationLedgerRestorePending = false;
    if (this.executionRole !== "orchestrator" || process.env.MUONROI_BACKGROUND_CHILD === "1") return;
    await this.host.carryDelegationLedgerAfterCompaction();
  }

  async compactForContext(
    provider: LegacyProvider,
    system: string,
    contextWindow: number,
    signal: AbortSignal,
    settings = this.getCompactionSettings(contextWindow),
    force = false,
  ): Promise<boolean> {
    if (!this.session) return false;

    const { WorkingContext, WORKING_CONTEXT_TAG, retainWorkingContext } = await import("./working-context.js");
    const isWorkingContextReceiptMessage = (m: ModelMessage): boolean =>
      m.role === "system" && typeof m.content === "string" && m.content.startsWith(`${WORKING_CONTEXT_TAG}\n`);
    const working = new WorkingContext(this.session.id, this.bash.getCwd(), this.conversation.view());
    try {
      working.setProtection(await this.getContextProtection());
    } catch (err) {
      logger.file("warn", "orchestrator", "Compaction pruning protections unavailable", { error: String(err) });
      working.setProtection({ unavailable: true });
    }
    // The protection lookup above awaited: read the conversation as it is now.
    working.setSource(this.conversation.view());
    const pruningEnabled = process.env.MUONROI_PROGRESSIVE_CONTEXT !== "0" && working.active();
    const projectedHistory = pruningEnabled ? working.project(this.conversation.view()) : this.conversation.view();
    const workingReceipt =
      process.env.MUONROI_PROGRESSIVE_CONTEXT !== "0"
        ? retainWorkingContext(this.conversation.view(), this.session.id, this.bash.getCwd())
        : null;
    const sourceMessages = workingReceipt ? [workingReceipt, ...projectedHistory] : projectedHistory;
    // A final prepared request also includes tool schemas and output reserve.
    // Its explicit overflow retry must not be vetoed by this history-only check.
    if (
      (pruningEnabled || contextWindow > 200_000) &&
      !force &&
      !shouldCompactContext(estimateConversationTokens(system, sourceMessages), contextWindow, settings)
    ) {
      const measurements = working.measurements();
      if (measurements.contextPrunedChars > 0)
        logInteraction(this.session.id, "compaction", {
          eventSubtype: "context_pruning",
          data: { ...measurements, mode: "working-set", canonicalHistoryUnchanged: true, summaryCalls: 0 },
        });
      return measurements.contextPrunedChars > 0;
    }

    // Phase 1: ask the compaction proposer model whether to compact and what to keep/drop.
    // Only compact if the model says yes. On error/skip, fall back to heuristic.
    const compactModelId = this._resolveCompactModel();
    const proposal = await proposeCompaction(compactModelId, sourceMessages, signal, this.getPromptCacheSessionId());

    if (proposal !== null) {
      // Model decided — compact only if model says shouldCompact
      if (force) {
        // force always proceeds; the proposer's actions still guide what to keep/drop
      } else if (!proposal.shouldCompact) {
        return false;
      }
    } else {
      // Proposer unavailable — fall back to heuristic token-threshold check
      if (
        !force &&
        !shouldCompactContext(estimateConversationTokens(system, this.conversation.view()), contextWindow, settings)
      ) {
        return false;
      }
    }

    const delegationEntries = await this.loadCompactionDelegations();
    const acknowledged = new Set(
      delegationEntries
        .filter((entry) => entry.acknowledged && entry.resultVersion)
        .map((entry) => `${entry.id}:${entry.resultVersion}`),
    );
    const keepCheckpointInput = (message: ModelMessage) =>
      !isOriginalRequestMessage(message) &&
      !(message.role === "system" && acknowledged.has(delegationNoticeIdentity(message.content) ?? ""));
    const compactableMessages = sourceMessages.filter(keepCheckpointInput);
    const preparation = prepareCompaction(compactableMessages, system, settings);
    if (!preparation) {
      logger.file("info", "orchestrator", "[compaction] nothing older than the kept tail to summarize", {
        // Key names avoid "token": the file logger redacts any key matching it.
        messages: sourceMessages.length,
        historyEst: estimateConversationTokens("", sourceMessages),
        keepRecentEst: settings.keepRecentTokens,
        force,
      });
      return false;
    }
    // The contiguous suffix the cut point chose — anything kept beyond it is
    // kept only by a protection, and is what enforceCompactionBudget shrinks first.
    const verbatimTail = new Set<ModelMessage>(preparation.keptMessages);
    if (pruningEnabled) {
      const protectedEvidence = working.retainedMessages(sourceMessages);
      const kept = new Set([...preparation.keptMessages, ...protectedEvidence]);
      preparation.messagesToSummarize = preparation.messagesToSummarize.filter((m) => !protectedEvidence.has(m));
      preparation.turnPrefixMessages = preparation.turnPrefixMessages.filter((m) => !protectedEvidence.has(m));
      preparation.keptMessages = compactableMessages.filter((m) => kept.has(m));
    }
    // A ledger from an earlier compaction is a stale registry snapshot: never
    // feed it to the summarizer (it would launder old job state into the new
    // summary) and never keep it — a fresh one is re-emitted below.
    preparation.messagesToSummarize = preparation.messagesToSummarize.filter((m) => !isDelegationLedgerMessage(m));
    preparation.turnPrefixMessages = preparation.turnPrefixMessages.filter((m) => !isDelegationLedgerMessage(m));
    preparation.keptMessages = preparation.keptMessages.filter((m) => !isDelegationLedgerMessage(m));
    // Same for working-set receipts: only the newest (`workingReceipt`, re-inserted
    // below) is authoritative. Session c2fda568be6b carried 41 stale receipts
    // (117,528 tokens) because each compaction added one and none was dropped.
    if (workingReceipt) {
      preparation.keptMessages = preparation.keptMessages.filter(
        (m) => m === workingReceipt || !isWorkingContextReceiptMessage(m),
      );
    }
    if (workingReceipt || delegationEntries.length) {
      const ledger = {
        workingRevision: workingReceipt ? working.snapshot().revision : undefined,
        hasDelegationLedger: delegationEntries.length > 0,
      };
      preparation.checkpointLedger = ledger;
      if (preparation.previousSummary)
        preparation.previousSummary = reconcileCheckpointSummary(preparation.previousSummary, ledger);
    }
    const originalRequest = retainOriginalUserRequest(this.conversation.view(), preparation.keptMessages);

    const trigger = force ? "manual" : "auto";

    // Fire-and-forget: notify EE of stale suggestions before compaction
    const { surfacedIds, timestamp } = getLastSurfacedState();
    if (surfacedIds.length > 0) {
      getDefaultEEClient()
        .promptStale({
          state: { surfacedIds, timestamp },
          nextPromptMeta: { trigger: "auto-compact", cwd: this.bash.getCwd(), tenantId: getTenantId() },
        })
        .catch((err: unknown) => {
          // Fire-and-forget: a stale-suggestion notice must not block compaction.
          logger.debug("orchestrator", "[compactForContext] EE promptStale failed", {
            sessionId: this.session?.id,
            error: (err as Error)?.message,
          });
        });
    }

    // Emit pre-compact transcript snapshot so lessons survive the rewrite.
    try {
      emitTranscriptToDisk(this.conversation.view(), this.session?.id ?? null, "cli-compact", this.bash.getCwd());
    } catch (err) {
      // Fail-open: the snapshot is for lesson extraction; compaction proceeds without it.
      logger.warn("orchestrator", "[compactForContext] pre-compact transcript snapshot failed", {
        sessionId: this.session?.id,
        error: (err as Error)?.message,
      });
    }

    const preCompactInput: PreCompactHookInput = {
      hook_event_name: "PreCompact",
      trigger,
      session_id: this.session?.id,
      cwd: this.bash.getCwd(),
    };
    await this.fireHook(preCompactInput, signal).catch((err: unknown) => {
      logger.warn("orchestrator", "[compactForContext] PreCompact hook failed", {
        sessionId: this.session?.id,
        error: (err as Error)?.message,
      });
    });

    const keptSeqs = preparation.keptMessages.map((m) => this.conversation.seqAt(this.conversation.indexOf(m)));
    const firstKeptSeq = keptSeqs.find((seq): seq is number => seq !== null) ?? getNextMessageSequence(this.session.id);
    const compactStartedAt = Date.now();
    const isSubSession = await (async () => {
      try {
        if (!this.session) return false;
        const { getDatabase } = await import("../storage/db.js");
        const db = getDatabase();
        const row = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?").get(this.session.id) as
          | { parent_session_id: string | null }
          | undefined;
        return !!row?.parent_session_id;
      } catch (err) {
        // Unknown parentage is treated as a top-level session.
        logger.warn("orchestrator", "[compactForContext] sub-session lookup failed; treating as top-level", {
          sessionId: this.session?.id,
          error: (err as Error)?.message,
        });
        return false;
      }
    })();

    // C2 — the summarizing compaction is performed by a DIFFERENT model
    // (`proposeCompaction` / `generateCompactionSummary`) that only sees a
    // serialized transcript; it cannot know which files the working agent still
    // needs open. When the main-context agent HAS said what must survive (the
    // `focus` argument of the `compact` tool), hand that to the summarizer as a
    // hard requirement, MERGED with (never replacing) the sub-session
    // instruction. Measured harm without it: interaction_logs id=6313
    // (session e28336959a62, 2026-09-09T02:30:54.991Z, 61472 -> 24470 tokens),
    // after which the agent re-read the files it was working on.
    let customInstructions: string | undefined;
    try {
      customInstructions = buildCompactionCustomInstructions({ isSubSession, agentFocus: getCompactionFocus() });
    } catch (err) {
      // Fail open — a fault in the consult path must never block a compaction.
      logger.warn("orchestrator", "[compactForContext] agent focus lookup failed", {
        error: (err as Error)?.message,
      });
      customInstructions = buildCompactionCustomInstructions({ isSubSession, agentFocus: null });
    }

    // Round 9 (G11a): `generateCompactionSummary` (via `summarizeConversation`)
    // makes a tool-less auxiliary LLM call — the SAME quirk-prone shape as
    // `proposeCompaction` above (which already treats ANY failure as
    // non-fatal). This call had NO caller-side catch at all: measured live,
    // step-3.5-flash's `ToolCallMarkupLeakError` (the tool-markup guard fires
    // on every tool-less call, not just proposeCompaction's) propagated
    // straight out of this `await`, uncaught, all the way through
    // `compactForContext` and the sub-session's own turn — ending it
    // completely empty ("No assistant messages found to absorb"), raw
    // `<tool_call>` markup left on screen.
    //
    // Round 10 (G8 HIGH A): round 9's fix skipped compaction entirely on ANY
    // failure — safe for one bad turn, but the compact model is resolved
    // DETERMINISTICALLY (same tier lookup every time), so a PERSISTENT quirk
    // (this exact model always leaking markup on this exact session's
    // transcript shape) meant compaction would never succeed again for the
    // rest of that session: unbounded context growth toward a real provider
    // overflow, plus one wasted doomed network call every single turn. Fixed
    // with a bounded retry chain that always eventually succeeds:
    //   1. the compact model (unless already cooling down from a prior
    //      failure this session — see compaction-model-cooldown.ts);
    //   2. ONE retry with the session's OWN main model (`this.modelId`) —
    //      skipped when it IS the compact model already, since retrying the
    //      identical model/prompt would just reproduce the same failure;
    //   3. a deterministic, NO-LLM mechanical stub
    //      (`buildMechanicalCompactionStub`) that always succeeds and always
    //      shrinks the kept window exactly like a real summary would.
    // Whichever model fails is put on a per-session cooldown so a further
    // compaction attempt THIS session does not re-attempt a model already
    // known to be doomed — it goes straight to the next step in the chain.
    let summary: string;
    let compactUsage: CompactionUsage;
    let summaryModelId = compactModelId;
    let usedMechanicalSummary = false;
    const sessionIdForCooldown = this.session.id;

    const tryGenerateSummary = async (modelId: string) => {
      if (isCompactionModelCoolingDown(sessionIdForCooldown, modelId)) {
        throw new Error(`compaction model ${modelId} is cooling down after a recent failure this session`);
      }
      try {
        const result = await generateCompactionSummary(
          modelId,
          preparation,
          customInstructions,
          signal,
          this.getPromptCacheSessionId(),
        );
        // A success resets the backoff: the next failure starts at the base cooldown again.
        clearCompactionModelCooldown(sessionIdForCooldown, modelId);
        return result;
      } catch (err) {
        markCompactionModelCooldown(sessionIdForCooldown, modelId);
        // A summary REJECTED as empty/truncated was still billed (session
        // 4edc02516a92: 15 empty summaries, each at its output cap). Attribute
        // that waste to the model that spent it under the same `compaction`
        // source, so usage_events shows it instead of hiding it behind the
        // fallback that eventually succeeded. Provider throws carry zero.
        const billed = getBilledCompactionUsage(err);
        if (billed.promptTokens > 0 || billed.completionTokens > 0) {
          this.recordUsage(
            {
              inputTokens: billed.promptTokens,
              outputTokens: billed.completionTokens,
              cacheReadTokens: billed.cacheReadTokens,
              cacheCreationTokens: billed.cacheWriteTokens,
            },
            "compaction",
            modelId,
          );
          const failedProvider = detectProviderForModel(modelId);
          appendCostLog({
            ts: compactStartedAt,
            provider: failedProvider,
            model: modelId,
            estimatedUsd: projectCostUSD(failedProvider, modelId, billed.promptTokens, billed.completionTokens),
            callsite: "orchestrator.compaction.rejected",
            phase: "compaction",
            iteration: this._compactionStats.count + 1,
            actualInputTokens: billed.promptTokens,
            actualOutputTokens: billed.completionTokens,
            cachedInputTokens: billed.cacheReadTokens,
            cacheCreationTokens: billed.cacheWriteTokens,
            durationMs: Date.now() - compactStartedAt,
          }).catch((logErr: unknown) => {
            logger.warn("orchestrator", "[compactForContext] cost-log append for rejected summary failed", {
              modelId,
              error: (logErr as Error)?.message,
            });
          });
        }
        throw err;
      }
    };

    const logSummaryFailure = (stage: string, err: unknown): void => {
      const errMessage = err instanceof Error ? err.message : String(err);
      const errStack = err instanceof Error ? err.stack?.split("\n").slice(0, 3) : undefined;
      logger.warn("orchestrator", `Compaction summary failure (${stage})`, { error: errMessage, stack: errStack });
    };

    try {
      const result = await tryGenerateSummary(compactModelId);
      summary = result.summary;
      compactUsage = result.usage;
    } catch (firstErr) {
      logSummaryFailure("compact model", firstErr);
      if (this.modelId !== compactModelId) {
        try {
          const result = await tryGenerateSummary(this.modelId);
          summary = result.summary;
          compactUsage = result.usage;
          summaryModelId = this.modelId;
          markProposerStalled(
            `Compaction fell back to the main model (${this.modelId}) after ${compactModelId} failed.`,
          );
        } catch (secondErr) {
          logSummaryFailure("main model fallback", secondErr);
          summary = buildMechanicalCompactionStub(preparation);
          compactUsage = { promptTokens: 0, completionTokens: 0 };
          usedMechanicalSummary = true;
          markProposerStalled(
            `Compaction summarizers failed (${compactModelId} and ${this.modelId}) — used a mechanical fallback (no LLM). Context still shrank.`,
          );
        }
      } else {
        summary = buildMechanicalCompactionStub(preparation);
        compactUsage = { promptTokens: 0, completionTokens: 0 };
        usedMechanicalSummary = true;
        markProposerStalled(
          `Compaction summarizer (${compactModelId}) failed — used a mechanical fallback (no LLM). Context still shrank.`,
        );
      }
    }

    // Record compaction usage in usage_events under a dedicated `compaction`
    // source. Previously this was cost-log-ONLY ("overhead, not user spend"),
    // which made compaction cost INVISIBLE to `usage forensics` — you could not
    // tell how much a bloated context (e.g. redundant reads) cost to compact.
    // Measurement-first: overhead must be attributable, not hidden. It has its
    // own source so it never inflates the `message` bucket.
    // Round 10: attribute usage/cost to whichever model actually produced the
    // summary (`summaryModelId` — the compact model, the main-model fallback,
    // or unchanged from `compactModelId` when the mechanical stub was used,
    // where `compactUsage` is zero anyway so the id barely matters).
    this.recordUsage(
      {
        inputTokens: compactUsage.promptTokens,
        outputTokens: compactUsage.completionTokens,
        cacheReadTokens: compactUsage.cacheReadTokens,
        cacheCreationTokens: compactUsage.cacheWriteTokens,
      },
      "compaction",
      summaryModelId,
    );
    const compactProvider = detectProviderForModel(summaryModelId);
    appendCostLog({
      ts: compactStartedAt,
      provider: compactProvider,
      model: summaryModelId,
      estimatedUsd: projectCostUSD(
        compactProvider,
        summaryModelId,
        compactUsage.promptTokens,
        compactUsage.completionTokens,
      ),
      callsite: "orchestrator.compaction",
      phase: "compaction",
      iteration: this._compactionStats.count + 1,
      actualInputTokens: compactUsage.promptTokens,
      actualOutputTokens: compactUsage.completionTokens,
      cachedInputTokens: compactUsage.cacheReadTokens,
      cacheCreationTokens: compactUsage.cacheWriteTokens,
      durationMs: Date.now() - compactStartedAt,
    }).catch((logErr: unknown) => {
      logger.warn("orchestrator", "[compactForContext] cost-log append for compaction failed", {
        modelId: summaryModelId,
        error: (logErr as Error)?.message,
      });
    });

    if (preparation.checkpointLedger) summary = reconcileCheckpointSummary(summary, preparation.checkpointLedger);

    // Highest seq the live view knew about; rows appended later (the working
    // receipt below, the next turns) are outside the persisted shrink spec.
    const throughSeq = getNextMessageSequence(this.session.id) - 1;
    const seqsBeforeCompaction = this.conversation.seqs().filter((seq): seq is number => seq !== null);
    const tailSeqs = [...verbatimTail]
      .map((m) => this.conversation.seqAt(this.conversation.indexOf(m)))
      .filter((seq): seq is number => seq !== null);
    appendCompaction(
      this.session.id,
      firstKeptSeq,
      summary,
      preparation.tokensBefore,
      workingReceipt && typeof workingReceipt.content === "string" ? workingReceipt.content : undefined,
    );

    // Re-inject pinned user messages that were about to be summarized away.
    // Pinned seqs that are still inside keptMessages don't need re-injection.
    const keptSeqSet = new Set(keptSeqs.filter((s): s is number => s !== null));
    const pinnedReinjections: ModelMessage[] = [];
    for (const seq of [...this._pinnedSeqs].sort((a, b) => a - b)) {
      if (keptSeqSet.has(seq)) continue;
      const idx = this.conversation.indexOfSeq(seq);
      if (idx < 0) {
        // Pinned seq no longer present (shouldn't happen, but stay defensive).
        this._pinnedSeqs.delete(seq);
        continue;
      }
      const original = this.conversation.view()[idx];
      if (!original || original.role !== "user") continue;
      const text = extractUserContent(original.content).trim();
      if (!text) continue;
      pinnedReinjections.push({
        role: "system",
        content: `[Pinned user message — kept verbatim across compaction]\n${text}`,
      });
    }

    // Round 3 (MEDIUM, G1-adjacent): the tagged SessionStart system message
    // (SESSION_START_SYSTEM_TAG — message-processor.ts) is NOT a "pinned
    // user message" — the mechanism just above only ever looks at
    // `role === "user"` — so compaction's kept-tail window had no reason to
    // preserve it. A tagged message that fell outside that window (the
    // ordinary case: it is injected once, at/near session start, so any
    // compaction far enough into a session summarizes it away like any
    // other old message) lost the exact tag string that is the ONLY thing
    // a later `--resume` can find-and-replace on — the resumed process then
    // injects a fresh briefing with no tagged copy left to replace, and the
    // round-2 G1 fix's own guarantee (exactly one tagged message) quietly
    // stopped holding for any session that had ever compacted. Carried
    // verbatim here, the same way a pinned user message is, right after the
    // compaction summary — see `reinjectTaggedSessionStartAcrossCompaction`'s
    // doc comment for the "already in the kept tail" no-duplicate case.
    const taggedSessionStartReinjection = reinjectTaggedSessionStartAcrossCompaction(
      this.conversation.view(),
      preparation.keptMessages,
    );

    // Host-carried live delegation state (session 4edc02516a92, compaction
    // id=343): placed right after the summary, independent of what the
    // summarizer chose to keep. See delegation-ledger.ts.
    const ledgerText = formatDelegationLedger(await this.loadCompactionDelegations());
    const delegationLedger = ledgerText ? createDelegationLedgerMessage(ledgerText) : null;

    // Host-built head messages are not persisted rows (seq null); kept messages keep
    // their seqs. Built as [message, seq] pairs and unzipped once, so a reorder of
    // the head cannot shift a seq onto the wrong message.
    const hostHead: ModelMessage[] = [
      createCompactionSummaryMessage(summary),
      ...(delegationLedger ? [delegationLedger] : []),
      ...(workingReceipt && !preparation.keptMessages.includes(workingReceipt) ? [workingReceipt] : []),
      ...(originalRequest ? [originalRequest] : []),
      ...(taggedSessionStartReinjection ? [taggedSessionStartReinjection] : []),
      ...pinnedReinjections,
    ];
    const rebuilt: Array<[ModelMessage, number | null]> = [
      ...hostHead.map((m): [ModelMessage, number | null] => [m, null]),
      ...preparation.keptMessages.map((m, i): [ModelMessage, number | null] => [m, keptSeqs[i] ?? null]),
    ];
    this.conversation.restore(
      rebuilt.map(([m]) => m),
      rebuilt.map(([, seq]) => seq),
    );

    // Size guarantee, independent of whether a summarizer worked: protections
    // choose which turns stay, never that their bulk stays (compaction-budget.ts
    // has the session c2fda568be6b evidence: 41 compactions, nearly all saved 0).
    const headCount = this.conversation.length - preparation.keptMessages.length;
    const windowRoom = contextWindow - settings.reserveTokens;
    const tailBudget = settings.keepRecentTokens * 3;
    const pinnedKept = new Set<ModelMessage>(
      this.conversation.view().filter((_, i) => {
        const seq = this.conversation.seqAt(i);
        return seq !== null && seq !== undefined && this._pinnedSeqs.has(seq);
      }),
    );
    const budget = enforceCompactionBudget(this.conversation.view(), {
      systemPrompt: system,
      softBudgetTokens: windowRoom > 0 ? Math.min(Math.floor(windowRoom * 0.5), tailBudget) : tailBudget,
      hardBudgetTokens: windowRoom > 0 ? Math.floor(windowRoom * 0.8) : 0,
      headCount,
      tail: verbatimTail,
      neverDrop: pinnedKept,
      persistArtifact: (toolCallId, toolName, fullContent) => recordArtifact(toolCallId, toolName, fullContent),
    });
    if (budget.level > 0) {
      this.conversation.rebuild(budget.messages, budget.sourceIndices);
      logger.file("info", "orchestrator", "[compaction] host budget pass shrank retained history", {
        level: budget.level,
        tokensBefore: budget.tokensBefore,
        tokensAfter: budget.tokensAfter,
        stubbedToolResults: budget.stubbedToolResults,
        strippedReasoningParts: budget.strippedReasoningParts,
        truncatedTexts: budget.truncatedTexts,
        droppedMessages: budget.droppedMessages,
      });
    }

    // Make the retained set durable. appendCompaction persisted only
    // first_kept_seq, so a reload brought back every row from there on
    // (c2fda568be6b: first_kept_seq stuck at 23, history re-inflated to 988k
    // tokens). The spec records which rows this view no longer holds and which
    // level of shrink applied; the canonical message rows stay untouched.
    try {
      const retainedSeqs = new Set(this.conversation.seqs().filter((seq): seq is number => seq !== null));
      const droppedSeqs = seqsBeforeCompaction.filter(
        (seq) => seq >= firstKeptSeq && !retainedSeqs.has(seq) && !this._pinnedSeqs.has(seq),
      );
      if (budget.level > 0 || droppedSeqs.length > 0) {
        const currentTurnIndex = this.conversation
          .view()
          .map((m) => m.role)
          .lastIndexOf("user");
        const currentTurnSeqs = this.conversation
          .seqs()
          .slice(Math.max(0, currentTurnIndex))
          .filter((seq): seq is number => seq !== null);
        const spec: PersistedShrinkSpec = {
          v: 1,
          throughSeq,
          level: budget.level,
          tailFromSeq: tailSeqs.length ? Math.min(...tailSeqs) : null,
          currentTurnFromSeq: currentTurnSeqs.length ? Math.min(...currentTurnSeqs) : throughSeq + 1,
          droppedRanges: toSeqRanges(droppedSeqs),
        };
        setLatestCompactionShrink(this.session.id, spec);
      }
    } catch (err) {
      // The live view is already bounded; only the reload loses the shrink.
      logger.warn("orchestrator", "[compaction] persisting the retained-set spec failed; reload will re-inflate", {
        sessionId: this.session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // EE anti-mù (Phase 1 of docs/ee-anti-mu-compaction-plan.md): immediately extract the fresh structured checkpoint summary
    // so pilContext / layer3 search / ee.query can recall exact prior ✔ DONE items + progress for the rest of this long session
    // (and sub-agents) even after further B3/B4 rewrites. Uses same client + fail-open pattern as promptStale above (1449).
    // Transcript is the summary itself (not full history) to keep it small and focused on task state.
    getDefaultEEClient()
      .extract(
        {
          transcript: `[Context checkpoint summary]\n${summary}`,
          projectPath: this.bash.getCwd(),
          meta: {
            source: "cli-compact-checkpoint",
            sessionId: this.session?.id ?? undefined,
            iteration: this._compactionStats.count + 1,
            tokensBefore: preparation.tokensBefore,
          },
        },
        AbortSignal.timeout(1500),
      )
      .catch((err: unknown) => {
        // Fail-open: the checkpoint is already persisted locally; EE recall is a bonus.
        logger.debug("orchestrator", "[compactForContext] EE checkpoint extract failed", {
          sessionId: this.session?.id,
          error: (err as Error)?.message,
        });
      });

    // Mark as surfaced for prompt-stale reconciliation (per plan Phase 1).
    updateLastSurfacedState([`compact-checkpoint-${this._compactionStats.count + 1}`]);

    // Track compaction stats — report the GROSS context reduction, NOT net-after-compact-cost.
    // Rationale: the compaction call's own prompt/completion tokens ARE already counted in
    // in_tokens/out_tokens/session_usd (updateStatusBar at line 986). Subtracting them here
    // would double-penalize: the user sees the real cost in the token counter AND sees
    // "0 saved" because compactCost >= grossSaved (the compact prompt is the full conversation).
    // grossSaved tells the user how many context tokens were reclaimed — a real benefit that
    // reduces subsequent turn costs.
    const tokensAfter = estimateConversationTokens(system, this.conversation.view());
    this._lastCompactionTokensAfter = tokensAfter;
    const saved = Math.max(0, preparation.tokensBefore - tokensAfter);
    const pct = preparation.tokensBefore > 0 ? ((saved / preparation.tokensBefore) * 100).toFixed(1) : "0.0";
    this._compactionStats.count++;
    this._compactionStats.totalSaved += saved;
    this.noteCacheCompaction();

    // Update status bar with current context size and compaction summary
    const fmtCompact = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
    const modelSuffix = summaryModelId !== this.modelId ? ` via ${summaryModelId}` : "";
    const userMsgCount = this.conversation.view().filter((m) => m.role === "user").length;
    const isLongSession = this._compactionStats.count >= 3 || userMsgCount >= 200;
    const sessionHint = isLongSession ? " ⚠ long session — consider /clear" : "";
    const compactLabel = `${this._compactionStats.count} cmp, ${fmtCompact(this._compactionStats.totalSaved)} saved${modelSuffix}${sessionHint}`;
    statusBarStore.setState({ ctx_tokens: tokensAfter, compaction_summary: compactLabel });

    const postCompactInput: PostCompactHookInput = {
      hook_event_name: "PostCompact",
      trigger,
      session_id: this.session?.id,
      cwd: this.bash.getCwd(),
    };
    await this.fireHook(postCompactInput, signal).catch((err: unknown) => {
      logger.warn("orchestrator", "[compactForContext] PostCompact hook failed", {
        sessionId: this.session?.id,
        error: (err as Error)?.message,
      });
    });

    // Interaction log: compaction
    try {
      if (this.session) {
        logInteraction(this.session.id, "compaction", {
          data: {
            count: this._compactionStats.count,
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
        sessionId: this.session?.id,
        error: (err as Error)?.message,
      });
    }

    this._compactedThisTurn = true;
    return true;
  }

  async postTurnCompact(
    provider: LegacyProvider,
    system: string,
    contextWindow: number,
    signal: AbortSignal,
  ): Promise<void> {
    const log = (taken: boolean, reason: string, extra?: Record<string, unknown>): void => {
      appendDecisionLog({
        ts: Date.now(),
        sessionId: this.session?.id ?? null,
        kind: "post-turn-compact",
        taken,
        reason,
        meta: { contextWindow, ...extra },
      }).catch((err: unknown) => {
        logger.debug("orchestrator", "postTurnCompact: decision-log append failed", {
          sessionId: this.session?.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };

    if (this._compactedThisTurn) return log(false, "already-compacted-this-turn");
    if (!isAutoCompactAfterTurnEnabled()) return log(false, "feature-disabled");
    const tokens = estimateConversationTokens(system, this.conversation.view());
    const thresholdPct = getAutoCompactThresholdPct();
    // Window-relative floor, then bound it by an absolute-token cap so a
    // large-window model (256K/1M) can't carry 80K+ of uncached tool-history
    // below 40% of its window and never trip compaction. min() leaves small
    // windows (128K → 51.2K < 80K floor) unchanged. absFloor=0 disables the cap.
    const windowFloor = Math.floor(contextWindow * thresholdPct);
    const absFloor = getAutoCompactAbsoluteFloorTokens(contextWindow);
    const effectiveFloor = absFloor > 0 ? Math.min(windowFloor, absFloor) : windowFloor;
    const minMeaningfulTokens = Math.max(POST_TURN_MIN_TOKENS, effectiveFloor);
    if (tokens < minMeaningfulTokens) {
      return log(false, `under-threshold (${tokens} < ${minMeaningfulTokens})`, {
        tokens,
        thresholdPct,
        minMeaningfulTokens,
        windowFloor,
        absFloor,
      });
    }
    const minNew = getAutoCompactMinNewTokens();
    if (isCompactionThrash(tokens, this._lastCompactionTokensAfter, minNew)) {
      return log(false, `anti-thrash (only ${tokens - (this._lastCompactionTokensAfter ?? 0)} new < ${minNew})`, {
        tokens,
        lastAfter: this._lastCompactionTokensAfter,
      });
    }
    log(true, `over-threshold (${tokens} >= ${minMeaningfulTokens})`, {
      tokens,
      thresholdPct,
      minMeaningfulTokens,
      windowFloor,
      absFloor,
    });
    await this.host
      .compactForContext(provider, system, contextWindow, signal, this.getCompactionSettings(contextWindow), true)
      .catch((err) => logger.warn("orchestrator", "compaction failed", { error: err }));
  }
}
