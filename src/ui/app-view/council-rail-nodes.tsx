/**
 * app-view/council-rail-nodes.tsx — one job: build the council surface's element nodes App places in its
 * layout: phase timeline, rounds, detail cards, banner, outcome list, agent activities, watchlist,
 * scoreboard, the two-pane rail and the strip. Element builders, not components: they create exactly the
 * elements App created, so the rendered (and harness-visible Semantic) tree is unchanged.
 * App's statements, moved verbatim; params keep their original names.
 */
import { Semantic } from "@muonroi/agent-harness-opentui";
import { CouncilPhaseTimeline } from "../components/council-phase-timeline.js";
import { isRoundGroupsEnabled } from "../../workflow/flags.js";
import { CouncilRailRounds } from "../components/council-rail-rounds.js";
import { ProductStatusCard } from "../cards/product-status-card.js";
import { CouncilStatusList } from "../components/council-status-list.js";
import { CouncilInfoCardView } from "../components/council-info-card.js";
import { AgentRailActivities } from "../components/agent-rail-activities.js";
import { CouncilBanner } from "../components/council-banner.js";
import { CouncilWatchlist, type WatchlistEntry, type WatchlistState } from "../components/council-watchlist.js";
import { CouncilScoreboard, countOpenSplits } from "../components/council-scoreboard.js";
import { CouncilRail } from "../components/council-rail.js";
import { CouncilStrip } from "../components/council-strip.js";
import type { AgentActivity } from "../utils/agent-activities.js";
import type {
  CouncilInfoCard,
  CouncilMetaPatch,
  CouncilPanelLedgerEntry,
  CouncilPhaseEvent,
  CouncilRoundRecord,
  CouncilStanceRow,
  CouncilStatusData,
} from "../../types/index.js";
import type { ProductStatusCardData } from "../../product-loop/types.js";
import type { ContextRailRow, ContextRailStage } from "../components/context-rail.js";
import type { RoleStyle } from "../components/role-palette.js";
import type { Dispatch, SetStateAction } from "react";
import type { SprintStageInfo } from "../components/sprint-stage.js";

export interface CouncilRailNodesInput {
  activeCouncilPhaseLabel: string | null;
  agentActivities: AgentActivity[];
  councilActive: boolean;
  councilConvene: string | null;
  councilDecision: string | null;
  councilInfoCards: CouncilInfoCard[];
  councilLastRound: CouncilRoundRecord | null;
  councilLedger: CouncilPanelLedgerEntry[];
  councilMeta: CouncilMetaPatch;
  councilPhases: CouncilPhaseEvent[];
  councilRoundLabel: string | null;
  councilRounds: CouncilRoundRecord[];
  councilStatuses: CouncilStatusData[];
  councilSurfaceRailWidth: number;
  councilSurfaceTitle: string;
  councilTranscriptExpanded: boolean;
  councilTwoPane: boolean;
  councilWaiting: boolean;
  liveCouncilStatus: CouncilStatusData | null;
  openJobsModal: () => void;
  outcomeCriteria: string[];
  outcomeMet: boolean[];
  outcomeMetCount: number;
  plannedRounds: number | undefined;
  productStatus: ProductStatusCardData | null;
  railRows: ContextRailRow[];
  railStage: ContextRailStage | null;
  railWidth: number;
  resolveStyle: (role: string) => RoleStyle;
  roundBudget: number | undefined;
  runConfigExpanded: boolean;
  runConfigRows: ContextRailRow[];
  runConfigSummary: string;
  scoreboardOwnsCriteria: boolean;
  scoreboardProgress: {
    round: number;
    budget: number | null;
    ceiling: number | null;
    emergent: boolean;
    startedAt: number | null;
    turnsDone: number;
    turnsExpected: number | null;
  } | null;
  scoreboardRoster: string[];
  scoreboardStanceRows: CouncilStanceRow[];
  selectedActivityId: string | null;
  selectedRound: number | null;
  sessionId: string | null;
  setRunConfigExpanded: Dispatch<SetStateAction<boolean>>;
  setSelectedActivityId: Dispatch<SetStateAction<string | null>>;
  setSelectedRound: Dispatch<SetStateAction<number | null>>;
  setWatchlistCleared: Dispatch<SetStateAction<number>>;
  spokenThisRound: string[];
  sprintStage: SprintStageInfo | null;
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
  watchlistBaseline: { state: WatchlistState; at: number } | null;
  watchlistEntries: WatchlistEntry[];
  width: number;
}

export function buildCouncilRailNodes(params: CouncilRailNodesInput) {
  const {
    activeCouncilPhaseLabel,
    agentActivities,
    councilActive,
    councilConvene,
    councilDecision,
    councilInfoCards,
    councilLastRound,
    councilLedger,
    councilMeta,
    councilPhases,
    councilRoundLabel,
    councilRounds,
    councilStatuses,
    councilSurfaceRailWidth,
    councilSurfaceTitle,
    councilTranscriptExpanded,
    councilTwoPane,
    councilWaiting,
    liveCouncilStatus,
    openJobsModal,
    outcomeCriteria,
    outcomeMet,
    outcomeMetCount,
    plannedRounds,
    productStatus,
    railRows,
    railStage,
    railWidth,
    resolveStyle,
    roundBudget,
    runConfigExpanded,
    runConfigRows,
    runConfigSummary,
    scoreboardOwnsCriteria,
    scoreboardProgress,
    scoreboardRoster,
    scoreboardStanceRows,
    selectedActivityId,
    selectedRound,
    sessionId,
    setRunConfigExpanded,
    setSelectedActivityId,
    setSelectedRound,
    setWatchlistCleared,
    spokenThisRound,
    sprintStage,
    t,
    watchlistBaseline,
    watchlistEntries,
    width,
  } = params;
  // Council metadata cards (phase timeline, product-status, statuses, info cards
  // like Clarified Spec / Discussion Brief / Debate Plan). Rendered INLINE in the
  // transcript when the rail is off, or hoisted into the rail when it is on — so
  // metadata stops pushing the live debate off screen. `cols` sizes the info
  // cards to whichever container holds them.
  // `opts.hideRounds` — the rail hides the detailed per-round breakdown while a
  // sprint stage other than planning is active (the stage block already carries
  // the compact live signal; a full round list is planning-time detail).
  // The council rail content, split into named sections so the Concept-4/1 mix
  // rail (CouncilRail) can wrap each in its own titled `── SECTION ──` rule.
  const councilPhasesNode = () =>
    councilPhases.length > 0 ? (
      <Semantic id="council-phases" role="listbox" name="Council Phases">
        <CouncilPhaseTimeline phases={councilPhases} theme={t} expanded={councilTranscriptExpanded} />
      </Semantic>
    ) : null;
  const councilRoundsNode = (cols: number, opts?: { hideRounds?: boolean }) =>
    !opts?.hideRounds && isRoundGroupsEnabled() && councilRounds.length > 0 ? (
      <CouncilRailRounds
        rounds={councilRounds}
        selected={selectedRound}
        onSelect={setSelectedRound}
        width={cols}
        theme={t}
        plannedTotal={plannedRounds}
      />
    ) : null;
  const councilDetailNode = (cols: number) => (
    <>
      {productStatus && <ProductStatusCard data={productStatus} theme={t} />}
      {councilStatuses.length > 0 && (
        <Semantic id="council-status" role="listbox" name="Council Status">
          <CouncilStatusList statuses={councilStatuses} theme={t} sessionId={sessionId ?? undefined} />
        </Semantic>
      )}
      {councilInfoCards.map((card, idx) => (
        <Semantic
          key={`sem-info-${idx}-${card.title}`}
          id={`council-card-${idx}`}
          role="listitem"
          name={card.title || `Council card ${idx}`}
        >
          <CouncilInfoCardView key={`info-card-${idx}-${card.title}`} card={card} terminalCols={cols} theme={t} />
        </Semantic>
      ))}
    </>
  );
  // Flat composition preserved for the legacy (non-surface) rail + inline paths.
  const renderCouncilMeta = (cols: number, opts?: { hideRounds?: boolean }) => (
    <>
      {councilPhasesNode()}
      {councilDetailNode(cols)}
      {councilRoundsNode(cols, opts)}
    </>
  );
  const agentActivitiesNode = (
    <AgentRailActivities
      activities={agentActivities}
      selected={selectedActivityId}
      onSelect={setSelectedActivityId}
      onOpenJobs={openJobsModal}
      width={councilTwoPane ? councilSurfaceRailWidth : railWidth}
      t={t}
    />
  );
  const councilBannerNode =
    councilTwoPane && councilActive ? (
      <CouncilBanner
        title={councilSurfaceTitle}
        convene={councilConvene}
        criteriaTotal={outcomeCriteria.length}
        criteriaMet={outcomeMetCount}
        roundCurrent={councilLastRound ? councilLastRound.round : null}
        roundTotal={roundBudget}
        phaseLabel={activeCouncilPhaseLabel}
        status={liveCouncilStatus}
        waiting={councilWaiting}
        decision={councilDecision}
        width={width - councilSurfaceRailWidth}
        theme={t}
      />
    ) : null;
  const councilOutcomeNode =
    councilTwoPane && outcomeCriteria.length > 0 && !scoreboardOwnsCriteria ? (
      <Semantic
        id="council-outcome"
        // @ts-expect-error "list" is not a KnownRole (agent-harness-core protocol.ts); recorded in the
        // 2026-12-20 split plan, kept as-is because the role is part of the harness tree.
        role="list"
        name="Outcome criteria"
      >
        <box flexDirection="column" flexShrink={0}>
          {outcomeCriteria.map((c, i) => {
            const text = c.trim();
            return (
              <text key={`crit-${i}-${text.slice(0, 12)}`} fg={outcomeMet[i] ? t.diffAddedFg : t.textMuted}>
                {`${outcomeMet[i] ? "✓" : "○"} ${text.length > 48 ? `${text.slice(0, 47)}…` : text}`}
              </text>
            );
          })}
        </box>
      </Semantic>
    ) : null;
  const councilWatchlistNode =
    watchlistEntries.length > 0 ? (
      <CouncilWatchlist
        entries={watchlistEntries}
        since={watchlistBaseline?.at ?? null}
        width={councilSurfaceRailWidth}
        theme={t}
        onDismiss={() => setWatchlistCleared((n) => n + 1)}
      />
    ) : null;
  const councilScoreboardNode =
    councilActive && (scoreboardStanceRows.length > 0 || councilLedger.length > 0 || scoreboardProgress) ? (
      <CouncilScoreboard
        width={councilSurfaceRailWidth}
        theme={t}
        stanceRows={scoreboardStanceRows}
        roster={scoreboardRoster}
        resolveStyle={resolveStyle}
        ledger={councilLedger}
        activeRole={liveCouncilStatus?.role ?? null}
        spokenThisRound={spokenThisRound}
        criteriaTotal={outcomeCriteria.length}
        runConfigRows={runConfigRows}
        runConfigSummary={runConfigSummary}
        runConfigExpanded={runConfigExpanded}
        onToggleRunConfig={() => setRunConfigExpanded((v) => !v)}
        progress={scoreboardProgress}
      />
    ) : null;
  const councilRailNode = (
    <CouncilRail
      width={councilSurfaceRailWidth}
      theme={t}
      scoreboardNode={councilScoreboardNode}
      watchlistNode={councilWatchlistNode}
      status={liveCouncilStatus}
      roundLabel={councilRoundLabel}
      waiting={councilWaiting}
      metaRows={railRows}
      stage={railStage}
      phasesNode={councilPhasesNode()}
      roundsNode={councilRoundsNode(councilSurfaceRailWidth, {
        hideRounds: !!sprintStage && sprintStage.stage !== "planning",
      })}
      detailNode={
        agentActivities.length > 0 ||
        councilOutcomeNode ||
        productStatus ||
        councilStatuses.length > 0 ||
        councilInfoCards.length > 0 ? (
          <>
            {agentActivitiesNode}
            {councilOutcomeNode}
            {councilDetailNode(councilSurfaceRailWidth)}
          </>
        ) : null
      }
    />
  );
  const councilStripNode = (
    <CouncilStrip
      status={liveCouncilStatus}
      waiting={councilWaiting}
      roundLabel={councilRoundLabel}
      phaseLabel={activeCouncilPhaseLabel}
      panel={councilMeta?.panel}
      width={width}
      theme={t}
      criteriaMet={outcomeMetCount}
      criteriaTotal={outcomeCriteria.length}
      openSplits={countOpenSplits(scoreboardStanceRows, scoreboardRoster)}
    />
  );
  return {
    renderCouncilMeta,
    agentActivitiesNode,
    councilBannerNode,
    councilWatchlistNode,
    councilScoreboardNode,
    councilRailNode,
    councilStripNode,
  };
}
