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
import { appendDecisionLog } from "../usage/decision-log.js";
import { delegationNoticeIdentity } from "../utils/background-jobs.js";
import { logger } from "../utils/logger.js";
import {
  getAutoCompactAbsoluteFloorTokens,
  getAutoCompactMinNewTokens,
  getAutoCompactThresholdPct,
  isAutoCompactAfterTurnEnabled,
} from "../utils/settings";
import type { LegacyProvider } from "./agent-options";
import {
  type CompactionSettings,
  createCompactionSummaryMessage,
  estimateConversationTokens,
  extractUserContent,
  getCompactionSummaryText,
  isCompactionSummaryMessage,
  isCompactionThrash,
  isOriginalRequestMessage,
  POST_TURN_MIN_TOKENS,
  proposeCompaction,
  reconcileCheckpointSummary,
  retainOriginalUserRequest,
  shouldCompactContext,
} from "./compaction";
import { enforceCompactionBudget, type PersistedShrinkSpec, toSeqRanges } from "./compaction-budget.js";
import { prepareCompactionCut } from "./compaction-preparation.js";
import { billCompactionSummary, summarizeCompaction } from "./compaction-summarizer.js";
import type { CompactionView } from "./compaction-view.js";
import { projectCompactionSource } from "./compaction-working-set.js";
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

export class CompactionRunner implements CompactionView {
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

  /** This compaction's 1-based number, read at use time (resetForNewSession replaces the stats). */
  get compactionIteration(): number {
    return this._compactionStats.count + 1;
  }

  get session(): SessionInfo | null {
    return this.host.getSession();
  }
  get conversation(): ConversationState {
    return this.host.getConversation();
  }
  get bash(): BashTool {
    return this.host.getBash();
  }
  get modelId(): string {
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
  recordUsage(...args: Parameters<CompactionRunnerHost["recordUsage"]>): void {
    this.host.recordUsage(...args);
  }
  getPromptCacheSessionId(): string | undefined {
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
  getContextProtection(): ReturnType<CompactionRunnerHost["getContextProtection"]> {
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

    const source = await projectCompactionSource(this, system, contextWindow, settings, force);
    if (source.exit) return source.compacted;
    const { workingReceipt, sourceMessages } = source;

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
    const cut = prepareCompactionCut(this, source, delegationEntries, system, settings, force);
    if (!cut) return false;
    const { preparation, verbatimTail, originalRequest } = cut;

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
    const summarized = await summarizeCompaction(this, preparation, compactModelId, signal);
    const { summaryModelId, usedMechanicalSummary } = summarized;
    const summary = billCompactionSummary(this, preparation, summarized);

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
