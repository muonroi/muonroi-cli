/**
 * One job: fork (or resume) the helper sub-session a SPAWN_SUB_SESSION turn runs in —
 * switch the Agent's session, model and conversation to the child, and roll all three
 * back to the parent when the fork throws. `captureParentState` records, before the
 * fork, what sub-session-absorb.ts restores afterwards. Moved from orchestrator.ts
 * (Agent split phase 3); the fork's outcome is returned through `yield*`.
 */

import type { ModelMessage } from "ai";
import { breadcrumb } from "../council/crash-breadcrumb.js";
import { loadSessionChainTranscriptState } from "../storage/index.js";
import type { StreamChunk } from "../types/index";
import { getLogContext, updateLogContext } from "../utils/log-context.js";
import { logger } from "../utils/logger.js";
import { getProjectSubAgentModel, isRouterSubSessionsEnabled } from "../utils/settings";
import { createCompactionSummaryMessage, isCompactionSummaryMessage } from "./compaction";
import { isDelegationLedgerMessage } from "./delegation-ledger.js";
import { shouldResumeSubSession } from "./sub-session-resume.js";
import { refreshSubSessionToolContract, subSessionOverlayMessage } from "./sub-session-tool-contract.js";
import type { TurnHost } from "./turn-host.js";
import type { TurnRoute } from "./turn-routing.js";

/** The parent's state before the fork: what the absorb restores. */
export interface ParentSnapshot {
  parentCwdAtFork: string;
  previousHelperOwner: string | null;
  previousLogParent: string | undefined;
  previousHelperCwd: string | null;
  parentDelegationCwdAtFork: string;
}

/** The fork's outcome, with the same values the turn's locals held before the split. */
export interface SubSessionFork {
  isSubSessionForked: boolean;
  parentSessionId: string | null;
  subSessionId: string | null;
  parentCarriedDelegationLedger: boolean;
}

export function captureParentState(host: TurnHost): ParentSnapshot {
  // Round 9 (G13): `this.bash` is ONE shared BashTool instance for the
  // whole Agent lifetime — forking a sub-session swaps `this.session` /
  // the conversation but NEVER creates a new BashTool, so a `cd` the child
  // runs (into a challenge/repo subdirectory, say) mutates the SAME cwd
  // the parent will resume into. Measured live: debug.log's
  // "[flow/run-root] flow-state dir re-anchored to the run root (tool cwd
  // had drifted)" firing repeatedly, and the TUI status bar's path ending
  // inside a challenge subdirectory after a sub-session turn. Captured
  // here (before the fork) and restored in this function's own `finally`
  // below, so the child's cwd changes never leak back to the parent —
  // "isolate per session" without the cost of a second BashTool.
  const parentCwdAtFork = host.bash.getCwd();
  const previousHelperOwner = host._helperParentSessionId;
  const previousLogParent = getLogContext().parentSessionId;
  const previousHelperCwd = host._helperParentCwd;
  const parentDelegationCwdAtFork = previousHelperCwd ?? host.session?.cwdAtStart ?? parentCwdAtFork;
  return { parentCwdAtFork, previousHelperOwner, previousLogParent, previousHelperCwd, parentDelegationCwdAtFork };
}

export async function* enterSubSession(
  host: TurnHost,
  userMessage: string,
  routeAction: TurnRoute["routeAction"],
  parent: ParentSnapshot,
  isMockMode: boolean,
  forceClassify: boolean,
): AsyncGenerator<StreamChunk, SubSessionFork, unknown> {
  const { previousHelperOwner, previousLogParent, parentDelegationCwdAtFork } = parent;
  let isSubSessionForked = false;
  let parentSessionId: string | null = null;
  let subSessionId: string | null = null;
  // Main's ledger lives only in memory; the absorb below reloads main from
  // storage and would silently drop it (see restoreDelegationLedgerIfPending).
  let parentCarriedDelegationLedger = false;

  // Round 12 (G15): `routerSubSessions: false` keeps the CURRENT turn on
  // the main session/main model — router SPAWN_SUB_SESSION and reactive
  // escalation (both converge on `routeAction === "SPAWN_SUB_SESSION"`,
  // the ONLY thing this block's condition reads) hand the turn to a
  // WORKER-tier child by construction, which is exactly what a project
  // whose OWN framework requires the orchestrator tier to hold the whole
  // turn (stage mapping, a written brief, judgement) cannot afford. Gating
  // this single entry condition — rather than each upstream setter of
  // `routeAction` — covers every path uniformly: nothing downstream of
  // this block reads `routeAction` again, so skipping it here falls
  // straight through to the ordinary (non-forked) turn body below,
  // unchanged. Logged ONCE per turn, only when the router/escalation
  // actually wanted to fork and was overridden — not on every turn.
  if (routeAction === "SPAWN_SUB_SESSION" && host.session && host.sessionStore && !isRouterSubSessionsEnabled()) {
    logger.info("orchestrator", "routerSubSessions disabled — keeping this turn on the main session", {
      sessionId: host.session.id,
    });
  }

  if (routeAction === "SPAWN_SUB_SESSION" && host.session && host.sessionStore && isRouterSubSessionsEnabled()) {
    yield { type: "toast", toastLevel: "info", content: "Đang khởi tạo sub-session ngầm để xử lý tác vụ..." };
    parentSessionId = host.session.id;
    breadcrumb("pre-stream.subSessionSpawn.start", { sessionId: parentSessionId });
    // Defect B fix: snapshot the pre-fork state BEFORE any of the writes
    // below, so a throw mid-fork (this.session/this.modelId — and, in the
    // resume branch, this.conversation too — already switched
    // to the CHILD's values, but before `isSubSessionForked` is set true)
    // can be rolled back exactly in the catch, instead of relying on that
    // flag: the flag is set AFTER the two throw-capable calls
    // (loadSessionChainTranscriptState, touchSession), so a throw from
    // either of them left it false and the finally block's restore (which
    // is itself correctly gated on that flag — it also absorbs the
    // child's output, which must NOT run when the fork never completed)
    // never fires, silently leaking the child's model/session/messages
    // onto every subsequent turn of this Agent instance.
    parentCarriedDelegationLedger =
      host._delegationLedgerRestorePending || host.conversation.view().some((m) => isDelegationLedgerMessage(m));
    const sessionBeforeFork = host.session;
    const modelIdBeforeFork = host.modelId;
    const conversationBeforeFork = host.conversation.snapshot();
    try {
      const { loadLatestCompaction, getNextMessageSequence, appendCompaction } = await import(
        "../storage/transcript.js"
      );
      const { getDatabase } = await import("../storage/db.js");
      const db = getDatabase();

      // Check if there is already an active child session for this parent session
      const activeSubSession = db
        .prepare(
          "SELECT id, title, updated_at FROM sessions WHERE parent_session_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
        )
        .get(parentSessionId) as { id: string; title: string | null; updated_at: string } | undefined;

      let shouldResume = false;
      if (activeSubSession) {
        const updatedAt = new Date(activeSubSession.updated_at).getTime();
        const now = Date.now();
        const diffMins = (now - updatedAt) / (60 * 1000);
        // Round 4 (G9): recency alone used to be sufficient to resume — an
        // unrelated request within the 15-minute window resumed the OLD
        // sub-session's context regardless of what it was actually about
        // (measured live: session 69e68c766fcf's "hunt/stage0" request
        // resumed the SEAL challenge sub-session's 29-message context).
        // `shouldResumeSubSession` adds a relatedness check on top of the
        // existing staleness check — see its own doc comment for the
        // fail-CLOSED (fork fresh) default on every uncertain path.
        const decision = await shouldResumeSubSession({
          diffMins,
          activeGoal: activeSubSession.title,
          newRequest: userMessage,
          classify: async (newRequest, activeGoal) => {
            if (isMockMode && !forceClassify) return null; // unreachable in plain mock mode — routeAction never becomes SPAWN_SUB_SESSION without classification
            try {
              const { classifySubSessionRelatedness } = await import("../pil/llm-classify.js");
              return await classifySubSessionRelatedness(host.modelId, newRequest, activeGoal);
            } catch (err) {
              logger.error("orchestrator", "Sub-session relatedness classification failed", { error: err });
              return null;
            }
          },
        });

        if (decision.resume) {
          shouldResume = true;
          subSessionId = activeSubSession.id;
        } else {
          // Stale OR unrelated: mark as abandoned either way — the decision
          // object's own `reason` already distinguishes them in the log.
          db.prepare("UPDATE sessions SET status = 'abandoned', updated_at = ? WHERE id = ?").run(
            new Date().toISOString(),
            activeSubSession.id,
          );
          logger.info("orchestrator", "Active sub-session not resumed — marked as abandoned", {
            parentSessionId,
            subSessionId: activeSubSession.id,
            diffMins,
            reason: decision.reason,
          });
        }
      }

      if (shouldResume && subSessionId) {
        yield {
          type: "toast",
          toastLevel: "info",
          content: "Phát hiện sub-session trước đó bị gián đoạn, đang khôi phục...",
        };
        host.session = host.sessionStore.getRequiredSession(subSessionId);
        // Round 9 (HR8, latent gap exposed by subAgentModel): a resumed
        // session's OWN turn must run with ITS OWN stored model, not
        // whatever `this.modelId` currently holds from the parent —
        // previously harmless (round 2/3 always made the child inherit the
        // SAME value as the parent), but subAgentModel can genuinely
        // differ.
        host.modelId = host.session.model;
        updateLogContext({ sessionId: subSessionId, parentSessionId, model: host.modelId });
        const childState = loadSessionChainTranscriptState(subSessionId);
        host.conversation.restore(refreshSubSessionToolContract(childState.messages), childState.seqs);
        host.sessionStore.touchSession(subSessionId, host.bash.getCwd());
        isSubSessionForked = true;
        host._helperParentSessionId = previousHelperOwner ?? parentSessionId;
        host._helperParentCwd = parentDelegationCwdAtFork;
        logger.info("orchestrator", "Resumed child sub-session successfully", {
          parentSessionId,
          subSessionId,
        });
      } else {
        const latest = loadLatestCompaction(parentSessionId);
        // Round 9 (HR8): a SPAWN_SUB_SESSION child gets the project's
        // `subAgentModel` override when set (owner correction to round 2's
        // G3 mistake of making every sub-session inherit the main
        // session's `model` pin unconditionally) — unset means unchanged
        // behaviour (the child inherits `this.modelId` exactly as before).
        // Computed once and reused below for `this.modelId` too: the
        // `sessions` row alone is not what the child's OWN turn actually
        // dispatches with — `this.modelId` is a separate Agent-instance
        // field that round 2/3 never had to touch (the child always
        // inherited the SAME value), but subAgentModel can genuinely
        // differ from the main session's model, so it must be updated
        // here or the child's turn silently keeps running on the parent's
        // model despite its own `sessions.model` row saying otherwise.
        const subAgentModelOverride = getProjectSubAgentModel();
        const newSession = host.sessionStore.createSession(
          subAgentModelOverride ?? host.modelId,
          host.mode,
          host.bash.getCwd(),
        );
        host.sessionStore.linkChild(newSession.id, parentSessionId, "subagent");
        subSessionId = newSession.id;
        // Round 4 (G9): record the ORIGINAL goal this sub-session was forked
        // for, so a LATER request deciding whether to resume it (see
        // `shouldResumeSubSession` above) has something real to compare
        // against instead of resuming purely by recency.
        host.sessionStore.setTitle(newSession.id, userMessage);

        // Seed the child with the parent's CURRENT working set — after a
        // compaction that is already [summary, ...kept raw tail] (see the
        // compactForContext assignment). Previously the compaction branch
        // reseeded ONLY [summary], discarding the kept raw tail — so a forked
        // council/debate saw a bare generic summary instead of the actual
        // recent discussion the user pointed at ("debate THESE parts"), and
        // drifted off-topic. Keep the tail; just guarantee the summary is
        // present and persist the compaction row for the child's continuity.
        const seedMessages: ModelMessage[] = refreshSubSessionToolContract(host.conversation.view());
        const seedSeqs: Array<number | null> = [...host.conversation.seqs()];
        if (latest?.summary) {
          if (!isCompactionSummaryMessage(seedMessages[0])) {
            seedMessages.unshift(createCompactionSummaryMessage(latest.summary));
            seedSeqs.unshift(null);
          }
          const nextSeq = getNextMessageSequence(subSessionId);
          appendCompaction(subSessionId, nextSeq, latest.summary, latest.tokensBefore);
        }

        // Add sub-session overlay system message
        const overlayMessage: ModelMessage = subSessionOverlayMessage(userMessage);
        seedMessages.push(overlayMessage);
        seedSeqs.push(null);

        host.session = host.sessionStore.getRequiredSession(subSessionId);
        host.conversation.restore(seedMessages, seedSeqs);
        host.sessionStore.touchSession(subSessionId, host.bash.getCwd());
        // Round 9 (HR8): keep `this.modelId` in sync with the child's own
        // `sessions.model` row — this is the field MessageProcessorDeps
        // actually reads (see `_buildMessageProcessorDeps`), not the row.
        if (subAgentModelOverride) host.modelId = subAgentModelOverride;
        updateLogContext({ sessionId: subSessionId, parentSessionId, model: host.modelId });

        isSubSessionForked = true;
        host._helperParentSessionId = previousHelperOwner ?? parentSessionId;
        host._helperParentCwd = parentDelegationCwdAtFork;
        logger.info("orchestrator", "Forked child sub-session successfully", {
          parentSessionId,
          subSessionId,
        });
      }
    } catch (err) {
      logger.error("orchestrator", "Forking child sub-session failed, falling back to main session", { error: err });
      // Defect B fix: restore from the pre-fork snapshot UNCONDITIONALLY —
      // do not gate this on `isSubSessionForked`, which the throwing call
      // itself prevented from ever being set. Cheap direct reference
      // restores (no DB round-trip needed): safe even when nothing was
      // actually mutated yet (the values are simply reassigned to
      // themselves in that case).
      host.session = sessionBeforeFork;
      host.modelId = modelIdBeforeFork;
      updateLogContext({ sessionId: host.session.id, parentSessionId: previousLogParent, model: host.modelId });
      host.conversation.restoreSnapshot(conversationBeforeFork);
    }
    breadcrumb("pre-stream.subSessionSpawn.end", { sessionId: subSessionId ?? parentSessionId });
  }
  return { isSubSessionForked, parentSessionId, subSessionId, parentCarriedDelegationLedger };
}
