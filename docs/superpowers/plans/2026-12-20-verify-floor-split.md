# product-loop/verify-floor.ts split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `src/product-loop/verify-floor.ts` (VF, 1365 lines at develop 78903ae3; unchanged by the
verify-fix-loop series on this branch) BY RESPONSIBILITY so every module has ONE job. `verify-floor.ts`
keeps the floor pass itself (`runVerifyFloor` + `foldMeasuredCoverage`) and re-exports the public API,
so none of its 9 production importers or ~25 test importers changes. Behaviour-preserving moves only;
bugs found (F1-F3 below) are recorded, NOT fixed.

**Architecture:** VF holds no loop state: every function is already free-standing, so this split is
pure moves of whole top-level declarations (no state object, no step functions). Each new module imports
its collaborators with the SAME specifiers VF used (`../utils/logger.js`, `../utils/git-spawn.js`,
`../utils/process-tree.js`, `../verify/recipes.js`, `./verify-baseline.js`, …) so `vi.mock` by path keeps
intercepting, and never imports `./verify-floor.js` (seven tests replace that whole module with a factory
holding only `runVerifyFloor` / `resolveFloorCommands` / `applyVerifyFloor` / `readBaselineVerifyCostMs`).

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, `@vitest/coverage-v8`.

## Module charters (one job each)

| Module | Job | From VF (78903ae3) |
|---|---|---|
| `verify-floor.ts` | Run the floor pass: enable gate, plan commands, load the baseline, run the gates with the early stop, delta + measured coverage, log, result; re-export the public API | 1-51, 409-422, 926-1047 |
| `verify-floor-types.ts` | The floor's data contracts (types only): verdict, progress beat, per-command check, result, run / capture options and capture result | 103-280 |
| `verify-floor-config.ts` | Read the floor's env gates: whole floor, test tier, per-command timeout, style-gate blocking | 88-89, 282-285, 298-322, 345-348 |
| `verify-floor-commands.ts` | Discover the gate commands and the ecosystem from disk (never from the model) and classify style gates | 324-343, 350-407 |
| `verify-floor-gate.ts` | Execute ONE gate command as a child process (timeout / silence window, abort, tree kill, capped capture) and classify its evidence | 91-101, 424-680 |
| `verify-floor-git.ts` | Read the git identity of the tree under test and the files changed since a baseline | 682-783 |
| `verify-floor-report.ts` | Render the floor's human/agent-readable detail (headline per failure kind, per-command lines, notes) | 785-924 |
| `verify-floor-baseline-io.ts` | The floor's baseline record I/O: which witness applies, capture at run start (witness, then in-tree), read back the measured cost | 287-296, 1049-1210, 1280-1365 |
| `verify-floor-verdict.ts` | Fold the floor result into the sprint verdict (authoritative both ways, only where entitled) | 1212-1278 |

`runFloorCommand` (VF 447-680, 234 lines) moves whole: one job (run one gate), under the 300 limit; its
inner closures (`finish`, `armTimer`, `onAbort`, `sink`) share eight locals and are not split.

## Declared substitutions (the only non-moved lines)

1. Module headers, imports, `export` on moved declarations that another module now needs (`tail`,
   `resolveWitnessPath`, `computeChangedFilesSinceBaseline`, `formatFloorDetail`, `envDisabled`,
   `DEFAULT_COMMAND_TIMEOUT_MS`), the facade re-exports in `verify-floor.ts`.
2. Cleanup commit: stale cross-module positional comments ("below" / "above" / "this module"), the VF
   header's map of where the parts live, this plan's Result / Status.

Never: string-literal changes (log prefixes stay `[verify-floor]`, the `killProcessTree` / `runGitSpawn`
label stays `"verify-floor"`), reordering a log relative to a spawn, turning a dynamic import static,
`import … from "./verify-floor.js"` in a new module.

## Global constraints

- Goldens land FIRST and pass on the unsplit code; at least one mutation check per module. Never changed
  by a later commit.
- Moves verbatim; per commit report moved vs non-moved `+/-` (dimmed-zebra, production files).
- `vi.mock` reach (grep at 78903ae3): full-factory mocks of `../verify-floor.js` in goal-contradiction-callsite,
  goal-gate-skip-record, plan-adherence-artifact, sprint-plan-artifact-integration, sprint-task-status-integration;
  partial (importOriginal) in sprint-runner-plan-impl-characterization, sprint-runner-verify-record-characterization
  (`runVerifyFloor`, `resolveFloorCommands`), sprint-verify-budget-characterization (`readBaselineVerifyCostMs`).
  All consumers import through `./verify-floor.js` (sprint-verify-pass dynamic imports, sprint-verify-budget,
  phase-runner, tools/run-gate.ts, sprint-state): unchanged, so every mock still intercepts.
- Dynamic imports of VF (`sprint-verify-pass.ts` x3, `sprint-verify-budget.ts`, `phase-runner.ts`) stay
  dynamic; tests that warm `../verify-floor.js` before faking timers (verify-budget-scaling,
  verify-child-liveness, verify-watchdog-human-pending) warm the new modules transitively (static imports).
- No source pins: no test `readFileSync`s VF; `scripts/__tests__/export-reachability.test.ts:14` and
  several test comments cite VF line numbers in prose only.
- Silent-catch: VF has 0 baseline entries; total never rises. Hardcoded-ids: VF has none.
- Functions <= 300 lines, files <= 1000. One-job header per module.
- Per commit: `bunx tsc --noEmit`; `MUONROI_TEST_WORKERS=2 bunx vitest run` on the gate tests
  (verify-floor*, coverage-measurement, floor-gate-could-not-run, ideal-no-wallclock-ceilings,
  test-command-derivation, verify-baseline*, verify-budget-scaling, verify-child-liveness,
  verify-watchdog-human-pending, sprint-runner*, sprint-verify-budget*, goal-*, plan-adherence-artifact,
  sprint-plan-artifact-integration, sprint-task-status-integration, src/tools run-gate tests);
  `lint:silent-catch`; `lint:hardcoded-ids`; `lint:reachability --rev HEAD`; biome (`--line-ending=lf`).
  Full `bunx vitest run` + `bun run test:bun` at the end.

## Coverage at 78903ae3 (confirmed)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/product-loop src/tools/__tests__ --coverage.enabled
--coverage.include=src/product-loop/verify-floor.ts`: 215 files / 2313 tests green (1 skipped);
VF statements 288/334 (86.2%), branches 226/292 (77.4%).

Uncovered statement lines: 320 (timeout env), 369/378 (discovery throw), 395/405 (ecosystem throw),
426 (tail truncation), 473 (pre-aborted), 504-534 (spawn throw, abort handler), 560-566 (post-kill
grace), 583 (capture cap), 592-593 (child `error` event), 635/643 (coverage parser throw), 791 (bullet
overflow), 813/821/832/834 (headline: unattributable build, test-unattributable, infra, default),
919 (tests-skipped note on PASS), 937/945/950 (disabled floor), 1070 (no destination), 1129
(unattributable test at baseline), 1179 / 1190-1195 (witness / in-tree write failures), 1358 (null record).

## Goldens (`src/product-loop/__tests__/verify-floor-golden.test.ts` + `.snap`)

Real processes, real temp dirs (see the file header for the scrub rules). Scenarios: runVerifyFloor
(disabled, no commands, tests-skipped-to-nothing, pass + coverage, pass with tests skipped, discovered
commands, build broken, tests failing absolute, unnamed failure, zero tests, could not run, timeout);
baseline capture + delta (git repo red tests: same / regression / all fixed; build red at baseline:
same / introduced / green; build broken now; unattributable baseline; default witness via run id +
flowDir; witness write fails; in-tree write fails; no destination); one gate command (errorSet,
ids + formats + coverage, dotnet grammar miss, pre-aborted, aborted mid-run); git identity (non-git,
clean, dirty + rename); baseline cost read (10 record states, witness preference); pure helpers (env
gates over 10 values, style gates, discovery, coverage fold, applyVerifyFloor 3x4); more failure shapes
(long output + name cap, green baseline -> test-unattributable, discovery probe throws, blank discovered
entries, build-only run never probes the ecosystem, coverage parser throws); capture with a red first
build; a legacy baseline without a build errorSet. 32 tests. `../../verify/recipes.js` and
`../../verify/coverage-parsers.js` are pass-through spies by path (pins the specifiers of the new
modules; counts profile probes; reaches the discovery and coverage-parser catches).

Goldens-only coverage of VF (before the last 4 additions): statements 312/334, branches 250/292.
Uncovered by the goldens: spawn throw (504-512), the post-kill grace timers (pipes that do not close
in 2s: host-dependent), the silence-mode re-arm (580-581, covered by ideal-no-wallclock-ceilings), the
32 MiB capture cap, the child `error` event, a failed changed-files diff (776), the default headline.

## Tasks

- [x] 1 coverage + this plan (doc commit).
- [x] 2 test: goldens (+ mutation checks).
- [x] 3 `verify-floor-types.ts`.
- [x] 4 `verify-floor-config.ts`.
- [x] 5 `verify-floor-commands.ts`.
- [ ] 6 `verify-floor-gate.ts`.
- [ ] 7 `verify-floor-git.ts`.
- [ ] 8 `verify-floor-report.ts`.
- [ ] 9 `verify-floor-baseline-io.ts`.
- [ ] 10 `verify-floor-verdict.ts`.
- [ ] 11 cleanup (stale comments, VF header map, this plan's Result / Status) + full suites.

## Bugs found (recorded, NOT fixed — refactor phase)

- **F1** a corrupt out-of-tree witness is silent: `readBaselineVerifyCostMs` probes the witness with
  `quiet: true` (VF 1315), so its JSON parse failure is never logged, and the in-tree attempt that
  follows reports only its OWN failures — the comment at VF 1330-1332 ("whose failure the in-tree attempt
  below reports") does not hold for a parse failure. Pinned by golden "baseline cost read" (`broken
  witness 99`, no log line about the witness).
- **F2** `MUONROI_SPRINT_FLOOR_TIMEOUT_MS` is parsed with `parseInt` and an invalid value falls back
  silently (VF 317-322): "1" means a 1 ms per-command budget, "-5" / "abc" fall back with no log, unlike
  every sibling env reader that logs an ignored value. Pinned by golden "pure helpers" (`timeout=1`,
  no logger line).
- **F3** build attribution `unattributable` is unreachable for any baseline the current capture writes:
  `captureVerifyFloorBaseline` stores `errorSet: c.errorSet ?? []` for a red build (VF 1101) and
  `runFloorCommand` always computes `errorSet` for a build (VF 615), so `attributeBuildFailure` always
  takes its `Array.isArray(baselineErrorSet)` branch (pre-existing / run-introduced only). The
  changed-files rule — and with it `computeChangedFilesSinceBaseline`'s already-dirty filter — only runs
  for records written before `errorSet` existed. Pinned by golden "legacy baseline without a build
  errorSet" (hand-stripped record -> `unattributable`, then `run-introduced`).

## Review Focus

1. `vi.mock` reach: every consumer still imports through `./verify-floor.js`; no new module imports it.
2. Moved `logger` / `killProcessTree` / `runGitSpawn` calls keep their strings and labels.
3. `runFloorCommand` moved whole (its closures share `settled`, `timer`, `postKillTimer`, `timedOut`,
   `spawnError`, `stdout`, `stderr`, `exitCode`).
4. `resolveWitnessPath` is ONE definition shared by capture and load — it must stay one function.

Line numbers are VF at 78903ae3 and shift after each move: re-locate by symbol name.
