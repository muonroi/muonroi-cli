/**
 * app-view/chat-screen.tsx — one job: compose the chat screen: session header, the council surface
 * marker / strip, the transcript column (banner, stance matrix, transcript log, jump pill, sprint strip,
 * /btw overlay, todo panel, toast, prompt box), the council rail or legacy context rail, and the status
 * bar. Stateless: every value comes in as props; the JSX is App's, moved verbatim.
 */
import { SessionHeader } from "../components/session-header.js";
import { Semantic } from "@muonroi/agent-harness-opentui";
import { CouncilStanceMatrix, stanceVerdictLabel, type StanceQuote } from "../components/council-stance-matrix.js";
import { TranscriptLog } from "./transcript-log.js";
import { JumpToLatestPill } from "../components/jump-to-latest-pill.js";
import { SprintStatusStrip } from "../components/sprint-status-strip.js";
import { BtwOverlay } from "../components/btw-overlay.js";
import { TaskListPanel } from "../components/task-list-panel.js";
import { Toast } from "../components/Toast.js";
import { PromptBox } from "../components/prompt-box.js";
import { ContextRail, type ContextRailRow, type ContextRailStage } from "../components/context-rail.js";
import { CouncilWatchlist, type WatchlistEntry, type WatchlistState } from "../components/council-watchlist.js";
import { CouncilScoreboard } from "../components/council-scoreboard.js";
import { StatusBar } from "../status-bar/index.js";
import os from "os";
import type { Agent } from "../../orchestrator/orchestrator.js";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type {
  CouncilPanelLedgerEntry,
  CouncilRoundRecord,
  CouncilStanceRow,
  CouncilStatusData,
} from "../../types/index.js";
import type { CouncilLayout } from "../components/council-surface.js";
import type { SprintProgressSegment } from "../../state/status-bar-store.js";
import type { SprintStageInfo } from "../components/sprint-stage.js";
import type { AppViewModel } from "../use-app-logic.js";

export interface ChatScreenProps {
  vm: AppViewModel;
  agent: Agent;
  agentActivitiesNode: ReactNode;
  contestedRoles: Set<string>;
  councilBannerNode: ReactNode;
  councilDissent: { role: string; criterion: string; split?: string | undefined }[];
  councilLastRound: CouncilRoundRecord | null;
  councilLayout: CouncilLayout;
  councilLedger: CouncilPanelLedgerEntry[];
  councilRailNode: ReactNode;
  councilScoreboardNode: ReactNode;
  councilStripMode: boolean;
  councilStripNode: ReactNode;
  councilSurfaceActive: boolean;
  councilSurfaceRailWidth: number;
  councilSurfaceTitle: string;
  councilTwoPane: boolean;
  councilWatchlistNode: ReactNode;
  hasActiveToolGroup: boolean;
  liveCouncilStatus: CouncilStatusData | null;
  nowTick: number;
  outcomeCriteria: string[];
  railActive: boolean;
  railRows: ContextRailRow[];
  railStage: ContextRailStage | null;
  railWidth: number;
  renderCouncilMeta: (cols: number, opts?: { hideRounds?: boolean | undefined } | undefined) => ReactNode;
  roundBudget: number | undefined;
  runConfigExpanded: boolean;
  runConfigRows: ContextRailRow[];
  runConfigSummary: string;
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
  scrollGeom: { vpH: number; scrollH: number; top: number; manual: boolean } | null;
  setRunConfigExpanded: Dispatch<SetStateAction<boolean>>;
  setWatchlistCleared: Dispatch<SetStateAction<number>>;
  spokenThisRound: string[];
  sprintSeg: SprintProgressSegment | undefined;
  sprintStage: SprintStageInfo | null;
  stageActivity: readonly string[];
  stanceQuote: StanceQuote | null;
  stanceSelection: { row: number; col: number } | null;
  watchlistBaseline: { state: WatchlistState; at: number } | null;
  watchlistEntries: WatchlistEntry[];
}

export function ChatScreen({
  vm,
  agent,
  agentActivitiesNode,
  contestedRoles,
  councilBannerNode,
  councilDissent,
  councilLastRound,
  councilLayout,
  councilLedger,
  councilRailNode,
  councilScoreboardNode,
  councilStripMode,
  councilStripNode,
  councilSurfaceActive,
  councilSurfaceRailWidth,
  councilSurfaceTitle,
  councilTwoPane,
  councilWatchlistNode,
  hasActiveToolGroup,
  liveCouncilStatus,
  nowTick,
  outcomeCriteria,
  railActive,
  railRows,
  railStage,
  railWidth,
  renderCouncilMeta,
  roundBudget,
  runConfigExpanded,
  runConfigRows,
  runConfigSummary,
  scoreboardProgress,
  scoreboardRoster,
  scoreboardStanceRows,
  scrollGeom,
  setRunConfigExpanded,
  setWatchlistCleared,
  spokenThisRound,
  sprintSeg,
  sprintStage,
  stageActivity,
  stanceQuote,
  stanceSelection,
  watchlistBaseline,
  watchlistEntries,
}: ChatScreenProps) {
  const {
    activeToast,
    blockPrompt,
    btwState,
    contextStats,
    councilStatuses,
    councilSteerMode,
    councilTodoExpanded,
    dismissToast,
    filteredSlashItems,
    handlePaste,
    handleSubmit,
    inputRef,
    isProcessing,
    modalKeyboardOwner,
    modeInfo,
    model,
    modelInfo,
    newSinceLock,
    pasteBlocks,
    queuedMessages,
    resolveStyle,
    sandboxMode,
    scrollLockedAway,
    sessionId,
    sessionTitle,
    showApiKeyModal,
    showCopyBanner,
    showModelPicker,
    showPlanPanel,
    showSandboxPicker,
    showSlashMenu,
    showWalletPicker,
    slashInputIsMatched,
    slashMenuIndex,
    slashSearchQuery,
    stanceMatrixOpen,
    t,
    taskListSnapshot,
    typeahead,
    width,
  } = vm;
  return (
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
  );
}
