# tool-engine-finalize.ts split by responsibility — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** every module has ONE job. `src/orchestrator/tool-engine-finalize.ts` (1246 lines at develop
e3755b00) came out of the tool-engine phase-2 split (`2026-12-19-tool-engine-phase2.md`, tasks 15-17)
holding everything that runs after an attempt's fullStream drained. It mixes six jobs (below). Split it
along those jobs; the attempt (`tool-engine-attempt.ts`) keeps calling three phases in the same order.

**Tech Stack:** Bun, TypeScript, AI SDK v6 (ai 6.0.169), vitest 4.1.5, coverage-v8.

## Responsibilities today (line ranges at e3755b00)

| # | Job | Lines | Reads / writes | Imports only it uses |
|---|---|---|---|---|
| 1 | Post-drain hand-offs (`runPostDrainTransitions`): convene_council run + loop guard, SAMR phase-1 -> 2 restart, surfacing + persisting the buffered structured answer, aborted-turn end | 93-332 | turn.conveneRunsThisTurn/stepRouterPhase/remainingMainSteps; attempt.phase1HadToolCalls/_pendingStructuredResponse(Len); stream.responseToolCalled/_responseToolEmitCount | council-request, tool-engine-council, pil `normalizeStructuredResponseTaskType` |
| 2 | Final-answer production (F6): synthesis call or the dispatch / pending-review / explicit-limit closer, empty-final failure notice vs recovery flag, `f6_synthesis` log | 376-552 | attempt.assistantText/retryEmptyFinal/finalAnswerFailed/suppressedMarkupIntent; turn.remainingMainSteps; stream caps; returns the synthesis text | scope-ceiling `forcedFinalize`, dispatch-only-turn, stall-rescue `detectReplyLanguageHint`, tool-markup-guard, `describeLeakedToolCalls`, `hasPendingPlanReview` |
| 3 | Output-limit decision | 554-564 | stream._outputLimitAction from finishReason + #2's text | output-limit-continuation |
| 4 | Final-answer audit: grounding footnote, test/build-claim and completion-claim footers, their events / toasts / logs | 566-717 | attempt.assistantText; returns the host footers | grounding-check, verification-claims, completion-check |
| 5 | Persistence: scrub, sanitize, append synthesis + footers + output-limit notice, `appendCompletedTurn`, streamOk; context-overflow compact-and-retry | 339-375, 719-775 | attempt.streamOk; turn.attemptedOverflowRecovery | mcp-vision-bridge, tool-engine-history, reasoning, model-gate, error-utils |
| 6a | Re-entry decisions: pattern-loop halt, empty-final recovery, output-limit continuation, text-tool re-steer / DSML intent / dead-end warning | 817-835, 851-876, 1024-1068, 1070-1158 | turn counters; deps.conversation.append; closeMcp | text-tool-call-detector, output-limit-continuation |
| 6b | Attempt close-out: abort end, persisting streamed text finalize did not, JSON structured fallback, PIL output mode, route feedback, `agent_response` log, stop notices, Stop hook, debug trace, post-turn compact, `done` | 776-816, 837-849, 878-1022, 1160-1246 | everything read-only except stream.responseToolCalled (fallback) | ee/bridge, router/decide, turn-trace, registry, status-bar-store, dsml-markup |

Shared contract: `DrainOutcome` and `FinalizeContext` (66-91); tool-engine-recovery.ts imports
`DrainOutcome` as a type.

## Target modules (charter = the module's one-job header)

| Module | Charter | Est. lines |
|---|---|---|
| `tool-engine-post-drain.ts` (#1) | Hands a drained stream step to what must run before the answer is finalized — a queued council convene (or its loop guard), the SAMR phase-2 restart, the buffered structured answer — or ends an aborted turn. | ~265 |
| `tool-engine-final-answer.ts` (#2) | Makes sure a drained attempt has a final answer: the F6 synthesis call or a host closer, else the failure notice or the empty-final recovery flag. | ~215 |
| `tool-engine-answer-checks.ts` (#4) | Audits the final answer without rewriting it: grounding, recorded test/build runs and completion claims, as advisory footers. | ~190 |
| `tool-engine-finalize.ts` (#3, #5, contract) | Turns the drained response into the persisted turn: scrub, final answer, output-limit decision, footers, `appendCompletedTurn`, overflow retry. Owns `DrainOutcome` / `FinalizeContext`. | ~200 |
| `tool-engine-reentry.ts` (#6a) | Decides whether a finished attempt runs again and appends the corrective message for that re-entry. | ~215 |
| `tool-engine-epilogue.ts` (#6b) | Closes an attempt after its turn is persisted: reports it and yields `done`, asking -reentry at the fixed points whether to re-run instead. | ~320 |

Five new modules; finalize.ts keeps the contract and the persistence job. Every module stays well under
600 lines. Order inside `runAttemptEpilogue` is unchanged (route feedback still fires before the
output-limit / text-tool re-entries), so the epilogue calls -reentry at the same four points.

## Coverage before the split (e3755b00)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/orchestrator --coverage.enabled
--coverage.include=src/orchestrator/tool-engine-finalize.ts`: 251 files / 2399 tests passed, 1 expected
fail; tool-engine-finalize.ts statements 270/362 (74.6%), branches 207/323 (64.1%). Uncovered and moving:

| Path | Lines | Moves to |
|---|---|---|
| convene discarded by a same-step response tool; response read failure; no synthesis; splice miss | 116-121, 128-130, 193, 167-169, 201-203 | post-drain |
| SAMR assistant-message graft | 241 | post-drain |
| structured answer: normalization, persist, dedup log, persist failure, abort persist | 265-324 | post-drain |
| F6 skip_response_tool, string / non-array assistant content | 412, 417, 419-420 | final-answer |
| grounding footnote + events; host-check footers, events, logs, failure | 591-618, 665-715 | answer-checks |
| host footers into persisted messages | 726 | stays (finalize) |
| pattern-loop halt (only branch arms), DSML intent re-entry | 1122-1139 | reentry |
| streamed-text persist, JSON fallback, output mode, stop notices | 846-848, 881-906, 983-1021 | epilogue |

Characterization (task 2) drives the three exported phases directly with fake turn / attempt / stream
state and a fake FinalizeContext (checker modules, `forcedFinalize`, `logInteraction`, route feedback
and the council runner mocked) and pins chunks, outcomes and side effects with inline snapshots.

## Global constraints

- Engine goldens (`src/orchestrator/__tests__/engine-golden-*.test.ts`) pass unchanged at every commit.
- Moves are verbatim: only imports / exports, function wrappers (signature, parameter destructuring
  from `cx`, the trailing `return`) and the call sites change. Prove with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`; record moved vs
  non-moved lines per commit.
- New modules never import tool-engine.ts or message-processor.ts. Type-only imports of
  `FinalizeContext` / `DrainOutcome` from tool-engine-finalize.ts are allowed (erased at runtime; the
  same pattern tool-engine-recovery.ts already uses).
- Silent-catch total never rises (`bun scripts/check-silent-catch.ts --update-baseline`, no `--force`);
  the 10 finalize entries travel with their code. `bun run lint:reachability --rev HEAD` clean.
- Per move commit: `bunx tsc --noEmit`; goldens + characterization; the specs empty-final-recovery,
  forced-finalize-markup-guard, output-limit-main-stream; harness error-states + council-flow
  (`MUONROI_HARNESS_RETRY=0`, `MUONROI_HARNESS_WORKERS=1`). Full suites once at the end.

## Tasks

- [ ] 1 docs: this plan.
- [ ] 2 test: finalize characterization (tool-engine-finalize-characterization.test.ts).
- [ ] 3 move `runPostDrainTransitions` -> tool-engine-post-drain.ts.
- [ ] 4 extract F6 synthesis -> `synthesizeFinalAnswer` in tool-engine-final-answer.ts.
- [ ] 5 extract grounding + host checks -> `runFinalAnswerChecks` in tool-engine-answer-checks.ts.
- [ ] 6 move `runAttemptEpilogue` -> tool-engine-epilogue.ts.
- [ ] 7 extract the four re-entry decisions -> tool-engine-reentry.ts.
- [ ] 8 docs: final sizes, baselines, totals, findings.
