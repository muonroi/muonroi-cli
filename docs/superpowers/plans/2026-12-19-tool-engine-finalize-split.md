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

- [x] 1 docs: this plan.
- [x] 2 test: finalize characterization (tool-engine-finalize-characterization.test.ts).
- [x] 3 move `runPostDrainTransitions` -> tool-engine-post-drain.ts.
- [x] 4 extract F6 synthesis -> `synthesizeFinalAnswer` in tool-engine-final-answer.ts.
- [x] 5 extract grounding + host checks -> `runFinalAnswerChecks` in tool-engine-answer-checks.ts.
- [x] 6 move `runAttemptEpilogue` -> tool-engine-epilogue.ts.
- [x] 7 extract the four re-entry decisions -> tool-engine-reentry.ts.
- [x] 8 docs: final sizes, baselines, totals, findings.

## Status (2026-12-19: all tasks done)

Commits on `refactor/tool-engine-finalize` (base develop e3755b00). Moved / non-moved = +/- lines that
`git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change` colours as moved vs
plain; every non-moved line is a header, import, wrapper (signature / destructuring / trailing
return), call site, the silent-catch baseline, or a biome re-wrap of a shortened destructuring.

| Commit | Task | Moved | Non-moved |
|---|---|---|---|
| 1a9ca378 | 1 plan | - | - |
| 600d8de2 | 2 characterization (28 tests) | - | - |
| 941e8b4c | 3 post-drain | 486 | 37 |
| 0076c2fc | test: mask elapsedMs / durationMs / stacks (timing flake in task 2) | - | - |
| 25327aa6 | 4 final-answer | 376 | 43 |
| 025f3ad7 | 5 answer-checks | 332 | 46 |
| 4075d207 | 6 epilogue (+ finalize header) | 970 | 40 |
| e2314f9d | 7 reentry | 366 | 85 |

Engine goldens unchanged and green at every commit; the characterization test changed only its
import lines (and the timing masks in 0076c2fc).

Sizes: tool-engine-finalize.ts 1246 -> 160. New: -post-drain 259, -final-answer 224,
-answer-checks 194, -reentry 246, -epilogue 321 (1404 total; +158 = headers, imports, wrappers).

Baselines: silent-catch total 496 -> 495 (src/index.ts 18 -> 17 was already removed upstream; the
finalize split itself moves 10 handlers: post-drain 1, answer-checks 1, epilogue 2, reentry 6).
`lint:reachability --rev HEAD` clean at every commit. biome lint clean on the six modules,
tool-engine-attempt.ts and the characterization test (format diagnostics are the repo-wide CRLF
config, same as untouched files).

Verification at e2314f9d: tsc 0; `bunx vitest run` (MUONROI_TEST_WORKERS=2, 17m55s) 1260 files
passed, 7 skipped / 12199 tests passed, 1 expected fail, 19 skipped, 2 todo; `bun run test:bun`
15 pass / 0 fail; `bun run test:harness` (MUONROI_HARNESS_WORKERS=1, 11m50s) 100 files passed,
3 skipped / 349 tests passed, 16 skipped, 3 todo.

Findings pinned by the characterization (not fixed here):
- Count-based history graft. post-drain grafts `spliced.slice(deps.messages.length)` (convene
  and loop guard) and `phase1Response.messages.slice(deps.messages.length)` (SAMR), but AI SDK
  6.0.169 documents `response.messages` as only "the response messages that were generated
  during the call" (node_modules/ai/dist/index.d.ts:2512). The graft keeps messages only when the
  call generated more messages than the history already holds. Evidence: the convene test with a
  1-message history grafts the tool-result without its assistant tool-call; at e3755b00 the
  graft loop bodies (finalize:172 guard, :241 SAMR) never ran in the goldens that took both paths.
- A convene whose `result.response` rejects stays pending (`hasPendingCouncilConvene()` true
  afterwards), so a later drain can consume it, against the "never let the flag leak across
  turns" comment beside it.
- An aborted turn with a buffered structured answer persists it twice: the surfacing block and
  the abort block both call appendCompletedTurn.
- The grounding footnote is streamed and added to assistantText but not appended to the
  persisted messages, unlike the host footers; the turn-end re-render from persisted messages
  drops it.
- Route feedback, reportRouteOutcome, the PIL output mode and the agent_response log run before
  the output-limit and text-tool re-entries, so every re-entered attempt reports again (the
  output-limit test records routeFeedback, then the restart).
- The 10 silent handlers that moved (best-effort toasts, `closeMcp().catch(() => {})`, the JSON
  fallback parse, the agent_response fail-open, the grounding catch, the SAMR read) still log
  nothing; left as-is because the moves are verbatim.
