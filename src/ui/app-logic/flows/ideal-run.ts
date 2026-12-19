/**
 * flows/ideal-run.ts — one job: run an /ideal product loop for the UI once the slash registry
 * returned the __PRODUCT_LOOP__ sentinel: parse the payload, re-arm the processing flag (Escape must reach
 * abort, P0-4), stream the product-loop generator into the transcript, sprint status and halt card, and
 * release everything in the finally; then hand the next step to the host autopilot.
 */
import type { AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { makePairKey, type PairSide } from "../../components/bubble-layout.js";
import { upsertPhase } from "../../components/council-phase-timeline.js";
import { type CouncilCardState, initialCardState } from "../../components/council-question-card.js";
import { upsertStatus } from "../../components/council-status-list.js";
import type { RoleStyle } from "../../components/role-palette.js";
import { mapCouncilStatusToSpeakerEvent } from "../../council-harness-event.js";
import { buildSprintFailedHaltData, SPRINT_FAILED_RECOVERY_OPTIONS } from "../../sprint-failed-halt.js";
import type { DetachedAppender } from "../../streaming/detached-append.js";
import { buildAssistantEntry, buildPreflightQuestion, buildUserEntry } from "../../utils/format.js";
import { recordInternalExperience } from "../../utils/internal-activity.js";
import type { Agent } from "../../../orchestrator/orchestrator";
import { deriveHaltRecommendation } from "../../../product-loop/halt-recommendation.js";
import type { HaltChunk, ProductStatusCardData } from "../../../product-loop/types.js";
import { logUIInteraction } from "../../../storage/index.js";
import type {
  ChatEntry,
  CouncilMessage,
  CouncilMetaPatch,
  CouncilPhaseEvent,
  CouncilQuestionData,
  CouncilRoundRecord,
  CouncilStatusData,
} from "../../../types/index";

export interface IdealRunCtx {
  agent: Agent;
  agentRuntime: AgentModeRuntime | undefined;
  applyCouncilMetaPatch: (patch: CouncilMetaPatch) => void;
  applyCouncilRound: (rec: CouncilRoundRecord) => void;
  clearInterCardHeartbeat: () => void;
  clearLiveTurnUi: () => void;
  collapseCouncilUi: () => void;
  councilDoneAtRef: RefObject<Map<string, number>>;
  finishTurnProcessing: () => void;
  getSide: (pairKey: string, speakerRole: string) => PairSide;
  idealAutopilotStepRef: RefObject<(turn: { error?: string | null; transient?: boolean }) => void>;
  isProcessingRef: RefObject<boolean>;
  lastIdealIdeaRef: RefObject<string>;
  lastProductSprintNRef: RefObject<number | null>;
  makeLoopAppender: () => DetachedAppender;
  maybeStripCouncilContent: (raw: string) => string;
  openHaltCard: (halt: HaltChunk) => void;
  originalIdealPromptRef: RefObject<string | null>;
  pendingCouncilQuestionRef: RefObject<CouncilQuestionData | null>;
  resolveStyle: (role: string) => RoleStyle;
  setCouncilCardStateSync: (
    v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null),
  ) => void;
  setCouncilMessages: Dispatch<SetStateAction<CouncilMessage[]>>;
  setCouncilPhases: Dispatch<SetStateAction<CouncilPhaseEvent[]>>;
  setCouncilPlaceholders: Dispatch<
    SetStateAction<
      Map<
        string,
        { role: string; side: "left" | "right"; color: string; variant: "participant" | "leader"; detail?: string }
      >
    >
  >;
  setCouncilStatuses: Dispatch<SetStateAction<CouncilStatusData[]>>;
  setIsProcessing: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatEntry[]>>;
  setPendingCouncilPreflight: Dispatch<
    SetStateAction<{
      preflightId: string;
      problemStatement: string;
      constraints: string[];
      successCriteria: string[];
      scope: string;
      participants: Array<{ role: string; model: string }>;
      researchNeeded: boolean;
    } | null>
  >;
  setPendingCouncilQuestionSync: (v: CouncilQuestionData | null) => void;
  setPreflightCardStateSync: (
    v: CouncilCardState | null | ((prev: CouncilCardState | null) => CouncilCardState | null),
  ) => void;
  setProductStatus: Dispatch<SetStateAction<ProductStatusCardData | null>>;
  storeQuote: (pairKey: string, speakerRole: string, text: string) => void;
  t: {
    readonly background: "#000000";
    readonly backgroundPanel: "#111111";
    readonly backgroundElement: "#1a1a1a";
    readonly border: "#333333";
    readonly borderActive: "#555555";
    readonly text: "#e0e0e0";
    readonly textMuted: "#666666";
    readonly textDim: "#444444";
    readonly primary: "#ffffff";
    readonly accent: "#5c9cf5";
    readonly composerCommand: "#22c55e";
    readonly subagentAccent: "#66d9c2";
    readonly selected: "#ffffff";
    readonly selectedBg: "#2a2a2a";
    readonly diffAdded: "#1e3a1e";
    readonly diffAddedFg: "#8adf8a";
    readonly diffAddedLineNum: "#3a6a3a";
    readonly diffRemoved: "#3a1e1e";
    readonly diffRemovedFg: "#df8a8a";
    readonly diffRemovedLineNum: "#6a3a3a";
    readonly diffContext: "#161616";
    readonly diffContextFg: "#999999";
    readonly diffLineNumber: "#555555";
    readonly diffHeader: "#1c1c1c";
    readonly diffHeaderFg: "#888888";
    readonly diffSeparator: "#1a1a1a";
    readonly diffSeparatorFg: "#555555";
    readonly mdHeading: "#e0e0e0";
    readonly mdBold: "#e8a465";
    readonly mdItalic: "#e5c07b";
    readonly mdCode: "#6abf6a";
    readonly mdCodeBlockBg: "#141414";
    readonly mdCodeBlockFg: "#c0c0c0";
    readonly mdLink: "#5c9cf5";
    readonly mdLinkText: "#d4a0d4";
    readonly mdHr: "#333333";
    readonly mdListBullet: "#666666";
    readonly planBorder: "#e5c07b";
    readonly planTitle: "#e5c07b";
    readonly planStepNum: "#e5c07b";
    readonly planStepTitle: "#e0e0e0";
    readonly planStepDesc: "#999999";
    readonly planStepFile: "#5c9cf5";
    readonly planQuestionText: "#e0e0e0";
    readonly planOptionDefault: "#888888";
    readonly planOptionSelected: "#e5c07b";
    readonly planOptionCheck: "#22c55e";
    readonly planInputBg: "#1a1a1a";
    readonly planInputText: "#e0e0e0";
    readonly planHint: "#555555";
    readonly queueBg: "#222222";
    readonly syntaxKeyword: "#c586c0";
    readonly syntaxControl: "#c586c0";
    readonly syntaxString: "#ce9178";
    readonly syntaxNumber: "#b5cea8";
    readonly syntaxBoolean: "#569cd6";
    readonly syntaxComment: "#6a9955";
    readonly syntaxFunction: "#dcdcaa";
    readonly syntaxType: "#4ec9b0";
    readonly syntaxBuiltin: "#4ec9b0";
    readonly syntaxProperty: "#9cdcfe";
    readonly syntaxVariable: "#9cdcfe";
    readonly syntaxOperator: "#d4d4d4";
    readonly syntaxPunct: "#808080";
    readonly syntaxRegex: "#d16969";
    readonly syntaxTag: "#569cd6";
    readonly syntaxAttr: "#9cdcfe";
    readonly overlay: "#000000cc";
    readonly councilLeaderBorder: "#666666";
    readonly councilSynthesisBorder: "#5c9cf5";
    readonly councilInfoCardBorder: "#4a4a4a";
    readonly councilInfoCardTitle: "#e5c07b";
    readonly councilInfoCardHeading: "#9cdcfe";
    readonly councilCostFg: "#00b7b7";
    readonly councilContested: "#e5c07b";
    readonly haltCardBorder: "#c0392b";
    readonly haltCardTitle: "#e74c3c";
    readonly haltCardDetail: "#999999";
    readonly haltCardOptionSelected: "#e5c07b";
    readonly haltCardOptionDefault: "#e0e0e0";
    readonly haltCardOptionDesc: "#999999";
    readonly haltCardHint: "#555555";
    readonly initFormBorder: "#22c55e";
    readonly initFormTitle: "#4ade80";
    readonly initFormLabel: "#9cdcfe";
    readonly initFormInput: "#e0e0e0";
    readonly initFormInputBg: "#1a1a1a";
    readonly initFormOptionSelected: "#e5c07b";
    readonly initFormOptionDefault: "#888888";
    readonly initFormHint: "#555555";
    readonly initFormSuccess: "#22c55e";
    readonly initFormError: "#e74c3c";
  };
}

export async function runIdealFlow(result: string, ctx: IdealRunCtx): Promise<void> {
  const {
    agent,
    agentRuntime,
    applyCouncilMetaPatch,
    applyCouncilRound,
    clearInterCardHeartbeat,
    clearLiveTurnUi,
    collapseCouncilUi,
    councilDoneAtRef,
    finishTurnProcessing,
    getSide,
    idealAutopilotStepRef,
    isProcessingRef,
    lastIdealIdeaRef,
    lastProductSprintNRef,
    makeLoopAppender,
    maybeStripCouncilContent,
    openHaltCard,
    originalIdealPromptRef,
    pendingCouncilQuestionRef,
    resolveStyle,
    setCouncilCardStateSync,
    setCouncilMessages,
    setCouncilPhases,
    setCouncilPlaceholders,
    setCouncilStatuses,
    setIsProcessing,
    setMessages,
    setPendingCouncilPreflight,
    setPendingCouncilQuestionSync,
    setPreflightCardStateSync,
    setProductStatus,
    storeQuote,
    t,
  } = ctx;
  const sentinelIdx = result.indexOf("__PRODUCT_LOOP__\n");
  const warningPrefix = sentinelIdx > 0 ? result.slice(0, sentinelIdx) : "";
  const json = result.slice(sentinelIdx + "__PRODUCT_LOOP__\n".length);
  let payload: any;
  try {
    payload = JSON.parse(json);
  } catch (e) {
    setMessages((prev) => [...prev, buildAssistantEntry(`/ideal parse error: ${e}`)]);
    return;
  }
  // Plan 23-02 — capture the original idea for EE-driven BB design.
  if (payload.subcommand === "start" && typeof payload.idea === "string") {
    lastIdealIdeaRef.current = payload.idea;
    originalIdealPromptRef.current = payload.idea;
    // A — a brand-new run re-enables verification even if a prior
    // recovery chose "Skip verify", and clears the last sprint marker.
    delete process.env.MUONROI_SPRINT_SKIP_VERIFY;
    lastProductSprintNRef.current = null;
  }
  const heading =
    payload.subcommand === "start"
      ? `/ideal "${payload.idea ?? ""}"`
      : `/ideal ${payload.subcommand}${payload.runId ? ` ${payload.runId}` : ""}`;
  // status/abort are answered locally and at once; announcing a
  // "Product loop starting…" for them described something that never ran.
  const startsLoop = payload.subcommand !== "status" && payload.subcommand !== "abort";
  const startingLine = startsLoop
    ? "Product loop starting… (initializing council + discovery — first phase usually appears within 30s)\n"
    : "";
  // status/abort never reach the model, so neither the echo nor the
  // streamed answer is in saved history: mark them host-local so the
  // end-of-turn rebuild keeps them (utils/local-entries.ts).
  const localOnly = !startsLoop;
  setMessages((prev) => [
    ...prev,
    buildUserEntry(heading, localOnly ? { local: true } : undefined),
    buildAssistantEntry(
      warningPrefix ? `${warningPrefix}\n${startingLine}` : startingLine,
      localOnly ? { local: true } : undefined,
    ),
  ]);
  // Fresh product-loop run — clear any persisted council UI (phases,
  // statuses, AND leftover debate arrays from a prior /council or
  // /ideal turn) so old runs don't bleed into the new one (phaseIds
  // collide across runs; a stale debate block would pin to the log).
  clearLiveTurnUi();
  setCouncilStatuses([]);
  councilDoneAtRef.current.clear();
  // Liveness heartbeat — between "Product loop starting…" and the
  // first phase event (CB-1 + discovery + leader call can take
  // 5-60s), the UI used to look frozen with no indication of
  // activity. We append a single-line elapsed counter every second
  // that is REPLACED in place (not appended) until the first real
  // chunk arrives. The counter is then cleared so the normal phase
  // flow takes over.
  const heartbeatStartedAt = Date.now();
  let firstChunkSeen = false;
  const heartbeatLineMarker = "\n⏳ Initializing… elapsed ";
  const writeHeartbeat = () => {
    if (firstChunkSeen) return;
    const elapsed = Math.floor((Date.now() - heartbeatStartedAt) / 1000);
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (!last || last.type !== "assistant") return prev;
      const base = (last.content ?? "").split(heartbeatLineMarker)[0] ?? last.content ?? "";
      return [...prev.slice(0, -1), { ...last, content: `${base}${heartbeatLineMarker}${elapsed}s\n` }];
    });
  };
  const heartbeatInterval = setInterval(writeHeartbeat, 1_000);
  const clearHeartbeat = () => {
    if (firstChunkSeen) return;
    firstChunkSeen = true;
    clearInterval(heartbeatInterval);
    // Strip the heartbeat line from the assistant message so the
    // normal phase output starts on a clean slate.
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (!last || last.type !== "assistant") return prev;
      const base = (last.content ?? "").split(heartbeatLineMarker)[0] ?? last.content ?? "";
      return [...prev.slice(0, -1), { ...last, content: base.endsWith("\n") ? base : `${base}\n` }];
    });
  };
  // Mark the turn as processing for the lifetime of the product loop.
  // Same shape (and same bug) as /council above: `/ideal` is dispatched
  // via a DETACHED `dispatchSlash(...).then(...)` promise, so the submit
  // handler has already returned — and already reset isProcessing — by
  // the time this callback runs. Without re-arming the ref here,
  // `interruptActiveRun` bails on `!isProcessingRef.current`
  // (use-app-logic.tsx:3847) and Esc never reaches `agent.abort()`,
  // leaving a multi-minute (or wedged) /ideal run uncancellable. Set the
  // ref (read synchronously by the Esc handler) AND the state (drives the
  // "esc to interrupt" affordance).
  isProcessingRef.current = true;
  setIsProcessing(true);
  let slashErrorText: string | null = null;
  const loopAppender = makeLoopAppender();
  try {
    const gen = (agent as any).runProductLoopV1(payload);
    for await (const chunk of gen) {
      clearHeartbeat();
      clearInterCardHeartbeat();
      if (process.env.MUONROI_DEBUG_LEADER === "1") {
        const cq = chunk.councilQuestion;
        process.stderr.write(`[ideal-chunk-rx] type=${chunk.type}, questionId=${cq?.questionId ?? "n/a"}\n`);
      }
      const _chunkType = chunk.type;
      if (chunk.type === "content") {
        const cText = maybeStripCouncilContent(chunk.content ?? "");
        if (cText) loopAppender.push(cText);
      }
      if (chunk.type === "council_question" && chunk.councilQuestion) {
        loopAppender.finish();
        const cq2 = chunk.councilQuestion;
        setPendingCouncilQuestionSync(cq2);
        setCouncilCardStateSync(initialCardState(cq2));
        // Task 2.2c — emit askcard-open in branch 2 (agent-mode only).
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-open",
            questionId: cq2.questionId,
            question: cq2.question,
            phase: cq2.phase ?? "clarify",
            optionCount: cq2.options?.length ?? 0,
            defaultIndex: cq2.defaultIndex,
          });
        } catch {
          /* best-effort */
        }
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "askcard_open",
          data: {
            questionId: cq2.questionId,
            question: cq2.question,
            phase: cq2.phase ?? "clarify",
            optionCount: cq2.options?.length ?? 0,
            defaultIndex: cq2.defaultIndex,
            optionLabels: cq2.options?.map((o: { label: string }) => o.label),
            recommendedLabel: cq2.options?.[cq2.defaultIndex ?? 0]?.label,
          },
        });
      }
      if (chunk.type === "council_question_withdrawn" && chunk.councilQuestionWithdrawn) {
        loopAppender.finish();
        const cqw2 = chunk.councilQuestionWithdrawn;
        if (pendingCouncilQuestionRef.current?.questionId === cqw2.questionId) {
          setPendingCouncilQuestionSync(null);
          setCouncilCardStateSync(null);
          clearInterCardHeartbeat();
        }
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last?.type === "assistant") {
            return [...prev.slice(0, -1), { ...last, content: `${last.content ?? ""}\n  ⚠ ${cqw2.notice}\n` }];
          }
          return [...prev, buildAssistantEntry(`\n  ⚠ ${cqw2.notice}\n`)];
        });
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-withdrawn",
            questionId: cqw2.questionId,
            reason: cqw2.reason,
            notice: cqw2.notice,
          });
        } catch {
          /* best-effort */
        }
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "askcard_withdrawn",
          data: { questionId: cqw2.questionId, reason: cqw2.reason, notice: cqw2.notice },
        });
      }
      if (chunk.type === "council_preflight" && chunk.councilPreflight) {
        setPendingCouncilPreflight(chunk.councilPreflight);
        setPreflightCardStateSync(initialCardState(buildPreflightQuestion(chunk.councilPreflight)));
      }
      if (chunk.type === "council_meta" && chunk.councilMeta) {
        applyCouncilMetaPatch(chunk.councilMeta);
      }
      if (chunk.type === "council_round" && chunk.councilRound) {
        applyCouncilRound(chunk.councilRound);
      }
      if (chunk.type === "council_message" && chunk.councilMessage) {
        const cm = chunk.councilMessage;
        setCouncilMessages((prev) => [...prev, cm]);
        if (cm.kind === "debate" && cm.partner) {
          const pairKey = makePairKey(cm.speaker.role, cm.partner.role);
          storeQuote(pairKey, cm.speaker.role, cm.text);
          setCouncilPlaceholders((prev) => {
            const next = new Map(prev);
            for (const [id, p] of next) {
              if (p.role === cm.speaker.role) next.delete(id);
            }
            return next;
          });
        }
      }
      if (chunk.type === "council_status" && chunk.councilStatus) {
        const cs = chunk.councilStatus;
        // Placeholder "composing…" only for debate speaker turns
        // (opening/exchange) — see the council_status handler above.
        if (cs.state === "start" && cs.label && (cs.phase === "opening" || cs.phase === "exchange")) {
          const placeholderRole = cs.label;
          const isLeader = /^leader\b/i.test(placeholderRole);
          const styleForRole = isLeader ? null : resolveStyle(placeholderRole);
          const side: "left" | "right" = isLeader
            ? "left"
            : getSide(`placeholder::${placeholderRole}`, placeholderRole);
          setCouncilPlaceholders((prev) => {
            const next = new Map(prev);
            next.set(cs.statusId, {
              role: placeholderRole,
              side,
              color: styleForRole?.color ?? t.councilLeaderBorder,
              variant: isLeader ? "leader" : "participant",
              detail: cs.detail,
            });
            return next;
          });
        }
        if (cs.state === "done" || cs.state === "error") {
          councilDoneAtRef.current.set(cs.statusId, Date.now());
          setCouncilPlaceholders((prev) => {
            const next = new Map(prev);
            next.delete(cs.statusId);
            return next;
          });
        }
        setCouncilStatuses((prev) => upsertStatus(prev, cs));
        // Task 2.2b — emit council-speaker in branch 2 (agent-mode only).
        try {
          agentRuntime?.emitEvent(mapCouncilStatusToSpeakerEvent(cs));
        } catch {
          /* best-effort */
        }
      }
      if (chunk.type === "council_collapse") {
        // Debate handed off to a continuation running INSIDE this
        // turn — collapse the live block now so what follows is not
        // rendered underneath it. See collapseCouncilUi.
        collapseCouncilUi();
      }
      if (chunk.type === "council_phase" && chunk.councilPhase) {
        const cp2 = chunk.councilPhase;
        setCouncilPhases((prev) => upsertPhase(prev, cp2));
        // Task 2.2 — emit council-step in branch 2 (agent-mode only).
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "council-step",
            phaseId: cp2.phaseId,
            phaseKind: cp2.kind,
            state: cp2.state,
            label: cp2.label,
            elapsedMs: cp2.elapsedMs,
          });
        } catch {
          /* best-effort */
        }
      }
      if (chunk.type === "product_status_card" && chunk.productStatusCard) {
        const d = chunk.productStatusCard;
        // A — remember the live sprint number so a subsequent break
        // can title the recovery card with the sprint that failed.
        if (typeof d.sprintN === "number") lastProductSprintNRef.current = d.sprintN;
        setProductStatus((prev) => {
          // Accumulate per-sprint history client-side so loop-driver
          // doesn't have to ship the full history every chunk.
          const total = d.criteriaMet + d.criteriaPartial + d.criteriaUnmet;
          const prevHistory = prev?.criteriaHistory ?? [];
          const lastHist = prevHistory[prevHistory.length - 1];
          const criteriaHistory =
            lastHist && lastHist.sprintN === d.sprintN
              ? [...prevHistory.slice(0, -1), { sprintN: d.sprintN, met: d.criteriaMet, total }]
              : [...prevHistory, { sprintN: d.sprintN, met: d.criteriaMet, total }];
          const prevCost = prev?.costHistory ?? [];
          const lastCost = prevCost[prevCost.length - 1];
          const costHistory =
            lastCost && lastCost.sprintN === d.sprintN
              ? [...prevCost.slice(0, -1), { sprintN: d.sprintN, cumulativeUsd: d.costSpent }]
              : [...prevCost, { sprintN: d.sprintN, cumulativeUsd: d.costSpent }];
          return { ...d, criteriaHistory, costHistory };
        });
      }
      if (chunk.type === "experience_warning" || chunk.type === "experience_injected") {
        recordInternalExperience(chunk);
      }
      if (chunk.type === "halt" && chunk.haltChunk) {
        // Surface the structured recovery card. The /ideal product-loop
        // emits halt when CB-1 / CB-3 trip (e.g. no verify recipe in
        // the target directory). Without this branch the chunk was
        // silently dropped and the TUI looked frozen.
        openHaltCard(chunk.haltChunk);
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "halt_card_open",
          data: {
            reason: chunk.haltChunk.reason,
            optionCount: chunk.haltChunk.recovery_options.length,
            optionIds: chunk.haltChunk.recovery_options.map((o: { id: string }) => o.id),
            recommended: deriveHaltRecommendation(chunk.haltChunk).optionId,
          },
        });
      }
      // Not rendered here (it never was); only remembered so the /ideal autopilot stops on it.
      if (chunk.type === "error") slashErrorText ||= (chunk.content || "Unknown error").slice(0, 300);
      if (chunk.type === "done") break;
      if (process.env.MUONROI_DEBUG_LEADER === "1") {
        process.stderr.write(`[ideal-chunk-done] type=${_chunkType}\n`);
      }
    }
    loopAppender.finish();
    if (process.env.MUONROI_DEBUG_LEADER === "1") {
      process.stderr.write(`[ideal-loop-exit] for-await ended cleanly\n`);
    }
  } catch (e: unknown) {
    loopAppender.finish();
    clearHeartbeat();
    if (process.env.MUONROI_DEBUG_LEADER === "1") {
      process.stderr.write(`[ideal-loop-error] ${String(e)}\n`);
    }
    // A — a break mid-run (thrown implement/verify error, cap breach,
    // provider outage) used to surface only an opaque one-line
    // "Product loop error" with no way forward. Instead render the
    // actionable recovery card: Resume / Retry / Skip verify / Abort.
    // Resume/Retry/Abort auto-detect the newest incomplete run (A/B)
    // so the user never has to know the runId.
    const errMsg = e instanceof Error ? e.message : String(e);
    slashErrorText = errMsg.slice(0, 300);
    const brokenSprintN = payload.subcommand === "resume" ? undefined : (lastProductSprintNRef.current ?? undefined);
    setMessages((prev) => [...prev, buildAssistantEntry(`Product loop error: ${errMsg}`)]);
    openHaltCard({
      type: "halt",
      reason: "sprint_failed",
      sprintN: brokenSprintN,
      runId: typeof payload.runId === "string" ? payload.runId : undefined,
      detail: `The run broke: ${errMsg}`,
      recovery_options: SPRINT_FAILED_RECOVERY_OPTIONS,
    });
    // The screen already shows `errMsg` (above); persist it too — a
    // halt_card_open row used to carry only {reason, trigger,
    // sprintN}, so a post-mortem on a run that broke this way had no
    // error text in the DB at all (session 1f9f57415170 / run
    // mu3ks8zwe8d5 needed exactly this and could not get it).
    logUIInteraction(agent.getSessionId() ?? undefined, {
      subtype: "halt_card_open",
      data: buildSprintFailedHaltData(e, { trigger: "loop_throw", sprintN: brokenSprintN ?? null }),
    });
  } finally {
    loopAppender.dispose();
    if (!firstChunkSeen) clearHeartbeat();
    // Tear down ALL council ephemeral UI (debate turns, rounds, info
    // cards, meta, phases, topic) — not just phases/statuses. The
    // debate arrays are append-only and render as a block BELOW the
    // messages list in the sticky-bottom log; leaving them populated
    // pins the stale debate to the viewport bottom, so a message sent
    // after /ideal renders above it and scrolls off screen (looks
    // "swallowed"). clearLiveTurnUi is the canonical teardown the
    // normal turn path already uses.
    clearLiveTurnUi();
    setCouncilStatuses([]);
    councilDoneAtRef.current.clear();
    setProductStatus(null);
    // Release the processing flag re-armed before the run so the
    // composer returns to idle and a subsequent turn isn't blocked.
    // Mirrors the /council finally below. finishTurnProcessing, not a bare
    // reset: a message typed while this run was busy sits in the queue and
    // was stranded there until some later turn happened to end.
    finishTurnProcessing();
  }
  // `/ideal start|resume` ran one turn of the run: the host decides about the next.
  if (startsLoop) idealAutopilotStepRef.current({ error: slashErrorText });
}
