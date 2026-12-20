/**
 * app-view/transcript-log.tsx — one job: render the scrollable transcript (the `log` Semantic node): the
 * message list, live turn rows (source label, tool lines, compact card, reasoning, stream), the council
 * transcript (round groups or debate pill, synthesis, placeholders) and the inline cards anchored at its
 * bottom (plan questions, approval, halt / init-new / point-to-existing, council progress, askcards).
 * Stateless: every value comes from the view model, App's view state or the council rail model; the JSX
 * is App's, moved verbatim, so the Semantic ids and their nesting are unchanged.
 */
import { Semantic } from "@muonroi/agent-harness-opentui";
import { MessageView, computeMcpRunInfo } from "../components/message-view.js";
import { internalActivityForDisplay, isInternalActivityTool } from "../utils/internal-activity.js";
import { DelegationTaskLine, InlineTool, ShimmerText, SubagentTaskLine } from "../components/tool-result-views.js";
import { toolArgs, toolLabel, tryParseArg } from "../utils/tools.js";
import { CompactProgressCard } from "../components/compact-progress-card.js";
import { makePairKey } from "../components/bubble-layout.js";
import { CouncilLeaderBubble } from "../components/council-leader-bubble.js";
import { CouncilMessageBubble } from "../components/council-message-bubble.js";
import { isRoundGroupsEnabled } from "../../workflow/flags.js";
import { CouncilRoundGroup, CouncilRoundsOverview, CouncilRunLedger } from "../components/council-round-group.js";
import { CouncilDebatePill } from "../components/council-debate-pill.js";
import { CouncilSynthesisBanner } from "../components/council-synthesis-banner.js";
import { CouncilPlaceholderBubble } from "../components/council-placeholder-bubble.js";
import { Markdown } from "../markdown";
import { PlanQuestionsPanel } from "../plan";
import { PaymentApprovalPanel } from "../modals/wallet-picker-modal.js";
import { HaltRecoveryCard } from "../components/halt-recovery-card.js";
import { InitNewFormCard } from "../components/init-new-form-card.js";
import { PointToExistingFormCard } from "../components/point-to-existing-form-card.js";
import { CouncilQuestionCard } from "../components/council-question-card.js";
import { buildPreflightQuestion } from "../utils/format.js";
import type { ReactNode } from "react";
import type { AppViewModel } from "../use-app-logic.js";

export interface TranscriptLogProps {
  vm: AppViewModel;
  contestedRoles: Set<string>;
  councilDissent: { role: string; criterion: string; split?: string | undefined }[];
  hasActiveToolGroup: boolean;
  outcomeCriteria: string[];
  railActive: boolean;
  renderCouncilMeta: (cols: number, opts?: { hideRounds?: boolean | undefined } | undefined) => ReactNode;
  scoreboardRoster: string[];
  scrollGeom: { vpH: number; scrollH: number; top: number; manual: boolean } | null;
}

export function TranscriptLog({
  vm,
  contestedRoles,
  councilDissent,
  hasActiveToolGroup,
  outcomeCriteria,
  railActive,
  renderCouncilMeta,
  scoreboardRoster,
  scrollGeom,
}: TranscriptLogProps) {
  const {
    activeHaltCard,
    activeToolCalls,
    compactRun,
    councilCardState,
    councilMessages,
    councilPlaceholders,
    councilProgress,
    councilRounds,
    councilTranscriptExpanded,
    expandedMessages,
    expandedTurns,
    getPartnerLast,
    getSide,
    haltSelectedIndex,
    initNewForm,
    isProcessing,
    liveTurnSourceLabel,
    messages,
    modalKeyboardOwner,
    modeInfo,
    newSinceLock,
    pendingCouncilPreflight,
    pendingCouncilQuestion,
    pendingPaymentApproval,
    planQuestions,
    pointToExistingForm,
    pqs,
    preflightCardState,
    reasoningActive,
    resolveStyle,
    scrollLockedAway,
    scrollRef,
    selectedRound,
    sessionId,
    showPlanPanel,
    streamContent,
    streamReasoning,
    t,
    toggleTurnExpanded,
    width,
  } = vm;
  return (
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
          .filter((tc) => !hasActiveToolGroup || tc.function.name === "task" || tc.function.name === "delegate")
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
        {compactRun && <CompactProgressCard t={t} progress={compactRun.progress} startedAt={compactRun.startedAt} />}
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
            const pairKey = cm.partner ? makePairKey(cm.speaker.role, cm.partner.role) : `solo::${cm.speaker.role}`;
            const partnerLastText = cm.partner ? getPartnerLast(pairKey, cm.partner.role) : undefined;
            return (
              <Semantic key={`sem-cm-${idx}`} id={`council-msg-${idx}`} role="listitem" name={semName} value={cm.text}>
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
                  <CouncilRoundsOverview rounds={councilRounds} theme={t} sessionId={sessionId ?? undefined} />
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
                    ? debateTurns.filter(({ cm }) => !councilRounds.some((r) => r.round === cm.round)).map(renderTurn)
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
                          {showTurns ? debateTurns.filter(({ cm }) => cm.round === rec.round).map(renderTurn) : null}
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
              <box border={["left"]} borderColor={t.textMuted} paddingLeft={2} marginTop={1} flexDirection="column">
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
          <Semantic id="stream-live" role="log" name="Streaming reply" props={{ chars: streamContent.length }}>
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
                {councilProgress.status === "error" && `Council brainstorm failed: ${councilProgress.error}`}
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
  );
}
