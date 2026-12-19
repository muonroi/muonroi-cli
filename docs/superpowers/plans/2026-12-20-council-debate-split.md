# council debate split (runDebate), phase 2 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** every module has ONE job. Split `runDebate` (DB = `src/council/debate.ts`, 2281 lines at
develop 65916bc0, `runDebate` DB:133-2280, 2148 lines) into one module per debate step, leaving
`runDebate` as a short driver that threads an explicit environment and one mutable state object.

**Architecture:** the runSprint / executeToolEngine phase-2 method
(`2026-12-19-sprint-runner-phase2.md`, `2026-12-19-tool-engine-phase2.md`). Read-only inputs live in
`DebateEnv` (layered: setup → + `enrichedContext`/`panelLedger` after research → + round plan and loop
collections); values written by more than one step live in `DebateRunState` (one object, by
reference); write-once values are RETURNED by the step that writes them. Each step is a module-level
async generator called with `yield*`, whose body opens with `const { … } = env;` so moved lines keep
their local names. Goldens land first; state is routed inside debate.ts before anything moves.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, `@vitest/coverage-v8`.

## Module charters (one job each)

| Module | Job |
|---|---|
| `debate.ts` | `runDebate` driver: setup, env, step order, the round loop, re-exports. |
| `debate-run-state.ts` | The debate's shared types: `DebateEnv` layers, `DebateRunState` + `createDebateRunState`, `RoundContext`. |
| `debate-grounding-pass.ts` | The at-most-once grounding-verify pass (isolated fact-check + citation validation). |
| `debate-step-research.ts` | Decide whether to research, run the initial research call, build the enriched context. |
| `debate-step-openings.ts` | Parallel opening statements (stance recall seeds, panel ledger usage, failures). |
| `debate-step-round-plan.ts` | Resolve the round budget, per-round item focus, ceiling notes. |
| `debate-round.ts` | One round's shell: entry checks, pairing, round record, leader directive, step order, inter-round summary, checkpoint. |
| `debate-round-exchange.ts` | The parallel pair exchanges of one round (the four speaker turns, verbatim). |
| `debate-round-results.ts` | Render a round's results: pair-failure tracking, archive, persistence line, tool/round circuit breakers. |
| `debate-round-evaluate.ts` | Leader evaluation of a round incl. grounding pass, evidence bundle and fallback models. |
| `debate-round-apply.ts` | Apply an evaluation: criteria alignment, progress, stance rows, verdict, done record, next topic. |
| `debate-round-decide.ts` | After-evaluation decisions: mid-debate research, coverage extension, stop / converge / extend, escalation, evaluation-unavailable. |
| `debate-step-finalize.ts` | Closing verdict, post-loop grounding pass, budget note, density, closing summary, cleanup, returned state. |

## Global Constraints

- Goldens (`debate-golden-flow.test.ts`, `debate-golden-stops.test.ts`, helper `debate-golden.ts` +
  `debate-golden-mocks.ts`) land BEFORE any code moves; ≥1 mutation check per test commit.
- Move commits are verbatim except the declared substitutions below; prove it with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change` (moved vs non-moved
  line counts reported per commit).
- Routing rule: inside a step, any value the step or a callee WRITES is read as `state.x`. Here every
  routed value is read as `state.x` everywhere (a superset of the rule: identical to the original
  live-`let` semantics). The one local copy is `runningSummary` in the evaluate step (read-only there),
  so the pinned `buildLeaderEvidenceBundle({ exchanges: flatExchanges, runningSummary })` survives.
- `panelLedger` keeps its creation point: after research, before openings (DB:500-509 documents a TDZ crash).
- The pair-exchange closure (DB:1052-1241) moves as one block; its four turn blocks are not merged.
- No try/catch around `yield*`. No string literal changes (prompt pins `r1-instruction-preservation`
  + `r1-prompts-before.json`, snapshots `verified-evidence-prompts`, `debate-verify-before-eval`).
- New modules never import `./debate.js` or `./index.js`; they import collaborators through the same
  relative specifiers debate.ts uses (`./leader.js` is mocked partially by 16+ test files).
- Source pins read `__tests__/debate-source.ts` (debate.ts + an explicit module list); assertions unchanged.
- Silent-catch total never rises (`--update-baseline`, never `--force`); `lint:reachability --rev HEAD`
  clean; biome clean on touched files with `--line-ending=lf` (biome.json says CRLF, the repo stores LF).
- Per commit: `bunx tsc --noEmit`, `bunx vitest run src/council` (MUONROI_TEST_WORKERS=2),
  `bun run lint:silent-catch`, `bun run lint:reachability --rev HEAD`, biome on touched files.
  Commits 9 and 17: full `bunx vitest run` + harness `council-surface`, `council-plan-gate`,
  `plan-review-convergence` (MUONROI_HARNESS_WORKERS=1, MUONROI_HARNESS_RETRY=0).
- Product bugs found are recorded below, never fixed in a move commit.

## State model

- **`DebateRunState`** (22 multi-writer values): `runningSummary`, `researchFindings`,
  `researchWebWarned`, `lastEvidenceDensity`, `groundingVerifyRan`, `groundingVerifyText`,
  `verifiedEvidence`, `groundingVerifyTrace`, `roundCount`, `maxRounds`, `consecutiveRoundFailures`,
  `nextTopic`, `lastCriteriaMet`, `lastCriteriaDeferred`, `lastCriteriaEvidence`, `lastStanceRows`,
  `lastRoundOwnDeferred`, `coverageExtensionUsed`, `bestCriteriaMetCount`, `roundsSinceProgress`,
  `escalated`, `escalation`. Initial values are the original `let` initializers.
- **Collections** (`active`, `openingFailures`, `exchangeLogs`, `archive`, `announcedDisabled`,
  `consecutivePairFailures`, `droppedPairKeys`) are only changed in place → env members.
- **Returned**: `enrichedContext` (research), the round plan (`effectiveCeiling`, `perRoundFocus`,
  `effectivePlannedRounds`), `pairResults` (exchange), `{ evaluation, evalPhaseId, evalStart }`
  (evaluate), `{ hasPinned, aligned, alignedDeferred, pinnedUnmet }` (apply), `"stop" | "next"`
  (results / decide / round), `DebateState` (finalize).
- **`RoundContext`** (per round): `roundRec`, `roundTopic`, `roundItemFocus`, `pairs`, `steerBlock`,
  `leaderDirectiveBlock`, `roundDirective`, `stanceRoster`, `roundPhaseId`, `p2Start`.

## Declared substitutions (the only non-moved lines)

1. Module headers/imports/exports, function signatures, `const { … } = env|ctx;` destructures, returns.
2. Commit 3: the 22 values → `state.<name>` inside debate.ts (their `let` comments move onto the state fields).
3. Commit 4: `escalateStop(…)` / `runGroundingVerifyPass(…)` call sites gain `env, state`.
4. Commit 9: loop-body `break` → `return "stop"` (breaks of nested loops stay); the loop becomes
   `if ((yield* runDebateRound(env, state, round)) === "stop") break;`.
5. Step call sites in the round shell and driver.

## Coverage at 65916bc0 (confirmed)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/council --coverage.enabled --coverage.include=src/council/debate.ts`:
144 files / 1256 tests green; debate.ts statements 95.5% (574/601), branches 87.29% (426/488),
functions 88.73% (63/71), lines 95.65% (528/552).

Uncovered statements: 204-207 (isolated cost catch), 380 (stance-recall `.catch`), 916-920 (user
converge), 924 (`extra_round` budget break), 951 + 956-961 (dropped-pair skip, "All debate pairs
disabled"), 1128/1173/1214 (turn trace callbacks), 1176/1217 (round ≥2 usage callbacks), 1239 + 1335
(pair exchange catch), 1268-1272 (pair dropped), 1391-1400 (round circuit breaker), 1442-1447
(evidence-bundle fallback), 1510 (blocked fallback model), 1521 (fallback eval usage), 1756/1770
(mid-research traces).

Corrections to the design's gap list, from the measurement: "Debate cancelled" (906-909), "Leader
extending debate" (1953-1966), the "Debate ended with" closing verdict (2121-2156) and the closing
summary + its fallback (2200-2242) ARE covered; not in the list but uncovered: user converge, the
round circuit breaker, the evidence-bundle fallback, the blocked/usage eval fallback, the extra-round
budget break.

Goldens alone (18 tests) cover 95.67% of statements; with the suite every range above is covered
except: 380 (a `.catch(() => null)` on a promise the injected recall never rejects), 1239/1335 (no
callee inside the pair closure throws: debateWithRetry catches every llm error), and 951/956-961 —
**unreachable by construction** (finding F1 below).

## Tasks

- [x] 0 plan (this file) + coverage.
- [x] 1 goldens: 18 scenarios over flow + every loop exit; mutations M1-M4.
- [x] 2 `debate-source.ts` helper; repoint leader-directive-delivery, leader-judging-context, sessionless-interaction-log.
- [x] 3 `DebateRunState` in debate-run-state.ts; route the 22 values through `state` inside debate.ts.
- [x] 4 `DebateEnv`; `escalateStop` + `runGroundingVerifyPass` → module-level functions in debate.ts.
- [x] 5 grounding pass → debate-grounding-pass.ts.
- [x] 6 research → debate-step-research.ts.
- [x] 7 openings → debate-step-openings.ts.
- [x] 8 round plan → debate-step-round-plan.ts.
- [x] 9 round shell + RoundContext inside debate.ts (full suite + harness subset).
- [x] 10 exchange → debate-round-exchange.ts.
- [x] 11 results → debate-round-results.ts.
- [x] 12 evaluate → debate-round-evaluate.ts.
- [x] 13 apply → debate-round-apply.ts.
- [x] 14 decide (+ escalateStop, evaluation-unavailable) → debate-round-decide.ts.
- [x] 15 round shell → debate-round.ts.
- [x] 16 finalize → debate-step-finalize.ts.
- [x] 17 cleanup, plan result, full suites + harness.

## Review Focus

1. A moved line reading a different binding (local copy vs `state.x`), above all `maxRounds` /
   `nextTopic` / `roundsSinceProgress` around `escalateStop` — the moved-line diff will not show it;
   the escalation goldens are the guard.
2. `break` → `return "stop"` only for breaks of the round loop itself.
3. `vi.mock` reach: every new module imports collaborators by the same specifiers.

Line numbers are DB at 65916bc0 and shift after each move: re-locate by symbol name.

## Findings

- F1 "All debate pairs disabled" (DB:955-962) is unreachable: for `pairs` to be empty at round k+2,
  every pair present at round k+1 was dropped there, i.e. failed rounds k and k+1; every pair present
  at round k but gone at k+1 was dropped at k, so it failed round k too. Both rounds therefore had a
  failure ratio of 1, and the round circuit breaker (`consecutiveRoundFailures >= 2`, DB:1390) breaks
  the loop at round k+1, before the empty-pairs check runs. Recorded, not changed.
- F2 `runDebate`'s stance-recall prefetch ends in `.catch(() => null)` (debate.ts, stanceRecallPromise):
  a rejection is dropped without a log line. The comment relies on makeStanceRecall's never-throws
  contract; `lint:silent-catch` does not count promise `.catch` callbacks. Pre-existing, not moved.
- F3 The pair-exchange `catch` (now debate-round-exchange.ts) and its "[Discussion error: …]" line
  (debate-round-results.ts) are unreached by the whole suite + goldens: every callee in the pair
  closure catches its own errors (debateWithRetry wraps each llm.debate call). Kept as a guard.

## Result (executed 2026-12-20)

Moved vs non-moved +/- lines per commit (`git diff --color-moved=dimmed-zebra
--color-moved-ws=allow-indentation-change`, `src/council/*.ts` production files). Non-moved lines are
the declared substitutions: module headers/imports, signatures, `const { … } = env|ctx|applied;`
destructures, returns, call sites, types in debate-run-state.ts, and (commit 3) the `state.` routing.

| # | commit | moved | non-moved |
|---|---|---|---|
| 3 | route 22 values through DebateRunState | +60 -60 | +208 -160 (routing + biome reflow) |
| 4 | DebateEnv; escalateStop + grounding pass module-level | +151 -151 | +109 -16 |
| 5 | debate-grounding-pass.ts | +121 -121 | +23 -4 |
| 6 | debate-step-research.ts | +118 -116 | +41 -8 |
| 7 | debate-step-openings.ts (+ DebatePanelEnv) | +141 -141 | +50 -3 |
| 8 | debate-step-round-plan.ts | +84 -84 | +28 -2 |
| 9 | runDebateRound inside debate.ts (+ DebateLoopEnv) | +1201 -1201 | +73 -9 |
| 10 | debate-round-exchange.ts (+ RoundContext) | +214 -207 | +71 -5 |
| 11 | debate-round-results.ts | +151 -151 | +35 -15 |
| 12 | debate-round-evaluate.ts | +140 -140 | +42 -10 |
| 13 | debate-round-apply.ts | +171 -171 | +44 -4 |
| 14 | debate-round-decide.ts | +389 -389 | +63 -13 |
| 15 | debate-round.ts | +278 -278 | +26 -24 |
| 16 | debate-step-finalize.ts | +185 -185 | +40 -2 |
| 17 | cleanup: createDebateEnv, runMidDebateResearch, headers | +124 -124 | +29 -3 |

Deviations from the design, each for a measured reason:
- `RoundContext` landed in commit 10 (its first reader, the exchange), not commit 9, so no commit
  added an unused local (biome noUnusedVariables) — same rule the sprint-runner split followed.
- Every routed value is read as `state.x` (also where a step only reads it) instead of copying
  read-only values out at the top: identical to the original live `let` semantics, so no step can
  read a stale copy. The single copy is `runningSummary` before the pinned evidence-bundle shorthand.
- Commit 13's apply call destructured its result (the decision code still in the shell read the
  names); commit 14 switched it to `const applied = …` when that code moved.
- `let userExtendedThisRound` moved from the round's top to just before its only users (commit 14).
- Commit 17 also split `runMidDebateResearch` out of `decideAfterEvaluation` (305 → 212 lines,
  limit 300) and moved runDebate's setup verbatim into `createDebateEnv` in debate.ts
  (`createDebateRunState()` now follows it; both are side-effect-free), making runDebate a
  123-line driver.
- Biome's safe fix removed debate.ts's pre-existing unused `CouncilPanelLedgerEntry` import (commit 5).

Final sizes: debate.ts 2281 → 318 (runDebate 2148 → 123 lines). Modules: debate-round-decide 455,
debate-round 300, debate-round-exchange 250, debate-run-state 223, debate-step-finalize 221,
debate-round-apply 198, debate-round-results 182, debate-step-openings 178, debate-round-evaluate 169,
debate-step-research 156, debate-grounding-pass 142, debate-step-round-plan 102. Largest functions:
runDebateRound 268, runPairExchanges 216, decideAfterEvaluation 212, runFinalizeStep 190.

Baselines: silent-catch total 495 throughout (debate.ts had 0; no catch was added or lost);
reachability clean at every commit; biome: the two pre-existing `noExplicitAny` casts moved with the
openings code, every new module otherwise clean (`--line-ending=lf`).

Verification at HEAD (commit 17): tsc 0; `bunx vitest run` (MUONROI_TEST_WORKERS=2, 938 s)
1276 files passed / 7 skipped, 12408 tests passed, 1 expected fail, 19 skipped, 2 todo;
`bun run test:bun` 15 pass / 0 fail; harness subset council-surface + council-plan-gate +
plan-review-convergence (MUONROI_HARNESS_WORKERS=1, MUONROI_HARNESS_RETRY=0) 3 files / 8 tests;
full `bun run test:harness` (MUONROI_HARNESS_WORKERS=1, 705 s) 100 files passed / 3 skipped,
349 tests passed, 16 skipped, 3 todo. Commit 9 ran the same full suite (1276 / 12408, 1 expected
fail) + harness subset (3 / 8); every other move commit ran `src/council` (146 files / 1274 tests,
the 18 goldens among them, unchanged from commit 1 onward).

Merge note: sessionless-interaction-log.test.ts:74 now spreads DEBATE_SOURCE_FILES; the parallel
llm.ts split edits the same line to add its modules (trivial conflict).

