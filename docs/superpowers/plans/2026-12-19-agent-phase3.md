# Agent class split, phase 3 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Decompose `Agent.processMessageCore` (815 lines, OT:2801-3615 at e3755b00) and the two
dependency builders (`_buildMessageProcessorDeps` OT:3625-3979, `_buildBatchTurnRunnerDeps`
OT:2598-2685) of `src/orchestrator/orchestrator.ts` (OT, 4171 lines) by responsibility: every new
module has ONE job, stated in its header.

**Architecture:** `processMessageCore` becomes a delegator `yield* runUserTurn(this.turnHost(), …)`
(the `runCouncilV2Core` shape). `turnHost()` is a late-bound view of the Agent (get/set accessors over
fields, closures over methods; `Object.defineProperties`, never a spread) so the child turn of a
forked sub-session reads the child session/model at use time and `vi.spyOn(agent, …)` keeps working.
The deps builders stay on Agent as adapters (they are spied/called directly by tests) and share one
`_turnRunnerDepsBase()`; their real logic moves out.

**Spec:** design-pmc-phase3 (read-only analysis at e3755b00) + phase-2 rules
(`2026-12-19-agent-phase2.md`, Global Constraints).

## Global Constraints

- Characterization tests FIRST, each test commit with at least one mutation check (mutate OT, watch
  the test fail, restore).
- Move commits: bodies verbatim except the declared `this.x` → `host.x` substitutions; prove with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`; report moved vs
  non-moved line counts.
- Always `yield*` into an extracted generator (never re-wrap with `for await`); the helper chunk filter
  (OT:3300-3311) keeps its `for await`. `abortController` is compared by identity through the host at
  use time. No `yield` between `isSubSessionForked = true` and the fork's return.
- Static vs dynamic import choice per call stays verbatim (tests `vi.mock` by path:
  `storage/transcript.js`, `pil/llm-classify.js`, `storage/db.js`, `flow/compaction/index.js`).
- New modules import neither orchestrator.ts nor ui/ nor index.
- Spied/public methods stay on Agent: `_buildMessageProcessorDeps`, `_buildBatchTurnRunnerDeps`,
  `runProductLoopV1`, `processMessage`, `recordUsage`, `sendDelegation`/`waitForDelegation` bodies.
- Interfaces of message-processor.ts, batch-turn-runner.ts, tool-engine*.ts, turn-runner-deps.ts do
  not change. tests/arch/delegation-preserved.test.ts passes unchanged.
- Silent-catch total never rises (`--update-baseline`, no `--force`); `lint:reachability --rev HEAD`
  and `lint:hardcoded-ids` clean.
- Commit 16 is the only behaviour change (test-first).

## Coverage at e3755b00 (confirmed)

`bunx vitest run src/orchestrator tests/arch src/product-loop/__tests__/sprint-runner-abort-ownership.test.ts
--coverage.enabled --coverage.include=src/orchestrator/orchestrator.ts`: 255 files, 2411 passed +
1 expected fail; OT statements 72.98% (1048/1436), branches 67.63% (581/859).

| Responsibility | OT lines | Stmts | Uncovered statement lines |
|---|---|---|---|
| batch deps builder | 2598-2685 | 4/46 | every member except `createTools` |
| B route classification | 2801-2887 | 33/36 | 2872-2873, 2877 (classifier throw: cancelled vs failed) |
| C+D escalation, ENTER_IDEAL | 2888-2940 | 4/12 | 2914-2917, 2922, 2930, 2932, 2938 (all of D) |
| E silent rotation | 2941-2987 | 26/26 | — |
| F fork / resume | 2988-3235 | 85/88 | 3083, 3088-3089 (relatedness classifier mock-mode / throw) |
| G execution setup | 3236-3274 | 16/20 | 3266, 3268-3269 (external abort forwarding) |
| H attempt loop + stall | 3275-3435 | 57/67 | 3303-3305 (helper error chunk), 3344, 3350, 3381, 3392, 3399, 3430 |
| I auto-commit | 3436-3456 | 1/8 | 3437-3450 (all arms) |
| J absorb | 3457-3532 | 32/34 | 3481 (cwd restore failure), 3518 |
| K main acceptance | 3533-3584 | 13/22 | 3553-3572 (stall + rethrow) |
| M post-turn enter_ideal | 3585-3615 | 3/9 | 3595-3612 |
| processor deps builder | 3625-3979 | 120/161 | 3818, 3826, 3845 (consult arms), 3912-3973 (handler guards), 3781, 3797, delegators |

## New modules (one job each)

| Module | Charter |
|---|---|
| interactive-handlers.ts | Ask the human through a registered handler, failing closed and holding the watchdogs open while they answer. |
| consult-parent.ts | Answer a sub-session's question with one LLM call grounded in its parent session's transcript. |
| turn-tool-load.ts | Record a turn's tool-output load for reactive escalation and log the heavy-turn telemetry. |
| turn-host.ts | Declare the late-bound Agent view the user-turn modules read and write (types only). |
| turn-routing.ts | Decide where a user turn runs (direct, sub-session, rotation, /ideal) before it starts. |
| ideal-turn-entry.ts | Start the /ideal product loop from inside a chat turn, failing open. |
| session-rotation.ts | Rotate an over-full session into a child seeded with a compaction summary. |
| sub-session-fork.ts | Fork or resume a helper sub-session for this turn, rolling back on failure. |
| sub-session-absorb.ts | Restore the parent session exactly and persist the helper's receipt into it. |
| watched-turn.ts | Run a processor turn under the top-level watchdog, retrying a helper's transient failures. |
| turn-stall-finalize.ts | Turn a watchdog kill into the durable error artifacts a crashed turn leaves. |
| helper-acceptance.ts | Run main's turn that accepts or rejects the helper's evidence. |
| turn-driver.ts | Sequence one user turn: route, fork, run, commit, absorb, accept, dispatch /ideal. |

## Tasks

- [ ] 1. test routing: ENTER_IDEAL dispatch/fallthrough/flag-off, reactive escalation, classifier failure vs cancel, top-level steer reset.
- [ ] 2. test post-turn enter_ideal, auto-commit arms, external abort forwarding.
- [ ] 3. test stall arms, acceptance stall + rethrow, absorb cwd failure, ledger re-arm, resume rollback.
- [ ] 4. test deps closures (processor + batch builders).
- [ ] 5. extract interactive-handlers.ts.
- [ ] 6. extract consult-parent.ts + turn-tool-load.ts.
- [ ] 7. shared deps base `_turnRunnerDepsBase()`.
- [ ] 8. `turnHost()` + `TurnHost` type (turn-host.ts). Full suites.
- [ ] 9. turn-routing.ts.
- [ ] 10. ideal-turn-entry.ts.
- [ ] 11. session-rotation.ts.
- [ ] 12. sub-session-fork.ts.
- [ ] 13. sub-session-absorb.ts.
- [ ] 14. watched-turn.ts + turn-stall-finalize.ts + helper-acceptance.ts.
- [ ] 15. turn-driver.ts, prune imports. Full suites.
- [ ] 16. test-first fix for the pre-try gap (a throw between the fork's end and the absorb `try`
  leaves the child session/model on the Agent) + this plan's outcome.

Line numbers are OT at e3755b00; re-locate by name after each commit.

## Status

In progress.
