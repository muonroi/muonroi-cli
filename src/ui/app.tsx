import { SemanticProvider } from "@muonroi/agent-harness-opentui";

import { CopyFlashBanner } from "./components/copy-flash-banner.js";
import { useWatchlistBaseline } from "./components/council-watchlist.js";
import { computeMcpRunInfo } from "./components/message-view.js";
import "./slash/route.js";
import "./slash/optimize.js";
import "./slash/discuss.js";
import "./slash/plan.js";
import "./slash/execute.js";
import "./slash/compact.js";
import "./slash/expand.js";
import "./slash/clear.js";
import "./slash/pin.js";
import "./slash/cost.js";
import "./slash/ee.js";
import "./slash/lsp.js";
import "./slash/debug.js";
import "./slash/council.js";
import "./slash/ideal.js";
import "./slash/export.js";
import "./slash/status.js";
import "./slash/ponytail.js";
import "./slash/provider.js";
import type { AppProps } from "./types.js";

export type { AppStartupConfig } from "./types.js";

import { useAppLogic } from "./use-app-logic.js";
import { useAppViewState } from "./app-view/use-app-view-state.js";
import { deriveCouncilRailModel, deriveWatchlistEntries } from "./app-view/council-rail-model.js";
import { buildCouncilRailNodes } from "./app-view/council-rail-nodes.js";
import { ModalsLayer } from "./app-view/modals-layer.js";
import { HomeScreen } from "./app-view/home-screen.js";
import { ChatScreen } from "./app-view/chat-screen.js";

export function App({ agent, startupConfig, initialMessage, onExit, onRelaunch }: AppProps) {
  // The view model, kept whole for the app-view components; App itself reads it destructured.
  const vm = useAppLogic({ agent, startupConfig, initialMessage, onExit, onRelaunch });
  const {
    activeSubagent,
    agentActivities,
    agentRuntime,
    copyFlashId,
    councilInfoCards,
    councilMeta,
    councilConvene,
    councilRounds,
    selectedRound,
    setSelectedRound,
    councilMessages,
    councilTranscriptExpanded,
    councilPhases,
    councilStatuses,
    stanceMatrixOpen,
    stanceCell,
    handleRootMouseDown,
    handleRootMouseUp,
    hasMessages,
    height,
    messages,
    modeInfo,
    model,
    pendingCouncilQuestion,
    preflightCardState,
    productStatus,
    resolveStyle,
    openJobsModal,
    scrollRef,
    scrollLockedAway,
    railVisible,
    sessionId,
    t,
    width,
  } = vm;

  // App view state (app-view/use-app-view-state.ts): the same contiguous run of hooks, same spot.
  const {
    hasActiveToolGroup,
    scrollGeom,
    railActive,
    runConfigExpanded,
    setRunConfigExpanded,
    selectedActivityId,
    setSelectedActivityId,
    watchlistCleared,
    setWatchlistCleared,
    railWidth,
    sprintStage,
    sprintSeg,
    nowTick,
    stageActivity,
  } = useAppViewState({ activeSubagent, agentRuntime, councilPhases, messages, railVisible, scrollRef, width });

  // Council rail model (app-view/council-rail-model.ts): App's pure derivation, moved verbatim.
  const {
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
  } = deriveCouncilRailModel({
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
  });
  const watchlistBaseline = useWatchlistBaseline(watchlistArmed, watchlistNow, watchlistCleared);
  // Watchlist entries since the baseline (app-view/council-rail-model.ts).
  const { watchlistEntries } = deriveWatchlistEntries({ scoreboardStanceRows, watchlistBaseline, watchlistNow });
  // Council rail nodes (app-view/council-rail-nodes.tsx): App's element builders, moved verbatim.
  const {
    renderCouncilMeta,
    agentActivitiesNode,
    councilBannerNode,
    councilWatchlistNode,
    councilScoreboardNode,
    councilRailNode,
    councilStripNode,
  } = buildCouncilRailNodes({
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
  });

  return (
    <SemanticProvider
      registry={
        agentRuntime
          ? agentRuntime.registry
          : { register: () => () => {}, update: () => {}, snapshot: () => ({ nodes: [] }), clear: () => {} }
      }
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: OpenCode-style copy-on-mouse-up on root surface */}
      <box
        width={width}
        height={height}
        backgroundColor={t.background}
        flexDirection="column"
        onMouseUp={handleRootMouseUp}
        onMouseDown={handleRootMouseDown}
      >
        {copyFlashId > 0 ? <CopyFlashBanner t={t} width={width} /> : null}
        {hasMessages ? (
          <ChatScreen
            vm={vm}
            agent={agent}
            agentActivitiesNode={agentActivitiesNode}
            contestedRoles={contestedRoles}
            councilBannerNode={councilBannerNode}
            councilDissent={councilDissent}
            councilLastRound={councilLastRound}
            councilLayout={councilLayout}
            councilLedger={councilLedger}
            councilRailNode={councilRailNode}
            councilScoreboardNode={councilScoreboardNode}
            councilStripMode={councilStripMode}
            councilStripNode={councilStripNode}
            councilSurfaceActive={councilSurfaceActive}
            councilSurfaceRailWidth={councilSurfaceRailWidth}
            councilSurfaceTitle={councilSurfaceTitle}
            councilTwoPane={councilTwoPane}
            councilWatchlistNode={councilWatchlistNode}
            hasActiveToolGroup={hasActiveToolGroup}
            liveCouncilStatus={liveCouncilStatus}
            nowTick={nowTick}
            outcomeCriteria={outcomeCriteria}
            railActive={railActive}
            railRows={railRows}
            railStage={railStage}
            railWidth={railWidth}
            renderCouncilMeta={renderCouncilMeta}
            roundBudget={roundBudget}
            runConfigExpanded={runConfigExpanded}
            runConfigRows={runConfigRows}
            runConfigSummary={runConfigSummary}
            scoreboardProgress={scoreboardProgress}
            scoreboardRoster={scoreboardRoster}
            scoreboardStanceRows={scoreboardStanceRows}
            scrollGeom={scrollGeom}
            setRunConfigExpanded={setRunConfigExpanded}
            setWatchlistCleared={setWatchlistCleared}
            spokenThisRound={spokenThisRound}
            sprintSeg={sprintSeg}
            sprintStage={sprintStage}
            stageActivity={stageActivity}
            stanceQuote={stanceQuote}
            stanceSelection={stanceSelection}
            watchlistBaseline={watchlistBaseline}
            watchlistEntries={watchlistEntries}
          />
        ) : (
          <HomeScreen vm={vm} agent={agent} startupConfig={startupConfig} />
        )}
        <ModalsLayer vm={vm} startupConfig={startupConfig} />
      </box>
    </SemanticProvider>
  );
}

// ApiKeyModal extracted to src/ui/modals/api-key-modal.tsx

export type { McpRunInfo } from "./components/message-view.js";
export { computeMcpRunInfo } from "./components/message-view.js";
