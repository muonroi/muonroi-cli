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
- [ ] `sprint-runner-plan-impl-characterization.test.ts` (Steps 2-4c) and `sprint-runner-verify-record-characterization.test.ts` (Steps 5-9 + C5) covering the ranges above; mutation-check each area (16 mutations M1-M16, one per area, each must turn its test red).

### Task 2 — source-pin helper (commit 2)
- [ ] `__tests__/helpers/sprint-runner-source.ts`: the concatenation of SR + an explicit list of `sprint-step-*.ts` / `sprint-verify-pass.ts` (never `sprint-impl-stage.ts`, which defines `withIsolatedImplDeadline`); every listed file must exist (the list grows in the commit that creates a file). `isolated-impl-cancellation.test.ts:187`, `isolated-impl-idle-deadline.test.ts:326`, `n4-budget-criteria-exit.test.ts:121,167` read it; assertions unchanged.

### Task 3 — moves
- [ ] 3: `measureTestRunnerEvidence` + `PYTHON_DECLARATION_MANIFESTS` → `test-runner-evidence.ts`.
- [ ] 4: `emitAgentRuntimeEvent` helper in `sprint-state.ts` (the six blocks; the helper's catch logs) — silent-catch 15 → 9 for SR.
- [ ] 5: `SprintState`/`createSprintState` in `sprint-state.ts` (+ `RunSprintArgs`); route the multi-writer locals through `state` in SR. `SprintEnv` lands with its first reader (commit 6), and the `env` object with its first consumer (commit 8), so no commit adds an unused export or local.
- [ ] 6: closures → module-level functions inside SR (`runDeterministicFloorOnly(env)`, `foldDerivedTestCommandsIntoRecipe(env, recipe, resolved)`, `runVerifyAndFloorPass(passEnv, state, roundLabel)`).
- [ ] 7: pure move → `sprint-verify-pass.ts`.
- [ ] 8: Step 2 → `runVerifyRecipePreflight` (`sprint-step-preflight.ts`). Harness suite.
- [ ] 9: Step 3 topic (SR:460-567) → `buildCouncilTopic` (`sprint-step-plan.ts`).
- [ ] 10: rest of Step 3 → `runPlanStage`.
- [ ] 11: Step 4 → `runImplementStage` (`sprint-step-implement.ts`). Harness suite.
- [ ] 12: Step 4b → `runCompletenessRecheck` (same module).
- [ ] 13: Step 4c → `runAdherenceStage` (`sprint-step-adherence.ts`).
- [ ] 14: Step 5 driver (SR:1816-2000) → `runVerifyStage` (`sprint-step-verify.ts`).
- [ ] 15: self-verify, goal gate, failure tracking (SR:2002-2242) → `runSprintGates` (`sprint-step-gates.ts`).
- [ ] 16: Steps 6-7 + `_cb2RetryUsed` → `runJudgeStage` (`sprint-step-judge.ts`); SR re-exports the reset.
- [ ] 17: Steps 8-9 → `runRecordStage` (`sprint-step-record.ts`).
- [ ] 18: C5 → `runItemDebateStage` (`sprint-step-item-debate.ts`).
- [ ] 19: cleanup (SR imports, header comment, this plan's checkboxes, final baseline). Harness suite.

## Review Focus

1. A moved line that now reads a different binding (env field vs state field vs returned value) — the moved-line diff will NOT show this; the characterization tests are the guard.
2. Generator semantics across `yield*`: a `finally` that yields still runs when the consumer calls `return()`.
3. `vi.mock` coverage: a new module importing a collaborator through a different specifier would escape the mock.
4. The `state.verify*` initial values are never observed (Step 5 writes them unconditionally first).

Line numbers are SR at b0d48e76 and shift after each move: re-locate by symbol name.
