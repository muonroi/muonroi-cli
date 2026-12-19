# MessageProcessor.run split by responsibility — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Decompose `MessageProcessor.run` (src/orchestrator/message-processor.ts, MP; 1789 lines at
bcec65aa, `run` = MP:697-1788) by responsibility: every new module has ONE job, stated in its header.
`run()` becomes a driver that sequences value-passing phases and hands the result to
`executeToolEngine`.

**Architecture:** linear pipeline (the agent phase-3 shape): each phase takes the live `deps` plus
explicit inputs and returns an immutable record; locals that today are reassigned become return
fields (`userMessage` from D, `turnModelId`/`routeReason` from K, L, N, the user message pair from P).
Generator phases are entered with `const r = yield* phase(...)`; the orchestrator HALT becomes the
outcome `{ kind: "halt" }` that the driver returns on; throws propagate unchanged; no try/catch
around `yield*`. The engine argument bag keeps every key name and value.

**Spec:** design-mp-sr (read-only analysis at bcec65aa, MessageProcessor section) + the phase-3 rules
(`2026-12-19-agent-phase3.md`, Global Constraints).

## Global Constraints

- Characterization tests and pre-stream goldens FIRST; each test commit has at least one mutation
  check (mutate MP, watch the test fail, restore).
- Move commits: bodies verbatim except declared substitutions; prove with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`; report moved vs
  non-moved line counts per commit.
- Phases take `deps` (live: `deps.messages` is a view and P calls `deps.setMessages`), never a
  cached messages array. Shared input: `TurnEnv {deps, signal, sessionIdForBreadcrumbs}` and
  `PrepEnv = TurnEnv & {debug: {on, steps}}`; each phase destructures it to today's local names so
  moved bodies stay byte-identical.
- Side-effect order is kept exactly: breadcrumbs, status-bar writes, `_debugSteps` pushes (J, K, U),
  T before V (T reads `getPlanContext`), `getResumeDigest` read then reset, the cleaned
  `userMessage` before `setTurnUserGoalExcerpt`.
- `release()` removes the SAME `aborter` reference and keeps the `signal ===` ownership check.
- Neither MP nor the new modules drain steers: the dead `planSteerInjection` /
  `getSteerInjectionEnabled` imports are deleted (commit 4), never carried into a new module.
- Public surface stays: `MessageProcessor` (constructor + `run` signatures),
  `MessageProcessorDeps` type, `stripDsmlMarkup`, `SESSION_START_SYSTEM_TAG`, `sanitizeHookOutput`,
  `formatSessionStartHookNotice`, `preStreamPhase`, `reinjectTaggedSessionStartAcrossCompaction`
  (compaction-runner.ts:82) — all importable from message-processor.js. Three tests
  (`sub-session-delegation`, `sub-session-realdb`, `user-turn-characterization`) `vi.mock` MP
  exporting only `MessageProcessor`.
- New modules import neither orchestrator.ts nor ui/ nor message-processor.ts; functions ≤ 300 lines.
- The 12 MP silent-catch baseline entries travel with their code (`--update-baseline`; the total
  never rises; no `--force`). `lint:reachability --rev HEAD` after each commit.
- Commit 17 is the only behaviour change (test-first).
- Load: `MUONROI_TEST_WORKERS=2`, `MUONROI_HARNESS_WORKERS=1`; full suites at commits 4, 16 and the
  end; harness flow-pil-gate, flow-native-flow, watchdog-recovery, error-states, steer-inject
  (`MUONROI_HARNESS_RETRY=0`) at commits 10 and 16.

## Coverage at bcec65aa (confirmed)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/orchestrator/__tests__
src/product-loop/__tests__/sprint-runner-abort-ownership.test.ts --coverage.enabled
--coverage.include=src/orchestrator/message-processor.ts`: 204 files, 1998 passed + 1 expected
fail; MP statements 81.44% (395/485), branches 74.02% (322/435).

| Responsibility | MP lines | Stmts | Uncovered statement lines |
|---|---|---|---|
| leaves (hook sanitizer, notice, preStreamPhase, dead copies) | 236-696 | 121/131 | 243-259 (dead `computeEnvelopeChars`) |
| A own/borrow controller | 697-742 | 8/12 | 726-732 (external abort forwarding) |
| B turn-boundary resets | 743-790 | 9/10 | 768 (beginCompactionTurn throw) |
| C aborter | 791-844 | 9/15 | 816-822 (veto events → EE posttool) |
| D/E budget flag + intent fields | 845-858 | 5/6 | 850 (`--budget-rounds` cleaning) |
| F pre-stream hooks | 859-957 | 26/28 | 871 (initOAuthProvider failure), 887 (SessionStart hook failure) |
| G/H debug trace + prepareTurnContext | 958-968 | 8/8 | — |
| I flow sync | 969-995 | 8/13 | 974-981 (readState), 992 (sync failure) |
| J PIL values + telemetry | 996-1111 | 22/31 | 1010 (fallback banner), 1029-1031 (phase outcome), 1058 (debug), 1083-1084 |
| K router | 1112-1250 | 47/50 | 1192, 1196 (orchestrator HALT), 1238 (orchestrator rethrow) |
| L vision plan | 1251-1273 | 8/11 | 1259-1261 (native fallback) |
| M routing log | 1274-1301 | 4/4 | — |
| N provider re-detect | 1302-1376 | 21/33 | 1329-1356 (OAuth / key factory), 1364-1371 (disabled provider) |
| O user message pair | 1377-1404 | 15/15 | — |
| P vision proxy | 1405-1487 | 19/43 | 1414-1481 (history/turn proxy, failure strip) |
| Q/R provenance + write-ahead | 1488-1525 | 10/12 | 1513, 1520 (seq lookup throw) |
| S EE guidance + recall nag | 1526-1573 | 15/16 | 1570 (recall ledger import failure) |
| T system prompts | 1574-1647 | 15/16 | 1608 (resume digest reset) |
| U step router | 1648-1671 | 5/6 | 1664 (phase-2 debug step) |
| V plan carry-over + W/X engine | 1672-1749 | 14/18 | 1677-1679 (continuation plan rehydrate) |
| Y release + dedup report | 1750-1789 | 6/7 | 1768 (dedup re-serve report) |

After commit 2, `message-processor-characterization.test.ts` alone covers 81.03% (393/485); the
union with the suite above covers 465/485. Left uncovered: 243-259 (dead copy, deleted in commit
4), 768, 978-992 (readState / workflow sync failures), 1329-1343 (OAuth refresh failures), 1414
(string-content strip arm), 1570 (recall-ledger import failure) — all log-and-continue arms.

## New modules (one job each)

| Module | Charter |
|---|---|
| session-start-notice.ts | Sanitize, bound and tag a SessionStart hook's output, and find the tagged message across compaction. |
| pre-stream-phase.ts | Bracket one pre-stream phase with durable breadcrumbs while keeping the turn watchdog alive. |
| turn-prep-env.ts | Declare the shared input every pre-stream phase of a user turn reads (types only). |
| turn-abort-scope.ts | Own or borrow a turn's abort controller, arm the user-veto listener, and release both. |
| turn-boundary.ts | Open and close a user turn's per-turn counters, intent fields and dedup report. |
| pre-stream-hooks.ts | Run the hooks and readiness waits that precede a turn, surfacing the SessionStart notice. |
| turn-pil-context.ts | Sync local workflow state and derive the turn's PIL values and telemetry. |
| turn-model-routing.ts | Choose the model a turn runs on (router, vision plan, routing log) and its step routing. |
| turn-provider.ts | Resolve the provider for the routed model, falling back off unreachable or disabled ones. |
| turn-user-message.ts | Build the turn's user message pair and append it to the conversation with its write-ahead seq. |
| turn-vision-proxy.ts | Turn images in the history and the turn into text for a text-only model. |
| turn-context-notes.ts | Refresh the turn's system notes (EE guidance, recall nag) and carry the approved plan over. |
| turn-system-prompt.ts | Assemble the turn's system prompts and resolve its model runtime. |

## Tasks

- [x] 1. This plan + confirmed coverage.
- [x] 2. Characterization: fake deps + `vi.mock("../tool-engine.js")` capturing the bag; snapshot chunks, bag (functions masked), deps call log.
- [x] 3. Pre-stream goldens through a real Agent turn (engine-transcript.ts).
- [x] 4. Delete dead copies (`computeEnvelopeChars`, `RESPONSE_TOOL_SPAM_CAP`) and unused imports; stale header. Full suites.
- [x] 5. session-start-notice.ts + pre-stream-phase.ts leaves, re-exported from MP.
- [x] 6. turn-abort-scope.ts.
- [x] 7. turn-boundary.ts.
- [x] 8. pre-stream-hooks.ts.
- [x] 9. turn-pil-context.ts.
- [x] 10. turn-model-routing.ts. Harness subset.
- [x] 11. turn-provider.ts.
- [x] 12. turn-user-message.ts.
- [x] 13. turn-vision-proxy.ts.
- [x] 14. turn-context-notes.ts.
- [x] 15. turn-system-prompt.ts.
- [x] 16. Driver + header rewrite. Full suites + harness subset.
- [x] 17. Test-first fix: pre-engine exits leak the turn's abort controller.
- [x] 18. Outcome.

Line numbers are MP at bcec65aa; re-locate by name after each commit.

## Outcome (2026-12-20)

All 18 commits landed on `refactor/message-processor-split` (base develop bcec65aa; not pushed).
`MessageProcessor.run` is a 177-line driver that sequences the phase modules and calls
`executeToolEngine` with the unchanged argument bag; message-processor.ts 1789 -> 245 lines.
Every new module has a one-job header; the longest function is `routeTurnModel` (210 lines).

| Commit | Module | Lines | dimmed-zebra moved / non-moved (+/-) |
|---|---|---|---|
| 26779d70 | characterization test (17 scenarios) | 816 + snapshot | test only |
| c42e2ebe | engine-golden-prestream.test.ts (4 real-Agent goldens) | — | test only |
| 32bd0fe7 | dead copies + 141 unused import bindings + stale header | MP 1789 -> 1566 | deletions only |
| b8b52e85 | session-start-notice.ts, pre-stream-phase.ts | 333, 74 | 375 / +25 -3 |
| d5d95b48 | turn-abort-scope.ts | 130 | 102 / +27 -0 |
| fe6caafe | turn-boundary.ts | 112 | 82 / +27 -0 |
| b2f47fd8 | pre-stream-hooks.ts, turn-prep-env.ts | 119, 20 | 97 / +37 -0 |
| eb26e375 | turn-pil-context.ts | 175 | 135 / +42 -5 (biome reflow of 2 expressions) |
| 635cfb2d | turn-model-routing.ts | 289 | 216 / +86 -8 (HALT `return { kind: "halt" }`) |
| 2d4e0daa | turn-provider.ts | 94 | 70 / +26 -10 (biome reflow of 1 call) |
| 737bc302 | turn-user-message.ts | 101 | 55 / +47 -9 (biome reflow of 2 statements) |
| 92ee0748 | turn-vision-proxy.ts | 110 | 83 / +32 -2 |
| a8a11434 | turn-context-notes.ts | 75 | 57 / +17 -2 (biome reflow of 1 arrow) |
| b7c32f78 | turn-system-prompt.ts | 121 | 76 / +53 -0 |
| d35a142c | driver header + class doc | MP 245 | comments only, +18 -13 |
| 5cdecd7c | abort-scope release on pre-engine exits (the one behaviour change) | MP 245 | 123 re-indented / +15 -6 |

Non-moved counts are non-blank changed lines that dimmed-zebra did not detect as moved
(headers, imports, signatures, returns, driver call lines, and biome reflows after an indent
drop). Silent-catch: MP 12 -> 0 (2 deleted with the dead `computeEnvelopeChars`; 10 travelled:
turn-abort-scope 4, turn-boundary 1, pre-stream-hooks 2, turn-pil-context 2,
turn-model-routing 1); total 485 -> 483.

Behaviour change (commit 17): the orchestrator HALT return, pre-engine throws and a consumer
`.return()` at a pre-engine yield used to leave the turn's controller installed with its veto
listener attached, so the next turn saw a live controller and ran as nested
(`nextTurnOwnsController: false`, `vetoListeners: 1`). An outer try/finally now releases the
scope when the engine's finally did not; the engine path's order is unchanged (all 17 earlier
characterization snapshots byte-identical).

Not done / deferred: none of the 18 steps was skipped.

Final verification at 5cdecd7c (MUONROI_TEST_WORKERS=2, MUONROI_HARNESS_WORKERS=1): `bunx vitest
run` 1279 files passed / 7 skipped, 12446 tests passed + 1 expected fail; `bun run test:bun` 15
pass 0 fail; full harness 100 files passed / 3 skipped, 349 tests passed (16 skipped, 3 todo).
`tsc --noEmit` clean; `lint:reachability --rev HEAD` clean after every commit.

## Status

Done (18/18).
