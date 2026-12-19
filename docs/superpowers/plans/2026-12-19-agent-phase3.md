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

- [x] 1. test routing: ENTER_IDEAL dispatch/fallthrough/flag-off, reactive escalation, classifier failure vs cancel, top-level steer reset.
- [x] 2. test post-turn enter_ideal, auto-commit arms, external abort forwarding.
- [x] 3. test stall arms, acceptance stall + rethrow, absorb cwd failure, ledger re-arm, resume rollback.
- [x] 4. test deps closures (processor + batch builders).
- [x] 5. extract interactive-handlers.ts.
- [x] 6. extract consult-parent.ts + turn-tool-load.ts.
- [x] 7. shared deps base `_turnRunnerDepsBase()`.
- [x] 8. `turnHost()` + `TurnHost` type (turn-host.ts). Full suites.
- [x] 9. turn-routing.ts.
- [x] 10. ideal-turn-entry.ts.
- [x] 11. session-rotation.ts.
- [x] 12. sub-session-fork.ts.
- [x] 13. sub-session-absorb.ts.
- [x] 14. watched-turn.ts + turn-stall-finalize.ts + helper-acceptance.ts.
- [x] 15. turn-driver.ts, prune imports. Full suites.
- [x] 16. test-first fix for the pre-try gap (a throw between the fork's end and the absorb `try`
  leaves the child session/model on the Agent) + this plan's outcome.

Line numbers are OT at e3755b00; re-locate by name after each commit.

## Outcome (2026-12-20)

All 16 commits landed on `refactor/process-message-core` (not pushed). `Agent.processMessageCore` is a
3-line delegator `yield* runUserTurn(this.turnHost(), …)`; orchestrator.ts 4171 -> 3306 lines.

| Module | Lines | dimmed-zebra moved / non-moved |
|---|---|---|
| interactive-handlers.ts | 107 | 57 / OT -13 +31, module +50 (4 body lines `self.` -> `host.`) |
| consult-parent.ts + turn-tool-load.ts | 63 + 55 | 62 / OT -19 +33, modules +56 (13 body lines `self.` -> `host.`) |
| shared deps base (in OT) | — | 23 + 21 / -62 (processor duplicates deleted) +26 |
| turn-host.ts | 67 | types only; commit 8 rewrote 138 code lines `this.` -> `host.` in place (proof: every removed line equals an added line after the substitution) |
| turn-routing.ts | 117 | 92 / OT +4, module +27 |
| ideal-turn-entry.ts | 82 | 50 / OT -2 +4, module +32 (`return;` -> `return true;`, final `return false;`) |
| session-rotation.ts | 67 | 46 / OT +2, module +21 |
| sub-session-fork.ts (+ overlay in sub-session-tool-contract.ts) | 289 | 249 / OT -9 +7, modules +57 (1 body line: the overlay call) |
| sub-session-absorb.ts | 120 | 86 / OT +12, module +38 |
| watched-turn.ts, turn-stall-finalize.ts, helper-acceptance.ts | 117, 133, 52 | 200 / OT -8 +28, modules +107 (2 `yield*` calls, 1 suppression dropped) |
| turn-driver.ts | 196 | 154 / OT -3 +3, module +25; commit 16 added prepareTurnRun + the restore catch |

Deps builders: `_buildMessageProcessorDeps` 355 -> 153 lines, `_buildBatchTurnRunnerDeps` 88 -> 26, plus the
shared `_turnRunnerDepsBase()` (67) composed with `withMembers()` (property descriptors, never a spread).

Decisions that differ from the design, with evidence:
- No TurnRunState object. `helperFailure` is returned by `runWatchedTurn` and `helperReceipt` by
  `absorbSubSession`: a value written before a throw is never read, because the absorb only builds a
  receipt when `helperTurnSettled` is true, which needs the watched run to return normally (OT:3434,
  3502 at e3755b00), and acceptance needs a receipt (OT:3533-3537).
- `enterSubSession` always returns `{isSubSessionForked, parentSessionId, subSessionId,
  parentCarriedDelegationLedger}` (the exact values the locals held), not `handle | null`.
- Auto-commit (OT:3436-3455) stays in turn-driver.ts: the design named no module for it.
- The dynamic `import("./turn-watchdog.js")` stays one call in the turn; its exports travel as a
  `TurnWatchdogKit`.

Commit 16 (the only behaviour change): a throw between the end of the fork and the absorb `try`
(MessageProcessor construction, `getNextMessageSequence`, `snapshotDirtyPaths`, the watchdog import) left
the child's session/model/conversation and helper ownership on the Agent. Test first
(user-turn-characterization.test.ts, "setup between the fork and the watched run": red with
`expected 'session-active-child' to be 'session-parent'`), then the fix: the setup runs in
`prepareTurnRun`; on a throw the driver logs, runs `absorbSubSession` without a receipt, and rethrows.

Coverage of the new modules under the 11 turn test files: statements 100% for every turn module except
sub-session-absorb.ts 97.7% (the non-`delegation_read` `continue`, uncovered in OT too) and
turn-driver.ts 96.8% (the host-turn allowance line, covered by the wider orchestrator suite at e3755b00).

Notes for a phase 4 (OT >= 1500 needs it): delegation tool surface, permission elevation, session
persistence, background notifications (see design-pmc-phase3 "Expected").

Final verification at 20b7044e: `bunx vitest run` 1261 files passed (7 skipped), 12316 tests passed + 1
expected fail; `bun run test:bun` 15 pass; harness (`MUONROI_HARNESS_WORKERS=1`) 100 files passed
(3 skipped), 349 tests passed.

## Status

Done.

> Review note (M2): the setup-throw restore reuses absorbSubSession, so the parent is reloaded from storage (loadTranscriptState / session.model), not rolled back from the in-memory pre-fork snapshot the fork catch uses. In-memory state that was never persisted follows the absorb rules.
