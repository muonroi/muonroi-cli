import { Semantic, SemanticProvider } from "@muonroi/agent-harness-opentui";
import os from "os";
import { isRoundGroupsEnabled } from "../workflow/flags.js";

import { formatSubagentName } from "../utils/subagent-display";
import { SubagentEditorModal, SubagentsBrowserModal } from "./agents-modal";
import { BtwOverlay } from "./components/btw-overlay.js";
import { makePairKey } from "./components/bubble-layout.js";
import { ContextRail } from "./components/context-rail.js";
import { SprintStatusStrip } from "./components/sprint-status-strip.js";
import { CompactProgressCard } from "./components/compact-progress-card.js";
import { CopyFlashBanner } from "./components/copy-flash-banner.js";
import { CouncilDebatePill } from "./components/council-debate-pill.js";
import { CouncilLeaderBubble } from "./components/council-leader-bubble.js";
import { CouncilMessageBubble } from "./components/council-message-bubble.js";
import { CouncilPlaceholderBubble } from "./components/council-placeholder-bubble.js";
import { CouncilQuestionCard } from "./components/council-question-card.js";
import { CouncilScoreboard } from "./components/council-scoreboard.js";
import { CouncilStanceMatrix, stanceVerdictLabel } from "./components/council-stance-matrix.js";
import { CouncilRoundGroup, CouncilRoundsOverview, CouncilRunLedger } from "./components/council-round-group.js";
import { CouncilSynthesisBanner } from "./components/council-synthesis-banner.js";
import { HaltRecoveryCard } from "./components/halt-recovery-card.js";
import { HeroLogo } from "./components/hero-logo.js";
import { InitNewFormCard } from "./components/init-new-form-card.js";
import { JumpToLatestPill } from "./components/jump-to-latest-pill.js";
import { CouncilWatchlist, useWatchlistBaseline } from "./components/council-watchlist.js";
import { computeMcpRunInfo, MessageView } from "./components/message-view.js";
import { internalActivityForDisplay, isInternalActivityTool } from "./utils/internal-activity.js";
import { PointToExistingFormCard } from "./components/point-to-existing-form-card.js";
import { PromptBox } from "./components/prompt-box.js";
import { SessionHeader } from "./components/session-header.js";
import { Toast } from "./components/Toast.js";
import { TaskListPanel } from "./components/task-list-panel.js";
import { DelegationTaskLine, InlineTool, ShimmerText, SubagentTaskLine } from "./components/tool-result-views.js";
import { Markdown } from "./markdown";
import { McpBrowserModal, McpEditorModal } from "./mcp-modal";
import { ApiKeyModal } from "./modals/api-key-modal.js";
import { McpNeedsKeyCard } from "./modals/mcp-needs-key-card.js";
import { buildNeedsKeyActions } from "./needs-key-controller.js";
import { EeConnectCard } from "./modals/ee-connect-card.js";
import { buildEeConnectActions } from "./ee-connect-controller.js";
import { LspSetupCard } from "./modals/lsp-setup-card.js";
import { buildLspSetupLanguages } from "./lsp-setup-controller.js";
import { ConnectModal, TelegramPairModal, TelegramTokenModal } from "./modals/connect-modal.js";
import { ModelPickerModal } from "./modals/model-picker-modal.js";
import { SandboxPickerModal } from "./modals/sandbox-picker-modal.js";
import { SessionPickerModal } from "./modals/session-picker-modal.js";
import { UpdateModal } from "./modals/update-modal.js";
import { PaymentApprovalPanel, WalletPickerModal, WorkerApprovalPanel } from "./modals/wallet-picker-modal.js";
import { PlanQuestionsPanel } from "./plan";
import { JobsModal } from "./modals/jobs-modal.js";
import { ScheduleBrowserModal } from "./schedule-modal";
import { StatusBar } from "./status-bar/index.js";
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
import { CONNECT_CHANNELS } from "./constants.js";
import type { AppProps } from "./types.js";

export type { AppStartupConfig } from "./types.js";

import { buildPreflightQuestion } from "./utils/format.js";
import { toolArgs, toolLabel, tryParseArg } from "./utils/tools.js";

import { useAppLogic } from "./use-app-logic.js";
import { useAppViewState } from "./app-view/use-app-view-state.js";
import { deriveCouncilRailModel, deriveWatchlistEntries } from "./app-view/council-rail-model.js";
import { buildCouncilRailNodes } from "./app-view/council-rail-nodes.js";
import { ModalsLayer } from "./app-view/modals-layer.js";
import { HomeScreen } from "./app-view/home-screen.js";
import { TranscriptLog } from "./app-view/transcript-log.js";

export function App({ agent, startupConfig, initialMessage, onExit, onRelaunch }: AppProps) {
  // The view model, kept whole for the app-view components; App itself reads it destructured.
  const vm = useAppLogic({ agent, startupConfig, initialMessage, onExit, onRelaunch });
  const {
    activeHaltCard,
    activeSubagent,
    activeToast,
    activeToolCalls,
    agentRows,
    agentActivities,
    agentRuntime,
    agentsEditorDraft,
    agentsEditorError,
    agentsEditorField,
    agentsEditorModelIndex,
    agentsEditorSyncKey,
    agentsModalIndex,
    agentsSearchQuery,
    apiKeyError,
    apiKeyInputRef,
    apiKeyPrompt,
    blockPrompt,
    btwState,
    modalKeyboardOwner,
    oauthLogin,
    oauthProviders,
    configuredProviders,
    connectModalIndex,
    contextStats,
    copyFlashId,
    councilCardState,
    councilInfoCards,
    councilMeta,
    councilConvene,
    councilRounds,
    selectedRound,
    setSelectedRound,
    councilMessages,
    councilTranscriptExpanded,
    councilPhases,
    councilPlaceholders,
    councilProgress,
    councilStatuses,
    councilTodoExpanded,
    councilSteerMode,
    stanceMatrixOpen,
    stanceCell,
    expandedTurns,
    toggleTurnExpanded,
    compactRun,
    defaultProvider,
    disabledModels,
    disabledProviders,
    dismissToast,
    editingMcpId,
    editingSubagent,
    expandedMessages,
    filteredModels,
    filteredSlashItems,
    getPartnerLast,
    getSide,
    haltSelectedIndex,
    handlePaste,
    handleRootMouseDown,
    handleRootMouseUp,
    handleSubmit,
    hasMessages,
    height,
    initNewForm,
    inputRef,
    isProcessing,
    isUpdating,
    liveTurnSourceLabel,
    mcpArgsRef,
    mcpCommandRef,
    mcpCwdRef,
    mcpEditorDraft,
    mcpEditorError,
    mcpEditorField,
    mcpEditorSyncKey,
    mcpEnvRef,
    mcpHeadersRef,
    mcpLabelRef,
    mcpModalIndex,
    mcpRows,
    needsKeyError,
    needsKeyIndex,
    needsKeyInputRef,
    needsKeyMode,
    needsKeyQueue,
    submitNeedsKeyKey,
    eeConnectError,
    eeConnectIndex,
    eeConnectInputRef,
    eeConnectMode,
    eeConnectVisible,
    submitEeConnectToken,
    lspSetupCursor,
    lspSetupDetected,
    lspSetupMode,
    lspSetupSelected,
    lspSetupStatuses,
    lspSetupVisible,
    mcpSearchQuery,
    mcpUrlRef,
    messages,
    modeInfo,
    model,
    modelInfo,
    modelPickerFocus,
    modelPickerIndex,
    modelSearchQuery,
    pasteBlocks,
    pendingCouncilPreflight,
    pendingCouncilQuestion,
    pendingPaymentApproval,
    workerApprovalScrollRef,
    planQuestions,
    pointToExistingForm,
    pqs,
    preflightCardState,
    productStatus,
    providerChipIndex,
    providersWithKey,
    queuedMessages,
    reasoningActive,
    reasoningEffortByModel,
    resolveStyle,
    sandboxMode,
    sandboxSettings,
    sandboxSettingsEditBuffer,
    sandboxSettingsEditing,
    sandboxSettingsFocusIndex,
    scheduleModalIndex,
    scheduleRows,
    scheduleSearchQuery,
    jobRows,
    jobsModalIndex,
    jobsExpandedId,
    showJobsModal,
    openJobsModal,
    scrollRef,
    newSinceLock,
    scrollLockedAway,
    railVisible,
    sessionId,
    sessionPickerIndex,
    sessionPickerList,
    sessionTitle,
    showAgentsEditor,
    showAgentsModal,
    showApiKeyModal,
    showConnectModal,
    showCopyBanner,
    showMcpEditor,
    showMcpModal,
    showModelPicker,
    showPlanPanel,
    showSandboxPicker,
    showScheduleModal,
    showSessionPicker,
    showSlashMenu,
    showTelegramPairModal,
    showTelegramTokenModal,
    showUpdateModal,
    showWalletPicker,
    slashInputIsMatched,
    slashMenuIndex,
    slashSearchQuery,
    streamContent,
    streamReasoning,
    subagentInstructionRef,
    subagentNameRef,
    submitApiKey,
    submitMcpEditor,
    submitSubagentEditor,
    submitTelegramPair,
    submitTelegramToken,
    t,
    taskListSnapshot,
    telegramPairError,
    telegramPairInputRef,
    telegramTokenError,
    telegramTokenInputRef,
    typeahead,
    runUpdateFromUi,
    updateInfo,
    updateOutput,
    walletDisplayInfo,
    walletFocusIndex,
    walletSettings,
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
          <box flexGrow={1} flexDirection="column">
            <SessionHeader
              t={t}
              modeInfo={modeInfo}
              sessionTitle={sessionTitle}
              sessionId={sessionId}
              onCopySessionId={showCopyBanner}
            />
            <box
              flexGrow={1}
              paddingBottom={1}
              paddingTop={1}
              paddingLeft={2}
              paddingRight={2}
              gap={1}
              flexDirection={councilStripMode ? "column" : "row"}
            >
              {/* Council surface marker (Concept 4): carries props.layout for the
                  harness and reflows the transcript/rail below. Invisible node. */}
              {councilSurfaceActive && (
                <Semantic
                  id="council-surface"
                  role="region"
                  name={councilSurfaceTitle}
                  props={{ layout: councilLayout, width }}
                />
              )}
              {/* <96 cols: the rail collapses to a one-line priority strip. */}
              {councilStripMode && councilStripNode}
              {/* Main transcript column — splits with the context rail (P1). */}
              <box flexDirection="column" flexGrow={1} gap={1}>
                {/* Sticky phase-aware council banner — pinned ABOVE the scroll
                    region so the convene/outcome/round/decision pin stays visible
                    while the debate transcript scrolls (replaces preamble noise). */}
                {councilBannerNode}
                {/* Ctrl+T — stance matrix (design S4). Pinned ABOVE the scroll
                    region, like the banner, so it stays put while the debate
                    streams underneath instead of scrolling away mid-read. */}
                {stanceMatrixOpen && scoreboardStanceRows.length > 0 ? (
                  <CouncilStanceMatrix
                    rows={scoreboardStanceRows}
                    roster={scoreboardRoster}
                    resolveStyle={resolveStyle}
                    theme={t}
                    width={councilTwoPane ? width - councilSurfaceRailWidth : width}
                    round={councilLastRound?.round ?? null}
                    roundTotal={roundBudget ?? null}
                    verdicts={scoreboardStanceRows.map((r) => stanceVerdictLabel(r, scoreboardRoster))}
                    selected={stanceSelection}
                    quote={stanceQuote}
                  />
                ) : null}
                {/* Scrollable messages */}
                <TranscriptLog
                  vm={vm}
                  contestedRoles={contestedRoles}
                  councilDissent={councilDissent}
                  hasActiveToolGroup={hasActiveToolGroup}
                  outcomeCriteria={outcomeCriteria}
                  railActive={railActive}
                  renderCouncilMeta={renderCouncilMeta}
                  scoreboardRoster={scoreboardRoster}
                  scrollGeom={scrollGeom}
                />
                {scrollLockedAway && (
                  <box flexShrink={0} alignItems="center" marginTop={0}>
                    <JumpToLatestPill newSinceLock={newSinceLock} />
                  </box>
                )}
                {/* Live sprint status strip — pinned under the transcript so the
                  main panel NEVER goes silent during plan/implement/verify. Ticks
                  elapsed each second + echoes latest sub-agent activity even when
                  the isolated implement stage absorbs its own stream. */}
                {sprintStage && (
                  <SprintStatusStrip
                    t={t}
                    info={sprintStage}
                    sprint={sprintSeg}
                    activity={stageActivity}
                    now={nowTick}
                    width={councilTwoPane ? width - councilSurfaceRailWidth : railActive ? width - railWidth : width}
                  />
                )}
                {btwState && <BtwOverlay state={btwState} theme={t} />}
                {/* TodoCard — fixed bottom so agent text cannot push it up */}
                {taskListSnapshot && (
                  <box flexShrink={0} paddingLeft={2} paddingRight={2} marginBottom={1}>
                    <TaskListPanel
                      snapshot={taskListSnapshot}
                      t={t}
                      expanded={false}
                      collapsed={councilStatuses.length > 0 && !councilTodoExpanded}
                    />
                  </box>
                )}
                {activeToast ? (
                  <box flexShrink={0} marginBottom={1}>
                    <Toast
                      key={activeToast.id}
                      level={activeToast.level}
                      text={activeToast.text}
                      theme={t}
                      onDismiss={dismissToast}
                    />
                  </box>
                ) : null}
                {/* Prompt */}
                <box flexShrink={0}>
                  <PromptBox
                    t={t}
                    inputRef={inputRef}
                    isProcessing={isProcessing}
                    councilLive={councilStatuses.length > 0}
                    steerMode={councilSteerMode}
                    showModelPicker={showModelPicker}
                    showSandboxPicker={showSandboxPicker}
                    showWalletPicker={showWalletPicker}
                    showSlashMenu={showSlashMenu}
                    showPlanQuestions={showPlanPanel}
                    showApiKeyModal={showApiKeyModal}
                    blockPrompt={blockPrompt}
                    modalOwnsKeyboard={modalKeyboardOwner !== null}
                    onSubmit={handleSubmit}
                    onPaste={handlePaste}
                    pasteBlocks={pasteBlocks}
                    modeInfo={modeInfo}
                    model={model}
                    modelInfo={modelInfo}
                    contextStats={contextStats}
                    queuedCount={queuedMessages.length}
                    queuedMessages={queuedMessages}
                    typeahead={typeahead}
                    slashItems={filteredSlashItems}
                    slashSelectedIndex={slashMenuIndex}
                    slashInputIsMatched={slashInputIsMatched}
                    composerValue={showSlashMenu ? `/${slashSearchQuery}` : undefined}
                  />
                </box>
              </box>
              {/* Two-pane surface: the sectioned council rail (NOW block leads).
                  Legacy ContextRail only when the surface flag is OFF. */}
              {councilTwoPane
                ? councilRailNode
                : !councilSurfaceActive &&
                  railActive && (
                    <ContextRail
                      width={railWidth}
                      rows={railRows}
                      stage={railStage}
                      watchlistNode={
                        councilWatchlistNode ? (
                          <CouncilWatchlist
                            entries={watchlistEntries}
                            since={watchlistBaseline?.at ?? null}
                            width={railWidth}
                            theme={t}
                            onDismiss={() => setWatchlistCleared((n) => n + 1)}
                          />
                        ) : null
                      }
                      scoreboardNode={
                        councilScoreboardNode ? (
                          <CouncilScoreboard
                            width={railWidth}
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
                        ) : null
                      }
                    >
                      {agentActivitiesNode}
                      {renderCouncilMeta(railWidth, {
                        hideRounds: !!sprintStage && sprintStage.stage !== "planning",
                      })}
                    </ContextRail>
                  )}
            </box>
            <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexShrink={0}>
              <StatusBar
                width={width - 4}
                cwd={agent.getCwd().replace(os.homedir(), "~")}
                sandbox={sandboxMode === "shuru"}
              />
            </box>
          </box>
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
