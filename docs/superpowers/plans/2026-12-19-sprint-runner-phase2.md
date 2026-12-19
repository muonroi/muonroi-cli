# sprint-runner.ts split, phase 2 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `runSprint` (SR = `src/product-loop/sprint-runner.ts`, 2763 lines at b0d48e76, `runSprint` SR:279-2763) into one module per sprint step, leaving `runSprint` as a ~120-line driver that threads an explicit environment and a small mutable state between them.

**Architecture:** Each step becomes a module-level (async generator) function `runXxx(env, state, …)` called with `yield*`. Values written once and read later are RETURNED; values written by several steps live in `SprintState` (one object, passed by reference). Read-only inputs live in `SprintEnv`. Extracted bodies are moved byte-identically: each function opens with `const { ctx, sprintN, cwd, … } = env;` so every line inside keeps its local names. Phase 1 (helpers out of SR) is `2026-12-19-sprint-runner-split.md`.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, `@vitest/coverage-v8`.

## Global Constraints

- Characterization tests for uncovered code land BEFORE the code moves, pass on the pre-move code, and each test commit carries at least one mutation check (break the code, watch the test fail, restore).
- Move commits are pure moves except the declared substitutions below; prove it with `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change` (moved vs non-moved line counts reported per commit).
- New modules never import `./sprint-runner.js` (15 test files replace that module with `{ runSprint: vi.fn() }`, e.g. `src/flow/__tests__/complexity-routing.spec.ts:24`) and keep the same relative specifiers, so `vi.mock` by path — including dynamic `await import("./verify-floor.js")` — still applies.
- Never split a `try/finally` that yields (SR:977-1078, 1139-1174, 1261-1338 move whole). `yield*` forwards `return()`/`throw()` to the inner generator, so a `finally` keeps running on cancellation.
- Throws stay throws (plan bail SR:690, degraded plan SR:707, impl failure SR:1108, CB-2 SR:2374/2379) and propagate through `yield*`.
- Exactly one copy of `_cb2RetryUsed` (SR:182); it moves with Step 7 and SR re-exports `_resetCb2RetryUsed` (imported from SR by `cb2-retry-bonus.test.ts:19`).
- `runSprint`'s export and signature unchanged; `RunSprintArgs` moves to `sprint-state.ts` and SR re-exports the type (`sprint-tracking.ts:32` imports it from SR).
- Silent-catch total never rises: `bun scripts/check-silent-catch.ts --update-baseline` (never `--force`). New catches log.
- `bun run lint:reachability --rev HEAD` clean (every new export is imported by SR or a sibling, no test-only exports); biome clean on touched files (`bun run lint` is red at base from the CRLF config — regressions only).
- Per commit: `bunx tsc --noEmit`, `bunx vitest run src/product-loop`, `bun run lint:silent-catch`, `bun run lint:reachability --rev HEAD`, biome on touched files. Commits 8, 11 and 19 also run the harness suite (`MUONROI_HARNESS_WORKERS=2`).
- Commit trailers: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01DtoU2rm3jWBj4wRhBzfRAE`.

## State model

- **Step-local** (stay local): `verifyRecipe` SR:315 and `greenfieldBuildFirst` SR:342 (Step 2); `assumptionContext`/`backlogAnchor`/`layoutContext`/`specLayoutCorrection` SR:473-543 and `planCouncilStats` SR:590 (Step 3); `implPrompt` SR:907, `implError*` SR:972-974 (Step 4); `evalCriteria` SR:2303 (Step 6).
- **Returned** (write-once, read later): `verifyAgent`+`verifyRecipe` (preflight), `planSynthesis`/`planQualityNote`/`councilTopic`/`productLlm` (plan), `verdict`/`currentCriteria` (judge), `iter` (record; its `.nextFocus` is then written by C5 through the reference).
- **`SprintEnv`** (read-only): `sprintN, ctx, productSpec, roleAssignments, history, carryOver?, phaseScope?, runDir, cwd, sprintSpendStart, noopProcess`.
- **`SprintState`** (multi-writer): `planArtifact` (SR:787/796/834, 1298, 2726), `residualPlanDeviations` (1285), `unfinishedTasks` (1310), `floorMustFixNote`, `floorDeltaFinal`, `floorChecksFinal`, `floorDetailFinal`, `structureCheckFinal` (1820-1824, 1932-1938), `goalGateBaseCommit` (1717, written inside every verify pass), `verifyResult`/`verifyVerdict`/`recipeFromVerify` (1817-1819, 1929-1931, 2015, 2124; `.error` mutated 2017/2039/2125), `verifyFixRecord` (1939/1966).
  The three verify fields are written unconditionally by Step 5 before any read; `createSprintState()` gives them inert initial values (`{ success: false }`, `"UNKNOWN"`, `null`) that no path can observe.

## Declared substitutions (the only non-moved lines)

1. Function headers/returns and the `const { … } = env;` destructure lines.
2. Multi-writer locals → `state.<name>` (commit 5, inside SR, before anything moves).
3. Step 2's `return undefined as unknown as IterationState;` → `return { halted: true };` (SR keeps the original line after `if (pre.halted)`).
4. Closure call sites gain their explicit arguments: `runDeterministicFloorOnly()` → `runDeterministicFloorOnly(passEnv)`, `foldDerivedTestCommandsIntoRecipe(r, t)` → `foldDerivedTestCommandsIntoRecipe(passEnv, r, t)`, fix-loop callback `(roundLabel) => runVerifyAndFloorPass(passEnv, state, roundLabel)`.
5. The six agent-runtime emit blocks (SR:405-418, 446-454, 878-892, 1385-1399, 1906-1919, 2255-2263) collapse into one helper (commit 4).

## Coverage at b0d48e76 (confirmed)

`MUONROI_TEST_WORKERS=4 bunx vitest run src/product-loop --coverage.enabled --coverage.include=src/product-loop/sprint-runner.ts`: 187 files / 1914 tests green; SR statements 85.34% (530/621), branches 70.03% (353/504), functions 79.54% (35/44), lines 85.88% (505/588).

Uncovered statement ranges: 215 226-232 348 477 551-554 734-737 818-831 853-855 918-928 938-944 964-967 998-1001 1028 1153-1156 1294-1308 1325-1330 1547-1551 1611-1638 1699-1701 1709-1712 1732-1736 1791-1810 1865-1893 1962-1979 1996-1998 2015-2026 2035-2043 2149-2180 2210-2216 2363-2381 2394 2517-2519 2543-2547 2568-2576 2673-2675 2740-2742. Uncovered functions: `noopProcess` (573), the cheap floor re-check `runFloorRecheck` (1864), and five `.catch` callbacks.

Corrections to the design's "likely uncovered" list, from the measurement: `onRoundStart` (1902) IS covered; the item-debate `"error"` arm (2753) IS covered; at 2393-2399 it is the MEASURED-cost arm (2394) that no test reached, not the UNMEASURED log. Not in the list but uncovered: the whole cheap re-check closure (1865-1893), the floor-throw arms (1611-1638), the CB-2 bonus through `runSprint` (2363-2381 — `cb2-retry-bonus.test.ts` re-implements the branch inline instead of driving it), self-verify FAIL/PASS (2015-2026).

## Tasks

### Task 1 — characterization (commit 1)
- [x] `sprint-runner-plan-impl-characterization.test.ts` (Steps 2-4c) and `sprint-runner-verify-record-characterization.test.ts` (Steps 5-9 + C5) covering the ranges above; mutation-check each area (16 mutations M1-M16, one per area, each must turn its test red).

### Task 2 — source-pin helper (commit 2)
- [x] `__tests__/sprint-runner-source.ts`: the concatenation of SR + an explicit list of `sprint-step-*.ts` / `sprint-verify-pass.ts` (never `sprint-impl-stage.ts`, which defines `withIsolatedImplDeadline`); every listed file must exist (the list grows in the commit that creates a file). `isolated-impl-cancellation.test.ts:187`, `isolated-impl-idle-deadline.test.ts:326`, `n4-budget-criteria-exit.test.ts:121,167` read it; assertions unchanged.

### Task 3 — moves
- [x] 3: `measureTestRunnerEvidence` + `PYTHON_DECLARATION_MANIFESTS` → `test-runner-evidence.ts`.
- [x] 4: `emitAgentRuntimeEvent` helper in `sprint-state.ts` (the six blocks; the helper's catch logs) — silent-catch 15 → 9 for SR.
- [x] 5: `SprintState`/`createSprintState` in `sprint-state.ts` (+ `RunSprintArgs`); route the multi-writer locals through `state` in SR. `SprintEnv` lands with its first reader (commit 6), and the `env` object with its first consumer (commit 8), so no commit adds an unused export or local.
- [x] 6: closures → module-level functions inside SR (`runDeterministicFloorOnly(env)`, `foldDerivedTestCommandsIntoRecipe(env, recipe, resolved)`, `runVerifyAndFloorPass(passEnv, state, roundLabel)`).
- [x] 7: pure move → `sprint-verify-pass.ts`.
- [x] 8: Step 2 → `runVerifyRecipePreflight` (`sprint-step-preflight.ts`). Harness suite.
- [x] 9: Step 3 topic (SR:460-567) → `buildCouncilTopic` (`sprint-step-plan.ts`).
- [x] 10: rest of Step 3 → `runPlanStage`.
- [x] 11: Step 4 → `runImplementStage` (`sprint-step-implement.ts`). Harness suite.
- [x] 12: Step 4b → `runCompletenessRecheck` (same module).
- [x] 13: Step 4c → `runAdherenceStage` (`sprint-step-adherence.ts`).
- [x] 14: Step 5 driver (SR:1816-2000) → `runVerifyStage` (`sprint-step-verify.ts`).
- [x] 15: self-verify, goal gate, failure tracking (SR:2002-2242) → `runSprintGates` (`sprint-step-gates.ts`).
- [x] 16: Steps 6-7 + `_cb2RetryUsed` → `runJudgeStage` (`sprint-step-judge.ts`); SR re-exports the reset.
- [x] 17: Steps 8-9 → `runRecordStage` (`sprint-step-record.ts`).
- [x] 18: C5 → `runItemDebateStage` (`sprint-step-item-debate.ts`).
- [x] 19: cleanup (SR imports, header comment, this plan's checkboxes, final baseline). Harness suite.

## Review Focus

1. A moved line that now reads a different binding (env field vs state field vs returned value) — the moved-line diff will NOT show this; the characterization tests are the guard.
2. Generator semantics across `yield*`: a `finally` that yields still runs when the consumer calls `return()`.
3. `vi.mock` coverage: a new module importing a collaborator through a different specifier would escape the mock.
4. The `state.verify*` initial values are never observed (Step 5 writes them unconditionally first).

Line numbers are SR at b0d48e76 and shift after each move: re-locate by symbol name.

## Result (executed 2026-12-19)

Moved vs non-moved +/- lines per commit (`git diff --color-moved=dimmed-zebra
--color-moved-ws=allow-indentation-change`, src/product-loop production files). Non-moved lines are
the declared substitutions: module headers/imports, `export`, function signatures, the env
destructure, call sites, the Step 2 return shape and (commit 5) the `state.` routing.

| # | commit | moved | non-moved |
|---|---|---|---|
| 3 | d18ab309 | +50 -50 | +14 -3 |
| 4 | 3a340e56 | +12 -40 | +42 -52 (six emit blocks -> two helpers) |
| 5 | 7d350794 | +67 -67 | +164 -117 (state routing) |
| 6 | cd2be20e | +449 -449 | +50 -8 |
| 7 | 171c8ef5 | +474 -474 | +26 -15 |
| 8 | 9c41f4c8 | +125 -125 | +51 -7 |
| 9 | 3700ccf1 | +112 -112 | +11 -0 |
| 10 | 63d1ddbe | +313 -313 | +37 -14 |
| 11 | e89e0148 | +242 -242 | +33 -1 |
| 12 | 7a462809 | +78 -78 | +15 -7 |
| 13 | 7725ed8e | +113 -113 | +30 -3 |
| 14 | ea4c67d8 | +173 -173 | +21 -1 |
| 15 | 205f70f5 | +245 -245 | +29 -1 |
| 16 | b1b9b5f5 | +147 -147 | +38 -2 |
| 17 | 611a6aef | +278 -278 | +34 -8 |
| 18 | 7de1ba15 | +115 -115 | +31 -0 |

Deviations from the design, each for a measured reason:
- `SprintEnv` landed in commit 6 and the `env` object in commit 8 (their first readers), so no
  commit added an unused export or local (reachability gate).
- The emit helper's catch logs at debug level instead of swallowing (No Silent Catch), so the
  silent-catch total went 508 -> 501 (sprint-runner.ts 15 -> 9; `--update-baseline` also
  tightened src/cli/config/index.ts 1 -> 0, already improved at base), not 15 -> 10.
- The remaining nine bare catches moved verbatim with their steps (plan 3, gates 1, judge 2,
  record 3); sprint-runner.ts ends at 0. Total 501 throughout commits 4-19.

Final sizes: sprint-runner.ts 2763 -> 179 (runSprint ~70 lines); sprint-state 174,
test-runner-evidence 62, sprint-verify-pass 495, sprint-step-preflight 151, -plan 465,
-implement 361, -adherence 140, -verify 192, -gates 271, -judge 180, -record 309,
-item-debate 143.

> Note: the branch was rebased onto develop d0821c9c before merge, so the commit hashes in the Result table are pre-rebase; match commits by subject.
