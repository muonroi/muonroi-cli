/**
 * app-view/council-rail-model.ts — one job: derive the council rail / scoreboard / watchlist model App
 * renders from the view model and App's view state (pure: no hooks, no JSX). Split in two around
 * useWatchlistBaseline, which App calls between them so its hook order is unchanged: deriveCouncilRailModel
 * (progress line, rail rows and stage, layout, banner inputs, scoreboard rows/roster/progress, dissent,
 * stance selection and quote, watchlist state) and deriveWatchlistEntries.
 * App's statements, moved verbatim; params keep their original names. The `let` bindings it returns are
 * not reassigned after the call (checked).
 */
import { buildWatchlist, watchlistStateFrom, type WatchlistState } from "../components/council-watchlist.js";
import type {
  AgentMode,
  CouncilMessage,
  CouncilMetaPatch,
  CouncilPhaseEvent,
  CouncilQuestionData,
  CouncilRoundRecord,
  CouncilStanceRow,
  CouncilStatusData,
} from "../../types/index.js";
import { isCouncilSurfaceEnabled } from "../../workflow/flags.js";
import { resolveCouncilLayout, resolveCouncilRailWidth } from "../components/council-surface.js";
import type { ContextRailRow, ContextRailStage } from "../components/context-rail.js";
import { buildStageDividerTitle, buildStageRows, type SprintStageInfo } from "../components/sprint-stage.js";
import { collectDissent, pickStanceQuote } from "../components/council-stance-matrix.js";
import type { CouncilCardState } from "../components/council-question-card.js";
import type { SprintProgressSegment } from "../../state/status-bar-store.js";

export interface CouncilRailModelInput {
  councilConvene: string | null;
  councilMessages: CouncilMessage[];
  councilMeta: CouncilMetaPatch;
  councilPhases: CouncilPhaseEvent[];
  councilRounds: CouncilRoundRecord[];
  councilStatuses: CouncilStatusData[];
  modeInfo: { id: AgentMode; label: string; color: string };
  model: string;
  nowTick: number;
  pendingCouncilQuestion: CouncilQuestionData | null;
  preflightCardState: CouncilCardState | null;
  scrollLockedAway: boolean;
  sessionId: string | null;
  sprintSeg: SprintProgressSegment | undefined;
  sprintStage: SprintStageInfo | null;
  stageActivity: readonly string[];
  stanceCell: { row: number; col: number };
  stanceMatrixOpen: boolean;
  width: number;
}

export function deriveCouncilRailModel(params: CouncilRailModelInput) {
  const {
    councilConvene,
    councilMessages,
    councilMeta,
    councilPhases,
    councilRounds,
    councilStatuses,
    modeInfo,
    model,
    nowTick,
    pendingCouncilQuestion,
    preflightCardState,
    scrollLockedAway,
    sessionId,
    sprintSeg,
    sprintStage,
    stageActivity,
    stanceCell,
    stanceMatrixOpen,
    width,
  } = params;
  const { councilProgressLine, roundBudget } = describeRoundProgress({ councilMeta, councilRounds });

  // Council surface layout resolved early so the fixed rail META can shed the
  // per-criterion outcome rows into the scrollable DETAIL region (two-pane only)
  // — that 5-row block is the main thing squeezing DETAIL. The one-line Outcome
  // summary stays in META; the sticky banner also pins the outcome count.
  const councilTwoPaneRail = isCouncilSurfaceEnabled() && resolveCouncilLayout(width) === "two-pane";
  // Outcome criteria captured for reuse by the banner (counts) + DETAIL (list).
  let outcomeCriteria: string[] = [];
  let outcomeMet: boolean[] = [];
  // Fixed identity block — rows that rarely change during a run.
  const railRows: ContextRailRow[] = [
    { label: "Session", value: sessionId ? sessionId.slice(0, 12) : "—" },
    { label: "Mode", value: modeInfo?.label ?? "—" },
    { label: "Model", value: model ?? "—" },
  ];
  if (councilMeta?.leader) railRows.push({ label: "Leader", value: councilMeta.leader });

  // Stage block (active sprint stage) — replaces the full council row dump so
  // the narrow rail stays readable ("gọn, mịn").
  let railStage: ContextRailStage | null = null;
  if (sprintStage) {
    const metaCrits = councilMeta?.successCriteria ?? [];
    const rawMet = councilMeta?.criteriaMet ?? [];
    const met = rawMet.length === metaCrits.length ? rawMet : [];
    railStage = {
      title: buildStageDividerTitle(sprintStage, sprintSeg),
      rows: buildStageRows({
        info: sprintStage,
        sprint: sprintSeg,
        councilProgress: councilProgressLine,
        topic: sprintStage.stage === "planning" ? (councilMeta?.topic ?? null) : null,
        criteriaSummary:
          sprintStage.stage === "planning" && metaCrits.length > 0
            ? `${met.filter(Boolean).length}/${metaCrits.length} criteria met`
            : null,
        lastActivity: stageActivity[stageActivity.length - 1] ?? null,
        now: nowTick,
      }),
    };
  }

  // Classic council metadata rows (P3) — only when NO sprint stage is active
  // (pure /council debates keep the detailed view; during a sprint the stage
  // block above carries the live signal and these rows are dropped, not
  // truncated).
  if (!sprintStage && councilMeta?.topic) {
    const t = councilMeta.topic.trim();
    railRows.push({ label: "Topic", value: t.length > 90 ? `${t.slice(0, 89)}…` : t });
  }
  // B2: the pinned OUTCOME — the exact criteria the debate is graded against,
  // with live ✓ (met) / ○ (pending) per criterion. Pinned beside Topic so the
  // user always sees WHAT "criteria met" refers to. `criteriaMet` is index-
  // aligned to `successCriteria` (may be shorter/absent before the first eval).
  if (!sprintStage && councilMeta?.successCriteria?.length) {
    const crits = councilMeta.successCriteria;
    // Defense-in-depth: only trust criteriaMet when it is index-aligned to the
    // current criteria (same length). A count mismatch means it is stale from a
    // prior council (upsert-merge leak) — treat as all-not-met rather than paint
    // wrong ✓ marks. index.ts also emits a count-matched all-false reset.
    const rawMet = councilMeta.criteriaMet ?? [];
    const met = rawMet.length === crits.length ? rawMet : [];
    const metCount = met.filter(Boolean).length;
    outcomeCriteria = crits;
    outcomeMet = met;
    railRows.push({ label: "Outcome", value: `${metCount}/${crits.length} criteria met` });
    // In the two-pane surface the per-criterion ✓/○ rows live in the scrollable
    // DETAIL region (councilOutcomeNode) so they don't starve DETAIL; the legacy
    // rail keeps them inline in META.
    if (!councilTwoPaneRail)
      crits.forEach((c, i) => {
        const mark = met[i] ? "✓" : "○";
        const text = c.trim();
        railRows.push({ label: "", value: `  ${mark} ${text.length > 64 ? `${text.slice(0, 63)}…` : text}` });
      });
  }
  if (!sprintStage && councilMeta?.panel?.length) {
    railRows.push({ label: "Panel", value: `${councilMeta.panel.length} (${councilMeta.panel.join(", ")})` });
  }
  // Round budget is a CEILING the leader may stop under once the panel converges
  // — not a commitment to run that many. Label it as a budget so it doesn't read
  // as "3 of 3 done" next to a Progress row that stopped early.
  if (!sprintStage && roundBudget !== undefined) {
    const upTo =
      typeof councilMeta?.roundCeiling === "number" && councilMeta.roundCeiling > roundBudget
        ? ` (up to ${councilMeta.roundCeiling})`
        : "";
    railRows.push({ label: "Round budget", value: `${roundBudget} max${upTo}` });
  }
  if (!sprintStage && councilMeta?.researchMode !== undefined) {
    railRows.push({ label: "Research", value: councilMeta.researchMode ? "on" : "off" });
  }
  if (!sprintStage && councilMeta?.costAware) railRows.push({ label: "Cost-aware", value: "on" });
  // Live debate progress — current round vs budget + its outcome/decision, so the
  // rail reflects debate STATE. A `stop` before the budget is an EARLY convergence,
  // not a truncation — say so explicitly to resolve the "3 planned but 1 ran" look.
  // During a sprint the planning stage block carries the same line instead.
  if (!sprintStage && councilProgressLine) {
    railRows.push({ label: "Progress", value: councilProgressLine });
  }
  // Planned round count for the dimmed placeholders — the hard ceiling if the
  // leader may extend, else the budget. Rounds beyond what has started render as
  // "pending" so the full planned shape is visible up front.
  const plannedRounds =
    typeof councilMeta?.roundCeiling === "number"
      ? councilMeta.roundCeiling
      : typeof councilMeta?.roundBudget === "number"
        ? councilMeta.roundBudget
        : undefined;

  // ── Council surface (Concept 4, flag MUONROI_COUNCIL_SURFACE) ─────────────
  // When enabled, the transcript + a SECTIONED rail (NOW liveness / meta /
  // phases / rounds) mount as a self-reflowing surface: two panes at ≥96 cols,
  // a one-line council-strip banner below. Honest data only — the NOW block and
  // strip read the live council_status liveness that is already tracked; there
  // is no per-role cost section because that data does not exist in state.
  const councilSurfaceActive = isCouncilSurfaceEnabled();
  const councilLayout = resolveCouncilLayout(width);
  const councilTwoPane = councilSurfaceActive && councilLayout === "two-pane";
  const councilStripMode = councilSurfaceActive && councilLayout === "strip";
  const councilSurfaceRailWidth = resolveCouncilRailWidth(width);
  // Latest live phase status (state start|tick) drives the liveness meter.
  const liveCouncilStatus =
    [...councilStatuses].reverse().find((s) => s.state === "start" || s.state === "tick") ?? null;
  const councilRoundLabel = councilRounds.length > 0 ? `r${councilRounds[councilRounds.length - 1]!.round}` : null;
  // A blocking clarification/preflight card is a human-wait, NOT a stall.
  const councilWaiting = !!pendingCouncilQuestion || !!preflightCardState;
  const activeCouncilPhaseLabel = councilPhases.find((p) => p.state === "active")?.label ?? null;
  const councilSurfaceTitle = sprintStage ? `SPRINT · Council` : "Council";
  // ── Sticky banner (top of main pane) + DETAIL outcome list (two-pane) ──────
  // The banner replaces the stripped preamble noise with a phase-aware pin.
  const outcomeMetCount = outcomeMet.filter(Boolean).length;
  const councilLastRound = councilRounds.length > 0 ? councilRounds[councilRounds.length - 1]! : null;
  const councilHasSynthesis = councilMessages.some((m) => m.kind === "synthesis");
  // Honest synthesis-phase decision from the last round's leader verdict — not a
  // fabricated post-debate action (the UI has no clean IMPLEMENT/CONTINUE signal).
  const councilDecision = councilHasSynthesis
    ? councilLastRound?.leaderDecision === "aborted"
      ? "ended early"
      : councilLastRound?.leaderDecision === "circuit-break"
        ? "stopped"
        : "converged"
    : null;
  const councilActive =
    councilConvene !== null || councilRounds.length > 0 || outcomeCriteria.length > 0 || !!councilMeta?.topic;
  // Per-criterion ✓/○ list relocated from the fixed rail META into scrollable
  // DETAIL (two-pane) so it no longer squeezes DETAIL to a sliver.
  //
  // Superseded by the scoreboard (design 2A), which renders the same criteria
  // at the TOP of the rail and adds the stance sigils. Suppressed rather than
  // deleted so the DETAIL list is still the fallback when the scoreboard has
  // nothing to draw (no criteria and no ledger — e.g. a council that failed
  // before its first turn).
  const scoreboardOwnsCriteria = councilActive && outcomeCriteria.length > 0;
  // ── Scoreboard rail body (design 2A) ──────────────────────────────────────
  // Inverts the old rail's priority: the nine rows that never change after the
  // run starts fold into ONE collapsed `▸ Run config`, and the live scoreboard
  // (criteria + who is on which side, panel ledger, next decision) takes the
  // top. Built here because every input already lives in this scope.
  //
  // Static-vs-live is decided by LABEL, not by push order, so a future row
  // lands in the right half by naming rather than by position.
  const RUN_CONFIG_LABELS = new Set([
    "Session",
    "Mode",
    "Model",
    "Leader",
    "Topic",
    "Panel",
    "Round budget",
    "Research",
    "Cost-aware",
  ]);
  const runConfigRows = railRows.filter((r) => RUN_CONFIG_LABELS.has(r.label));
  const { scoreboardStanceRows, councilLedger, scoreboardRoster, spokenThisRound, scoreboardProgress } =
    deriveScoreboard({ councilMeta, councilMessages, councilPhases }, outcomeCriteria, outcomeMet, councilLastRound);

  const runConfigSummary = [
    sessionId ? sessionId.slice(0, 12) : null,
    councilMeta?.leader ?? model ?? null,
    councilLedger.length > 0 ? `$${councilLedger.reduce((sum, e) => sum + (e.usd || 0), 0).toFixed(2)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const { councilDissent, stanceSelection, stanceQuote, contestedRoles } = deriveStanceSelection(
    { stanceMatrixOpen, stanceCell, councilMessages },
    scoreboardStanceRows,
    scoreboardRoster,
  );

  // 2C — the "While you were away" band. Only armed while the transcript is
  // scroll-locked away AND a council is live: outside those two, "what changed"
  // is not a question the user has.
  const watchlistArmed = councilActive && scrollLockedAway;
  const watchlistNow = watchlistStateFrom(
    scoreboardStanceRows,
    scoreboardRoster,
    councilLedger.reduce((sum, e) => sum + (e.usd || 0), 0),
    councilMessages.filter((m) => m.kind === "debate").length,
  );
  return {
    roundBudget,
    outcomeCriteria,
    outcomeMet,
    railRows,
    railStage,
    plannedRounds,
    councilSurfaceActive,
    councilLayout,
    councilTwoPane,
    councilStripMode,
    councilSurfaceRailWidth,
    liveCouncilStatus,
    councilRoundLabel,
    councilWaiting,
    activeCouncilPhaseLabel,
    councilSurfaceTitle,
    outcomeMetCount,
    councilLastRound,
    councilDecision,
    councilActive,
    scoreboardOwnsCriteria,
    runConfigRows,
    scoreboardStanceRows,
    councilLedger,
    scoreboardRoster,
    spokenThisRound,
    scoreboardProgress,
    runConfigSummary,
    councilDissent,
    stanceSelection,
    stanceQuote,
    contestedRoles,
    watchlistArmed,
    watchlistNow,
  };
}

export interface WatchlistEntriesInput {
  scoreboardStanceRows: CouncilStanceRow[];
  watchlistBaseline: { state: WatchlistState; at: number } | null;
  watchlistNow: WatchlistState;
}

export function deriveWatchlistEntries(params: WatchlistEntriesInput) {
  const { scoreboardStanceRows, watchlistBaseline, watchlistNow } = params;
  const watchlistEntries = watchlistBaseline
    ? buildWatchlist(
        watchlistBaseline.state,
        watchlistNow,
        Object.fromEntries(scoreboardStanceRows.map((r) => [r.criterion, r.split])),
      )
    : [];

  return { watchlistEntries };
}

function describeRoundProgress({
  councilMeta,
  councilRounds,
}: Pick<CouncilRailModelInput, "councilMeta" | "councilRounds">) {
  // Live council progress line (shared by the classic Progress row and the
  // planning stage block).
  const roundBudget = typeof councilMeta?.roundBudget === "number" ? councilMeta.roundBudget : undefined;
  let councilProgressLine: string | null = null;
  if (councilRounds.length > 0) {
    const last = councilRounds[councilRounds.length - 1];
    const parts = [roundBudget ? `Round ${last.round}/${roundBudget}` : `Round ${last.round}`];
    if (last.state === "running") parts.push("running");
    if (typeof last.criteriaTotal === "number" && last.criteriaTotal >= 0) {
      parts.push(`${last.criteriaMet ?? 0}/${last.criteriaTotal} met`);
    }
    if (last.state === "done") {
      if (last.leaderDecision === "stop") {
        parts.push(roundBudget && last.round < roundBudget ? "converged — stopped early" : "converged");
      } else if (last.leaderDecision && last.leaderDecision !== "eval-unavailable") {
        parts.push(last.leaderDecision);
      }
    }
    councilProgressLine = parts.join(" · ");
  }

  return { councilProgressLine, roundBudget };
}

function deriveScoreboard(
  {
    councilMeta,
    councilMessages,
    councilPhases,
  }: Pick<CouncilRailModelInput, "councilMeta" | "councilMessages" | "councilPhases">,
  outcomeCriteria: string[],
  outcomeMet: boolean[],
  councilLastRound: CouncilRoundRecord | null,
) {
  // Stance rows come from the leader's per-round grading. Before the first
  // evaluation lands there are none — fall back to the pinned criteria with an
  // EMPTY stance map so the rail still lists what the debate is graded against
  // and every panelist reads as "has not spoken" (never as agreement).
  const scoreboardStanceRows: CouncilStanceRow[] = councilMeta?.stanceRows?.length
    ? councilMeta.stanceRows
    : outcomeCriteria.map((c, i) => ({ criterion: c, met: !!outcomeMet[i], stances: {} }));
  const councilLedger = councilMeta?.panelLedger ?? [];
  // Roster for the sigil columns: prefer the roles that have actually spoken
  // (ledger order == first-seen order == palette slot order), falling back to
  // the announced panel before the first turn settles.
  const scoreboardRoster =
    councilLedger.length > 0
      ? councilLedger.filter((e) => e.role !== "leader").map((e) => e.role)
      : (councilMeta?.panel ?? []);
  // Who has already spoken in the LIVE round — drives "Next decision".
  const liveRoundNumber = councilLastRound?.state === "running" ? councilLastRound.round : null;
  const liveRoundTurns =
    liveRoundNumber === null ? [] : councilMessages.filter((m) => m.kind === "debate" && m.round === liveRoundNumber);
  const spokenThisRound =
    liveRoundNumber === null ? [] : Array.from(new Set(liveRoundTurns.map((m) => m.speaker.role)));
  // 2A header — position against the plan + turns landed this round. Sourced
  // from the round's own phase event, the only place carrying a start stamp.
  const liveRoundStartedAt =
    liveRoundNumber === null
      ? null
      : (councilPhases.find((p) => p.phaseId === `phase:round-${liveRoundNumber}`)?.startedAt ?? null);
  const scoreboardProgress =
    liveRoundNumber === null || !councilLastRound
      ? null
      : {
          round: liveRoundNumber,
          budget: councilMeta?.roundBudget ?? null,
          ceiling: councilMeta?.roundCeiling ?? null,
          emergent: councilLastRound.emergent,
          startedAt: liveRoundStartedAt,
          turnsDone: liveRoundTurns.length,
          turnsExpected: councilLastRound.turnsExpected ?? null,
        };
  return { scoreboardStanceRows, councilLedger, scoreboardRoster, spokenThisRound, scoreboardProgress };
}

function deriveStanceSelection(
  {
    stanceMatrixOpen,
    stanceCell,
    councilMessages,
  }: Pick<CouncilRailModelInput, "stanceMatrixOpen" | "stanceCell" | "councilMessages">,
  scoreboardStanceRows: CouncilStanceRow[],
  scoreboardRoster: string[],
) {
  // Panelists who ended the run still opposing — the conclusion card's Dissent
  // section. Derived from the SAME stance rows the rail and matrix render, so
  // the verdict cannot claim a consensus the matrix contradicts.
  const councilDissent = collectDissent(scoreboardStanceRows, scoreboardRoster);
  // S4 — the selected cell and the passage behind it. Clamped HERE as well as in
  // the reducer, because the roster can shrink between keypresses (a panelist
  // dropped by the circuit breaker) and a stale column would read another
  // panelist's stance under the wrong name.
  const stanceSelection =
    stanceMatrixOpen && scoreboardStanceRows.length > 0 && scoreboardRoster.length > 0
      ? {
          row: Math.max(0, Math.min(stanceCell.row, scoreboardStanceRows.length - 1)),
          col: Math.max(0, Math.min(stanceCell.col, scoreboardRoster.length - 1)),
        }
      : null;
  const stanceQuote = stanceSelection
    ? pickStanceQuote({
        criterion: scoreboardStanceRows[stanceSelection.row]?.criterion ?? "",
        role: scoreboardRoster[stanceSelection.col] ?? "",
        mark: scoreboardStanceRows[stanceSelection.row]?.stances[scoreboardRoster[stanceSelection.col] ?? ""] ?? null,
        turns: councilMessages
          .filter((m) => m.kind === "debate")
          .map((m) => ({ role: m.speaker.role, text: m.text, round: m.round, model: m.speaker.model })),
      })
    : null;
  // Roles holding an unresolved objection on ANY criterion — marks their turns
  // `◐ contested` in the transcript, so the disagreement is visible where it was
  // argued rather than only in the rail's aggregate.
  const contestedRoles = new Set(councilDissent.map((d) => d.role));
  return { councilDissent, stanceSelection, stanceQuote, contestedRoles };
}
