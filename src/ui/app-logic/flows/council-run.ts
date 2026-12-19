/**
 * flows/council-run.ts — one job: run a /council debate for the UI once the slash registry returned
 * the __COUNCIL__ sentinel: echo the topic, re-arm the processing flag (Escape must reach abort, P0-4), stream
 * the council generator into the transcript, statuses, phases and askcards, then release everything in the
 * finally (heartbeat, processing flag, follow-up queue).
 */
import type { AgentModeRuntime } from "@muonroi/agent-harness-opentui";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { makePairKey, type PairSide } from "../../components/bubble-layout.js";
import { upsertPhase } from "../../components/council-phase-timeline.js";
import { type CouncilCardState, initialCardState } from "../../components/council-question-card.js";
import { upsertStatus } from "../../components/council-status-list.js";
import type { RoleStyle } from "../../components/role-palette.js";
import { mapCouncilStatusToSpeakerEvent } from "../../council-harness-event.js";
import type { DetachedAppender } from "../../streaming/detached-append.js";
import { buildAssistantEntry, buildPreflightQuestion, buildUserEntry } from "../../utils/format.js";
import { recordInternalExperience } from "../../utils/internal-activity.js";
import type { Agent } from "../../../orchestrator/orchestrator";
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

export interface CouncilRunCtx {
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
  isProcessingRef: RefObject<boolean>;
  makeLoopAppender: () => DetachedAppender;
  maybeStripCouncilContent: (raw: string) => string;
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
  startInterCardHeartbeat: (label: string) => void;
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

export async function runCouncilFlow(result: string, ctx: CouncilRunCtx): Promise<void> {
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
    isProcessingRef,
    makeLoopAppender,
    maybeStripCouncilContent,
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
    startInterCardHeartbeat,
    storeQuote,
    t,
  } = ctx;
  const lines = result.split("\n");
  const topic = lines.slice(2).join("\n");
  // No "Council convening..." placeholder message — the council phase
  // timeline + inter-card heartbeat already signal liveness, and a
  // seeded assistant entry both (a) rendered a meaningless line at
  // elapsed 0s and (b) got PREPENDED to the real synthesis because the
  // content handler appends into the last assistant entry. The content
  // handler below already creates a fresh assistant entry when the tail
  // is the user message, so the anchor is unnecessary.
  setMessages((prev) => [...prev, buildUserEntry(`/council ${topic}`)]);
  // Fresh council run — clear any persisted phase timeline so old runs
  // don't bleed into the new one (phaseIds collide across runs).
  setCouncilPhases([]);
  setCouncilStatuses([]);
  councilDoneAtRef.current.clear();
  // Mark the turn as processing for the lifetime of the council run.
  // The /council slash command is dispatched via a DETACHED
  // `dispatchSlash(...).then(...)` promise: the submit handler returns
  // (and resets isProcessing) before this callback runs, so without
  // re-arming it here `interruptActiveRun` bails on `!isProcessingRef`
  // and Esc never reaches `agent.abort()` — the multi-minute council
  // was uncancellable. Set the ref (read synchronously by the Esc
  // handler) AND the state (drives the "esc to interrupt" affordance).
  isProcessingRef.current = true;
  setIsProcessing(true);
  const loopAppender = makeLoopAppender();
  try {
    // Main starts a durable council and yields its receipt immediately.
    const gen = agent.runCouncilV2(topic);
    for await (const chunk of gen) {
      // Council emitted a chunk — clear the "Waiting for next phase"
      // inter-card heartbeat started after the last askcard answer.
      // The /council chunk loop never cleared it (only /ideal's did),
      // so on cancel/done it orphaned and kept overwriting the final
      // message — making a cancelled/finished run look stuck.
      // clearInterCardHeartbeat is idempotent.
      clearInterCardHeartbeat();
      if (chunk.type === "content") {
        const cText = maybeStripCouncilContent(chunk.content ?? "");
        if (cText) loopAppender.push(cText);
      }
      if (chunk.type === "council_question" && chunk.councilQuestion) {
        loopAppender.finish();
        const cq3 = chunk.councilQuestion;
        setPendingCouncilQuestionSync(cq3);
        setCouncilCardStateSync(initialCardState(cq3));
        // Task 2.2c — emit askcard-open in branch 3 (agent-mode only).
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-open",
            questionId: cq3.questionId,
            question: cq3.question,
            phase: cq3.phase ?? "clarify",
            optionCount: cq3.options?.length ?? 0,
            defaultIndex: cq3.defaultIndex,
          });
        } catch {
          /* best-effort */
        }
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "askcard_open",
          data: {
            questionId: cq3.questionId,
            question: cq3.question,
            phase: cq3.phase ?? "clarify",
            optionCount: cq3.options?.length ?? 0,
            defaultIndex: cq3.defaultIndex,
            optionLabels: cq3.options?.map((o) => o.label),
            recommendedLabel: cq3.options?.[cq3.defaultIndex ?? 0]?.label,
          },
        });
      }
      if (chunk.type === "council_question_withdrawn" && chunk.councilQuestionWithdrawn) {
        loopAppender.finish();
        const cqw3 = chunk.councilQuestionWithdrawn;
        if (pendingCouncilQuestionRef.current?.questionId === cqw3.questionId) {
          setPendingCouncilQuestionSync(null);
          setCouncilCardStateSync(null);
          clearInterCardHeartbeat();
        }
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last?.type === "assistant") {
            return [...prev.slice(0, -1), { ...last, content: `${last.content ?? ""}\n  ⚠ ${cqw3.notice}\n` }];
          }
          return [...prev, buildAssistantEntry(`\n  ⚠ ${cqw3.notice}\n`)];
        });
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "askcard-withdrawn",
            questionId: cqw3.questionId,
            reason: cqw3.reason,
            notice: cqw3.notice,
          });
        } catch {
          /* best-effort */
        }
        logUIInteraction(agent.getSessionId() ?? undefined, {
          subtype: "askcard_withdrawn",
          data: { questionId: cqw3.questionId, reason: cqw3.reason, notice: cqw3.notice },
        });
      }
      if (chunk.type === "council_preflight" && chunk.councilPreflight) {
        loopAppender.finish();
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last?.type === "assistant") {
            return [...prev.slice(0, -1), { ...last, content: (last.content ?? "") + (chunk.content ?? "") }];
          }
          return prev;
        });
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
        // Task 2.2b — emit council-speaker in branch 3 (agent-mode only).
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
        const cp3 = chunk.councilPhase;
        setCouncilPhases((prev) => upsertPhase(prev, cp3));
        // Task 2.2 — emit council-step in branch 3 (agent-mode only).
        try {
          agentRuntime?.emitEvent({
            t: "event",
            kind: "council-step",
            phaseId: cp3.phaseId,
            phaseKind: cp3.kind,
            state: cp3.state,
            label: cp3.label,
            elapsedMs: cp3.elapsedMs,
          });
        } catch {
          /* best-effort */
        }
      }
      if (chunk.type === "experience_warning" || chunk.type === "experience_injected") {
        recordInternalExperience(chunk);
      }
      if (chunk.type === "done") break;
      // C (latency UX): re-arm the inter-chunk heartbeat so the long
      // silent gaps BETWEEN council phases (planDebate, each debate
      // pair call, synthesis — 30-60s each on a slow provider) show a
      // ticking "⏳ Council working… elapsed Ns" instead of a
      // frozen-looking UI. The next chunk clears it at the top of the
      // loop (clearInterCardHeartbeat), and finally clears it on exit.
      startInterCardHeartbeat("Council working");
    }
    loopAppender.finish();
  } catch (e: unknown) {
    loopAppender.finish();
    setMessages((prev) => [...prev, buildAssistantEntry(`Council error: ${e}`)]);
  } finally {
    loopAppender.dispose();
    // Clear council ephemeral UI so the assistant message (containing
    // synthesis output + stats) becomes the bottommost visible content.
    // Without this, the persisted timeline AND the append-only debate
    // block (turns/rounds/info cards) hide the final result and pin a
    // stale debate to the sticky-bottom log, swallowing later messages.
    // clearLiveTurnUi tears down every council ephemeral array, not
    // just phases — matching the normal turn path's teardown.
    clearLiveTurnUi();
    setCouncilStatuses([]);
    councilDoneAtRef.current.clear();
    // Stop any orphaned inter-card heartbeat so a finished/cancelled
    // run doesn't keep ticking "Waiting for next phase…".
    clearInterCardHeartbeat();
    // Release the processing flag re-armed before the run so the
    // composer returns to idle and a subsequent turn isn't blocked.
    // Drains the follow-up queue too (see the /ideal finally above).
    finishTurnProcessing();
  }
}
