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

export function App({ agent, startupConfig, initialMessage, onExit, onRelaunch }: AppProps) {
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
  } = useAppLogic({ agent, startupConfig, initialMessage, onExit, onRelaunch });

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
                <Semantic
                  id="log"
                  role="log"
                  props={{
                    scrollTop: scrollRef.current?.scrollTop ?? 0,
                    locked: scrollLockedAway,
                    newSinceLock,
                    // Present only in agent-mode (see the sampler above).
                    ...(scrollGeom
                      ? {
                          viewportH: scrollGeom.vpH,
                          scrollHeight: scrollGeom.scrollH,
                          sampledScrollTop: scrollGeom.top,
                          manualScroll: scrollGeom.manual,
                          // The one derived answer every scroll spec actually
                          // wants: is there anything to scroll away from?
                          overflows: scrollGeom.scrollH > scrollGeom.vpH,
                        }
                      : {}),
                  }}
                >
                  {/* biome-ignore lint/suspicious/noExplicitAny: OpenTUI type mismatch for stickyStart */}
                  <scrollbox ref={scrollRef} flexGrow={1} stickyScroll={true} stickyStart={"bottom" as any}>
                    {(() => {
                      const mcpRuns = computeMcpRunInfo(messages);
                      // Phase 5 F7 — index of the last assistant message so
                      // MessageView can skip auto-collapse on it (final answer
                      // should always be fully visible, not hidden behind
                      // "ctrl+e expand").
                      let _lastAssistantIdx = -1;
                      for (let _i = messages.length - 1; _i >= 0; _i--) {
                        if (internalActivityForDisplay(messages[_i]!)?.type === "assistant") {
                          _lastAssistantIdx = _i;
                          break;
                        }
                      }
                      return messages.map((rawMsg, i) => {
                        const msg = internalActivityForDisplay(rawMsg);
                        return msg ? (
                          // biome-ignore lint/suspicious/noArrayIndexKey: append-only message log; index is part of the stable semantic id
                          <Semantic
                            key={`sem-${msg.timestamp?.getTime?.() ?? i}-${i}`}
                            id={`msg-${i}`}
                            role="listitem"
                            name={`${msg.type ?? "msg"}:${String(msg.content ?? "").slice(0, 40)}`}
                          >
                            <MessageView
                              key={`${msg.timestamp?.getTime?.() ?? i}-${msg.type}-${msg.remoteKey ?? ""}-${String(msg.content ?? "").slice(0, 24)}`}
                              entry={msg}
                              index={i}
                              t={t}
                              modeColor={modeInfo.color}
                              expandedMessages={expandedMessages}
                              mcpRun={mcpRuns[i]}
                              isFinalAssistant={i === _lastAssistantIdx}
                            />
                          </Semantic>
                        ) : null;
                      });
                    })()}
                    {/* taskListSnapshot moved below scrollbox — renders as a
                      fixed-bottom panel so agent text can never push it up. */}
                    {liveTurnSourceLabel && (activeToolCalls.length > 0 || streamContent || isProcessing) && (
                      <box paddingLeft={3} marginTop={1} flexShrink={0}>
                        <text fg={t.textMuted}>{liveTurnSourceLabel}</text>
                      </box>
                    )}
                    {/* Active tool calls — pending inline.
                      Since the tool-group panel landed, every live call already
                      renders as a "▸ <label>" item inside its group, so echoing
                      the same calls here printed each running tool TWICE ("▸ Grep
                      …" in the group, "→ Grep …" right under it). The legacy list
                      stays as the fallback for the no-group path (setActiveToolCalls
                      with no active turn) and for task/delegate, whose rich lines
                      carry agent + status the group's plain label does not. */}
                    {activeToolCalls
                      .filter((tc) => !isInternalActivityTool(tc.function.name))
                      .filter(
                        (tc) => !hasActiveToolGroup || tc.function.name === "task" || tc.function.name === "delegate",
                      )
                      .map((tc) =>
                        tc.function.name === "task" ? (
                          <SubagentTaskLine
                            key={tc.id}
                            t={t}
                            agent={tryParseArg(tc, "agent") || "sub-agent"}
                            label={toolArgs(tc) || "Working"}
                            pending
                          />
                        ) : tc.function.name === "delegate" ? (
                          <DelegationTaskLine
                            key={tc.id}
                            t={t}
                            label={toolArgs(tc) || "Background research"}
                            pending
                            id={undefined}
                          />
                        ) : (
                          <InlineTool key={tc.id} t={t} pending>
                            {toolLabel(tc)}
                          </InlineTool>
                        ),
                      )}
                    {compactRun && (
                      <CompactProgressCard t={t} progress={compactRun.progress} startedAt={compactRun.startedAt} />
                    )}
                    {/* Council metadata cards render here INLINE only when the
                      rail is off; when the rail is on they are hoisted into it
                      (see the <ContextRail> below) so they stop pushing the live
                      debate above the viewport. Halt/init-new/point-to-existing
                      cards still render AFTER councilMessages below so sticky-
                      bottom reveals them. */}
                    {!railActive && renderCouncilMeta(width)}
                    {(() => {
                      // Fold the debate back-and-forth (leader + debate + research
                      // turns) into a collapsible pill; render synthesis inline
                      // below so the deliverable stays visible. Preserve each
                      // turn's ORIGINAL index for stable Semantic ids (the harness
                      // queries `council-msg-N`).
                      type Turn = { cm: (typeof councilMessages)[number]; idx: number };
                      const turns: Turn[] = councilMessages.map((cm, idx) => ({ cm, idx }));
                      const debateTurns = turns.filter(({ cm }) => cm.kind !== "synthesis");
                      const synthesisTurns = turns.filter(({ cm }) => cm.kind === "synthesis");
                      const debateActive = isProcessing && synthesisTurns.length === 0;
                      const lastDebate = debateTurns.length > 0 ? debateTurns[debateTurns.length - 1]!.cm : null;
                      const tailText = lastDebate
                        ? lastDebate.text
                            .split("\n")
                            .filter((l) => l.trim().length > 0)
                            .slice(-3)
                            .join(" · ")
                        : "";

                      const renderTurn = ({ cm, idx }: Turn) => {
                        const side: "left" | "right" =
                          cm.kind === "debate" && cm.partner
                            ? getSide(makePairKey(cm.speaker.role, cm.partner.role), cm.speaker.role)
                            : "left";
                        const semName = `${cm.kind}:${cm.speaker?.role ?? "?"}`;
                        if (cm.kind === "leader") {
                          return (
                            <Semantic
                              key={`sem-cm-${idx}`}
                              id={`council-msg-${idx}`}
                              role="listitem"
                              name={semName}
                              value={cm.text}
                            >
                              <CouncilLeaderBubble key={idx} msg={cm} terminalCols={width} theme={t} />
                            </Semantic>
                          );
                        }
                        const pairKey = cm.partner
                          ? makePairKey(cm.speaker.role, cm.partner.role)
                          : `solo::${cm.speaker.role}`;
                        const partnerLastText = cm.partner ? getPartnerLast(pairKey, cm.partner.role) : undefined;
                        return (
                          <Semantic
                            key={`sem-cm-${idx}`}
                            id={`council-msg-${idx}`}
                            role="listitem"
                            name={semName}
                            value={cm.text}
                          >
                            <CouncilMessageBubble
                              key={idx}
                              msg={cm}
                              terminalCols={width}
                              side={side}
                              resolveStyle={resolveStyle}
                              partnerLastText={partnerLastText}
                              partnerRole={cm.partner?.role}
                              theme={t}
                              // Ctrl+O (expand everything) wins over the
                              // per-turn set, so the global toggle still works.
                              expanded={councilTranscriptExpanded || expandedTurns.has(idx)}
                              onToggleExpand={() => toggleTurnExpanded(idx)}
                              contested={contestedRoles.has(cm.speaker.role)}
                            />
                          </Semantic>
                        );
                      };

                      // P6 — round-grouped transcript: only the running round
                      // streams turns; done rounds collapse to a summary. Falls
                      // back to the collapsible pill when no round records exist
                      // (older paths / flag off).
                      const roundGroupsActive = isRoundGroupsEnabled() && councilRounds.length > 0;
                      return (
                        <>
                          {roundGroupsActive ? (
                            <>
                              <CouncilRoundsOverview
                                rounds={councilRounds}
                                theme={t}
                                sessionId={sessionId ?? undefined}
                              />
                              {/* Opening Analysis turns carry round 0, but
                                  council_round group records only exist for
                                  rounds >= 1 — so the round-grouped view below
                                  silently dropped the openings the moment Round
                                  1 began (the "opening content cut off" bug).
                                  Render any turn whose round has no group record
                                  (round 0, plus any defensive orphan) above the
                                  groups, but only in the unscoped overview — when
                                  a specific round is selected in the rail we scope
                                  to just that round. */}
                              {selectedRound === null
                                ? debateTurns
                                    .filter(({ cm }) => !councilRounds.some((r) => r.round === cm.round))
                                    .map(renderTurn)
                                : null}
                              {councilRounds
                                // When a round is selected in the rail, scope the
                                // main pane to just that round (its debate turns
                                // expanded); otherwise show every round group.
                                .filter((rec) => selectedRound === null || rec.round === selectedRound)
                                .map((rec) => {
                                  const isSelected = selectedRound === rec.round;
                                  // Render turns while running (live) OR when this
                                  // round is the selected one (inspect its debate).
                                  const showTurns = rec.state === "running" || isSelected;
                                  return (
                                    <CouncilRoundGroup
                                      key={`round-${rec.round}`}
                                      record={rec}
                                      selected={isSelected}
                                      theme={t}
                                      roster={scoreboardRoster}
                                      resolveSigil={(role) => resolveStyle(role).sigil}
                                      turnsDone={debateTurns.filter(({ cm }) => cm.round === rec.round).length}
                                      criteriaTotal={outcomeCriteria.length}
                                    >
                                      {showTurns
                                        ? debateTurns.filter(({ cm }) => cm.round === rec.round).map(renderTurn)
                                        : null}
                                    </CouncilRoundGroup>
                                  );
                                })}
                              {/* S6 — the after-N-rounds view: what each round
                                  settled and how it ended. Only once more than
                                  one round has landed; a single-round run is
                                  already fully described by its own receipt. */}
                              {selectedRound === null && councilRounds.filter((r) => r.state === "done").length > 1 ? (
                                <CouncilRunLedger
                                  rounds={councilRounds}
                                  roster={scoreboardRoster}
                                  theme={t}
                                  resolveSigil={(role) => resolveStyle(role).sigil}
                                />
                              ) : null}
                            </>
                          ) : (
                            debateTurns.length > 0 && (
                              <Semantic
                                id="council-debate-pill"
                                role="log"
                                name="Council debate transcript"
                                props={{
                                  expanded: councilTranscriptExpanded,
                                  active: debateActive,
                                  count: debateTurns.length,
                                }}
                              >
                                <CouncilDebatePill
                                  count={debateTurns.length}
                                  active={debateActive}
                                  expanded={councilTranscriptExpanded}
                                  tailText={tailText}
                                  theme={t}
                                >
                                  {councilTranscriptExpanded ? debateTurns.map(renderTurn) : null}
                                </CouncilDebatePill>
                              </Semantic>
                            )
                          )}
                          {synthesisTurns.map(({ cm, idx }) => (
                            <Semantic
                              key={`sem-cm-${idx}`}
                              id={`council-msg-${idx}`}
                              role="listitem"
                              name={`${cm.kind}:${cm.speaker?.role ?? "?"}`}
                              value={cm.text}
                            >
                              <CouncilSynthesisBanner
                                key={idx}
                                msg={cm}
                                theme={t}
                                dissent={councilDissent}
                                resolveStyle={resolveStyle}
                              />
                            </Semantic>
                          ))}
                        </>
                      );
                    })()}
                    {Array.from(councilPlaceholders.entries()).map(([id, p]) => (
                      <CouncilPlaceholderBubble
                        key={id}
                        role={p.role}
                        side={p.side}
                        terminalCols={width}
                        color={p.color}
                        theme={t}
                        variant={p.variant}
                        detail={p.detail}
                      />
                    ))}
                    {/* Council question / preflight askcards render at the END of
                      the scrollbox (see below) so the bottom-sticky scroll
                      always anchors to the active question. Rendered here they
                      sat ABOVE trailing live content (streamContent,
                      councilProgress, reasoning pill), which owned the sticky
                      anchor during the council debate phase — leaving the card
                      scrolled above the fold so the user had to scroll UP to
                      find it. See fix/tui-askcard-anchor. */}
                    {/* Live reasoning disappears when the assistant starts replying. */}
                    {reasoningActive && !streamContent && (
                      <box paddingLeft={3} marginTop={1} flexShrink={0} flexDirection="column">
                        <text fg={t.textMuted}>{"[Thought] Thinking..."}</text>
                        {streamReasoning ? (
                          <box
                            border={["left"]}
                            borderColor={t.textMuted}
                            paddingLeft={2}
                            marginTop={1}
                            flexDirection="column"
                          >
                            <text fg={t.textMuted}>
                              {streamReasoning
                                .split("\n")
                                .filter((l) => l.trim().length > 0)
                                .slice(-3)
                                .join(" · ")}
                            </text>
                          </box>
                        ) : null}
                      </box>
                    )}
                    {/* Streaming assistant content */}
                    {streamContent && (
                      // `chars` makes every released line a semantic change. The harness
                      // only samples the visual grid for 1s after one (VISUAL_SETTLE_MS,
                      // agent-harness-opentui install.ts), so without it render_visual()
                      // froze mid-stream once the reply stopped changing the layout.
                      <Semantic
                        id="stream-live"
                        role="log"
                        name="Streaming reply"
                        props={{ chars: streamContent.length }}
                      >
                        <box paddingLeft={3} marginTop={1} flexShrink={0}>
                          <Markdown content={streamContent} t={t} />
                        </box>
                      </Semantic>
                    )}
                    {/* Waiting indicator */}
                    {isProcessing &&
                      !streamContent &&
                      activeToolCalls.length === 0 &&
                      // F3 — an ask/preflight card blocking for the user's answer is
                      // NOT the model working; the "Planning next moves" shimmer above
                      // a pending card misreads as progress while the run is parked on
                      // input. Suppress it whenever a council card owns the turn.
                      !pendingCouncilQuestion &&
                      !pendingCouncilPreflight && <ShimmerText t={t} text="Planning next moves" />}
                    {/* Plan questions panel — inline, OpenCode-style */}
                    {showPlanPanel && (
                      <PlanQuestionsPanel
                        t={t}
                        questions={planQuestions}
                        state={pqs}
                        focused={modalKeyboardOwner === "plan-questions"}
                      />
                    )}
                    {pendingPaymentApproval && !pendingPaymentApproval.workerApproval && (
                      <PaymentApprovalPanel
                        t={t}
                        payment={pendingPaymentApproval}
                        focused={modalKeyboardOwner === "payment-approval"}
                      />
                    )}
                    {/* Modals/wizards anchored to the bottom so sticky-bottom
                      auto-scroll keeps them in view even when councilMessages
                      fill the scrollbox. */}
                    {activeHaltCard && (
                      <HaltRecoveryCard
                        halt={activeHaltCard}
                        selectedIndex={haltSelectedIndex}
                        terminalCols={width}
                        theme={t}
                        focused={modalKeyboardOwner === "ideal-halt-card"}
                      />
                    )}
                    {initNewForm && (
                      <InitNewFormCard
                        state={initNewForm}
                        terminalCols={width}
                        theme={t}
                        focused={modalKeyboardOwner === "init-new-form"}
                      />
                    )}
                    {pointToExistingForm && (
                      <PointToExistingFormCard
                        state={pointToExistingForm}
                        terminalCols={width}
                        theme={t}
                        focused={modalKeyboardOwner === "point-to-existing-form"}
                      />
                    )}
                    {councilProgress && (
                      <Semantic id="continue-as-council-progress" role="log" name="Council brainstorm">
                        <box
                          flexDirection="column"
                          borderStyle="single"
                          borderColor={councilProgress.status === "error" ? t.initFormError : t.text}
                          padding={1}
                          marginTop={1}
                        >
                          <text fg={t.text}>
                            {councilProgress.status === "running" && "Council brainstorming — writing spec.md..."}
                            {councilProgress.status === "done" &&
                              `Council brainstorm complete: ${councilProgress.specPath}${councilProgress.hasContent ? "" : " (no content — production council wiring deferred)"}`}
                            {councilProgress.status === "error" &&
                              `Council brainstorm failed: ${councilProgress.error}`}
                          </text>
                        </box>
                      </Semantic>
                    )}
                    {/* Active council askcards LAST so the bottom-sticky scroll
                      anchors to the pending question (moved here from above
                      streamContent/councilProgress — see fix/tui-askcard-anchor). */}
                    {pendingCouncilQuestion && councilCardState && (
                      <CouncilQuestionCard
                        question={pendingCouncilQuestion}
                        theme={t}
                        state={councilCardState}
                        focused={modalKeyboardOwner === "askcard"}
                      />
                    )}
                    {pendingCouncilPreflight && preflightCardState && (
                      <CouncilQuestionCard
                        question={buildPreflightQuestion(pendingCouncilPreflight)}
                        theme={t}
                        state={preflightCardState}
                        focused={modalKeyboardOwner === "askcard-preflight"}
                        semanticId="askcard-preflight"
                      />
                    )}
                  </scrollbox>
                </Semantic>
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
          <>
            <box flexGrow={1} alignItems="center" paddingLeft={2} paddingRight={2}>
              <box flexGrow={1} minHeight={0} />
              <box flexShrink={0} alignItems="center">
                <HeroLogo t={t} />
              </box>
              <box height={1} minHeight={0} flexShrink={1} />
              <box width="100%" maxWidth={75} flexShrink={0}>
                {activeToast ? (
                  <box marginBottom={1} flexShrink={0}>
                    <Toast
                      key={activeToast.id}
                      level={activeToast.level}
                      text={activeToast.text}
                      theme={t}
                      onDismiss={dismissToast}
                    />
                  </box>
                ) : null}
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
                  placeholder={"What are we building?"}
                  typeahead={typeahead}
                  slashItems={filteredSlashItems}
                  slashSelectedIndex={slashMenuIndex}
                  slashInputIsMatched={slashInputIsMatched}
                  composerValue={showSlashMenu ? `/${slashSearchQuery}` : undefined}
                />
              </box>
              <box height={2} minHeight={0} flexShrink={1} />
              <box flexGrow={1} minHeight={0} />
            </box>
            {updateInfo?.hasUpdate && (
              <box
                paddingLeft={2}
                paddingRight={2}
                flexDirection="row"
                flexShrink={0}
                onMouseDown={() => runUpdateFromUi()}
              >
                <text fg="#f59e0b">
                  {"┃ Update available: v"}
                  {startupConfig.version}
                  {" → "}
                  {/* A source checkout has no next version — see latestLabel. */}
                  {updateInfo.latestLabel ?? `v${updateInfo.latestVersion}`}
                  {" — click or run /update to install"}
                </text>
              </box>
            )}
            {isUpdating && (
              <box paddingLeft={2} paddingRight={2} flexDirection="row" flexShrink={0}>
                <text fg="#f59e0b">{"┃ Updating..."}</text>
              </box>
            )}
            {updateOutput && !isUpdating && (
              <box paddingLeft={2} paddingRight={2} flexDirection="row" flexShrink={0}>
                <text fg={updateOutput.startsWith("Update complete") ? "#22c55e" : "#ef4444"}>
                  {"┃ "}
                  {updateOutput}
                </text>
              </box>
            )}
            <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexShrink={0}>
              <StatusBar
                width={width - 4}
                cwd={agent.getCwd().replace(os.homedir(), "~")}
                sandbox={sandboxMode === "shuru"}
                version={startupConfig.version}
              />
            </box>
          </>
        )}
        {showApiKeyModal && (
          <ApiKeyModal
            focused={modalKeyboardOwner === "api-key-modal"}
            t={t}
            width={width}
            height={height}
            inputRef={apiKeyInputRef}
            error={apiKeyError}
            onSubmit={submitApiKey}
          />
        )}
        {showUpdateModal && updateInfo && (
          <UpdateModal
            focused={modalKeyboardOwner === "update-modal"}
            t={t}
            width={width}
            height={height}
            currentVersion={startupConfig.version}
            latestVersion={updateInfo.latestVersion}
            latestLabel={updateInfo.latestLabel}
          />
        )}
        {needsKeyQueue.length > 0 && needsKeyQueue[0] && (
          <McpNeedsKeyCard
            focused={modalKeyboardOwner === "mcp-needs-key-card"}
            t={t}
            width={width}
            height={height}
            server={needsKeyQueue[0]}
            actions={buildNeedsKeyActions(needsKeyQueue[0])}
            selectedIndex={needsKeyIndex}
            mode={needsKeyMode}
            inputRef={needsKeyInputRef}
            error={needsKeyError}
            onSubmitKey={submitNeedsKeyKey}
          />
        )}
        {eeConnectVisible && needsKeyQueue.length === 0 && (
          <EeConnectCard
            focused={modalKeyboardOwner === "ee-connect-card"}
            t={t}
            width={width}
            height={height}
            actions={buildEeConnectActions()}
            selectedIndex={eeConnectIndex}
            mode={eeConnectMode}
            inputRef={eeConnectInputRef}
            error={eeConnectError}
            onSubmitToken={submitEeConnectToken}
          />
        )}
        {lspSetupVisible && needsKeyQueue.length === 0 && !eeConnectVisible && (
          <LspSetupCard
            focused={modalKeyboardOwner === "lsp-setup-card"}
            t={t}
            width={width}
            height={height}
            languages={buildLspSetupLanguages()}
            selectedIds={lspSetupSelected}
            detectedIds={lspSetupDetected}
            cursorIndex={lspSetupCursor}
            mode={lspSetupMode}
            statuses={lspSetupStatuses}
          />
        )}
        {showMcpModal && !showMcpEditor && (
          <McpBrowserModal
            focused={modalKeyboardOwner === "mcp-modal"}
            t={t}
            width={width}
            height={height}
            selectedIndex={mcpModalIndex}
            searchQuery={mcpSearchQuery}
            rows={mcpRows}
          />
        )}
        {showMcpEditor && (
          <McpEditorModal
            focused={modalKeyboardOwner === "mcp-editor"}
            t={t}
            width={width}
            height={height}
            draft={mcpEditorDraft}
            focusedField={mcpEditorField}
            syncKey={mcpEditorSyncKey}
            error={mcpEditorError}
            title={editingMcpId ? "Edit MCP Server" : "Add MCP Server"}
            labelRef={mcpLabelRef}
            urlRef={mcpUrlRef}
            headersRef={mcpHeadersRef}
            commandRef={mcpCommandRef}
            argsRef={mcpArgsRef}
            cwdRef={mcpCwdRef}
            envRef={mcpEnvRef}
            onSubmit={submitMcpEditor}
          />
        )}
        {showScheduleModal && (
          <ScheduleBrowserModal
            focused={modalKeyboardOwner === "schedule-modal"}
            t={t}
            width={width}
            height={height}
            selectedIndex={scheduleModalIndex}
            searchQuery={scheduleSearchQuery}
            rows={scheduleRows}
          />
        )}
        {pendingPaymentApproval?.workerApproval && (
          <WorkerApprovalPanel
            t={t}
            width={width}
            height={height}
            request={pendingPaymentApproval.workerApproval}
            selected={pendingPaymentApproval.selected}
            focused={modalKeyboardOwner === "payment-approval"}
            previewRef={workerApprovalScrollRef}
          />
        )}
        {showJobsModal && (
          <JobsModal
            focused={modalKeyboardOwner === "jobs-modal"}
            t={t}
            width={width}
            height={height}
            rows={jobRows}
            selectedIndex={jobsModalIndex}
            expandedId={jobsExpandedId}
          />
        )}
        {showAgentsModal && !showAgentsEditor && (
          <SubagentsBrowserModal
            focused={modalKeyboardOwner === "subagents-modal"}
            t={t}
            width={width}
            height={height}
            selectedIndex={agentsModalIndex}
            searchQuery={agentsSearchQuery}
            rows={agentRows}
          />
        )}
        {showAgentsEditor && (
          <SubagentEditorModal
            focused={modalKeyboardOwner === "subagent-editor"}
            key={`subagent-editor-${agentsEditorSyncKey}`}
            t={t}
            width={width}
            height={height}
            draft={agentsEditorDraft}
            focusedField={agentsEditorField}
            modelIndex={agentsEditorModelIndex}
            error={agentsEditorError}
            title={editingSubagent ? `Edit sub-agent: ${formatSubagentName(editingSubagent.name)}` : "Add sub-agent"}
            nameRef={subagentNameRef}
            instructionRef={subagentInstructionRef}
            onSubmit={submitSubagentEditor}
            showRemoveHint={!!editingSubagent}
          />
        )}
        {showModelPicker && (
          <ModelPickerModal
            focused={modalKeyboardOwner === "model-picker"}
            t={t}
            currentModel={model}
            selectedIndex={modelPickerIndex}
            width={width}
            height={height}
            searchQuery={modelSearchQuery}
            filteredModels={filteredModels}
            reasoningEffortByModel={reasoningEffortByModel}
            configuredProviders={configuredProviders}
            disabledProviders={disabledProviders}
            disabledModels={disabledModels}
            defaultProvider={defaultProvider}
            focus={modelPickerFocus}
            providerChipIndex={providerChipIndex}
            providersWithKey={providersWithKey}
            apiKeyPrompt={apiKeyPrompt}
            oauthProviders={oauthProviders}
            oauthLogin={oauthLogin}
          />
        )}
        {showSessionPicker && (
          <SessionPickerModal
            focused={modalKeyboardOwner === "session-picker"}
            t={t}
            sessions={sessionPickerList}
            focusIndex={sessionPickerIndex}
            width={width}
            height={height}
          />
        )}
        {showWalletPicker && (
          <WalletPickerModal
            focused={modalKeyboardOwner === "wallet-picker"}
            t={t}
            settings={walletSettings}
            walletInfo={walletDisplayInfo}
            focusIndex={walletFocusIndex}
            width={width}
            height={height}
          />
        )}
        {showSandboxPicker && (
          <SandboxPickerModal
            focused={modalKeyboardOwner === "sandbox-picker"}
            t={t}
            currentMode={sandboxMode}
            settings={sandboxSettings}
            focusIndex={sandboxSettingsFocusIndex}
            editing={sandboxSettingsEditing}
            editBuffer={sandboxSettingsEditBuffer}
            width={width}
            height={height}
          />
        )}
        {showConnectModal && (
          <ConnectModal
            focused={modalKeyboardOwner === "connect-modal"}
            t={t}
            width={width}
            height={height}
            selectedIndex={connectModalIndex}
            channels={CONNECT_CHANNELS}
          />
        )}
        {showTelegramTokenModal && (
          <TelegramTokenModal
            focused={modalKeyboardOwner === "telegram-token-modal"}
            t={t}
            width={width}
            height={height}
            inputRef={telegramTokenInputRef}
            error={telegramTokenError}
            onSubmit={submitTelegramToken}
          />
        )}
        {showTelegramPairModal && (
          <TelegramPairModal
            focused={modalKeyboardOwner === "telegram-pair-modal"}
            t={t}
            width={width}
            height={height}
            inputRef={telegramPairInputRef}
            error={telegramPairError}
            onSubmit={() => void submitTelegramPair()}
          />
        )}
      </box>
    </SemanticProvider>
  );
}

// ApiKeyModal extracted to src/ui/modals/api-key-modal.tsx

export type { McpRunInfo } from "./components/message-view.js";
export { computeMcpRunInfo } from "./components/message-view.js";
