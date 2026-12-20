# product-loop/verify-fix-loop.ts split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `src/product-loop/verify-fix-loop.ts` (VFL, 1327 lines at develop 78903ae3;
`runVerifyFixLoop` is VFL:853-1327, 475 lines) BY RESPONSIBILITY so every module has ONE job.
`verify-fix-loop.ts` keeps the `runVerifyFixLoop` driver (limits, the trigger gate, the round loop
and its stop decisions) and re-exports the feature's public API, so no importer changes. Behaviour-
preserving moves only: the bugs found (B1-B3 below) are recorded, NOT fixed.

**Architecture:** same-directory modules, moved verbatim. VFL's six jobs today: env knobs, the
failure identity + no-progress key, the trigger decision, the fixer (prompt, dispatch, timeout
signal), the cheap floor re-check (D2 / D12) and the round loop. The loop's multi-writer locals
(`cur`, `previousKey`, `stopReason`) are first routed through one `VerifyFixLoopState` in place; then
each round phase becomes a step async generator called with `yield*` that returns an outcome record
(`{ kind: "stop" | "next-round" | "fall-through" }`); the driver maps it back to the same
`break` / `continue` / fall-through.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, `@vitest/coverage-v8`.

## Module charters (one job each)

| Module | Job | From VFL (78903ae3) |
|---|---|---|
| `verify-fix-loop.ts` | Drive the bounded verify -> fix -> re-verify rounds: resolve limits, gate on the trigger, run each round's steps in order, stop on abort / deadline / fixer failure; re-export the public API | 1-77, 853-1327 minus the steps |
| `verify-fix-config.ts` | Read and validate the loop's env knobs (round cap, total deadline, fixer deadline, cheap re-check switch) | 89-205 |
| `verify-fix-identity.ts` | Name a failure in the loop's own vocabulary and derive its no-progress key (+ the verify text it is read from) | 285-522, 654-656 |
| `verify-fix-trigger.ts` | Decide whether a sprint's failure is one a code fixer can plausibly repair | 524-643 |
| `verify-fix-types.ts` | The loop's data contracts: pass / re-check outcomes in, round records and the result out, its args, and the shared loop state the steps write | 234-283, 724-840 + new state types |
| `verify-fix-fixer.ts` | Run one round's fixer: the prompt, the guarded isolated-task dispatch, the timeout signal and the bounded summary text | 645-652, 658-722, 948-1004 |
| `verify-fix-recheck.ts` | The cheap deterministic floor re-check (D2 after a fix, D12 after a fixer timeout): eligibility, run it, fold its evidence, decide the round | 207-232, 1033-1135, 1156-1242 |
| `verify-fix-reverify.ts` | The full re-verify of a round: run Step 5's pass, record the round, decide pass / no progress / round cap | 1244-1323 |

## State model

- **Run inputs** (`VerifyFixLoopEnv`, built once after the limits resolve, read-only): `args`,
  `limit`, `fixerDeadlineMs`, `now`, `deadlineExceeded`. Every step opens with
  `const { args, limit, now, deadlineExceeded } = env;` (unused names omitted) so moved lines keep
  their names. `deadlineExceeded` is the driver's own closure (reads the clock live on every call).
- **Multi-writer** (`VerifyFixLoopState`, one object shared by reference): `cur` (written VFL 1082
  D12 fold, 1194 D2 fold, 1266 full pass), `previousKey` (916, 1118, 1228, 1318), `stopReason` (917
  and every stop), `rounds` (array, only pushed; steps destructure `const { rounds } = st;`).
  The state commit routes `cur` / `previousKey` / `stopReason` through `st.<name>` in place.
- **Per round** (`VerifyFixRoundContext`, read-only): `round`, `roundClockStart`, `identityBefore`,
  `keyBefore` (VFL 936-946 stay in the driver; steps destructure them).
- No module-level mutable state. No try/finally. The only `yield*` inside a try is VFL 1246
  (`args.runVerifyPass`), which moves verbatim into the re-verify step.

## Declared substitutions (the only non-moved lines)

1. Module headers, imports, `export` on moved declarations, step signatures, the `env` / `rc` / `st`
   destructures, the facade re-exports in `verify-fix-loop.ts`.
2. Call sites (`yield* step(…)`) and the driver's mapping of a step outcome to `break` / `continue`.
3. State commit: `cur` / `previousKey` / `stopReason` -> `st.<name>`; `const st = …` creation.
4. Inside a step: a moved `stopReason = X; break;` -> `st.stopReason = X; return { kind: "stop" };`,
   a moved `continue;` -> `return { kind: "next-round" };`, the end of a step that fell through ->
   `return { kind: "fall-through" };` (the re-verify step's end -> `{ kind: "next-round" }`).
5. Cleanup commit: stale cross-module positional comments, this plan's Result / Status.

Never: string-literal changes, try/catch around a new `yield*`, reordering a clock read (`now()`)
relative to a yield or a callback (the goldens record every clock read), reading
`args.abortSignal` / the deadline in a different place, turning a live read into a snapshot, a new
`!` non-null assertion.

## Global constraints

- Goldens land FIRST and pass on the unsplit code; at least one mutation check per area. Never changed
  by a later commit.
- Moves verbatim except the substitutions above; per commit report moved vs non-moved `+/-` from
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change` (production files).
- `verify-fix-loop.ts` re-exports every name importers use today (3 production importers:
  `flow/run-artifacts.ts`, `sprint-step-verify.ts`, `sprint-verify-pass.ts`; tests:
  `verify-fix-loop.test.ts`, `project-registration-check.test.ts`, `verify-floor-runs-on-fail.test.ts`,
  `sprint-runner-verify-record-characterization.test.ts`, the golden). No test is repointed.
- `vi.mock` reach: `sprint-runner-verify-record-characterization.test.ts` mocks `../verify-fix-loop.js`
  (spreads the original, replaces `runVerifyFixLoop`) — `runVerifyFixLoop` stays in VFL, the spread
  carries the re-exports. New modules import `./plan-adherence-review.js` with the same specifier (the
  golden replaces it by path).
- No source pins: no test `readFileSync`s VFL (grep at 78903ae3: only imports and comments).
- Silent-catch: VFL has 0 baseline entries (all 6 catches log); total never rises.
- Functions <= 300 lines; files <= 1000. One-job header per module.
- Per commit: `bunx tsc --noEmit`; `MUONROI_TEST_WORKERS=2 bunx vitest run` on the gate tests
  (verify-fix-loop-golden, verify-fix-loop, project-registration-check, verify-floor-runs-on-fail,
  sprint-runner-verify-record-characterization, sprint-runner, run-artifacts tests); `lint:silent-catch`;
  `lint:hardcoded-ids`; `lint:reachability --rev HEAD`; biome (`--line-ending=lf`) on touched files.
  Full `bunx vitest run` + `bun run test:bun` at the end (shared with the verify-floor plan).

## Coverage at 78903ae3 (confirmed)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/product-loop src/tools/__tests__ --coverage.enabled
--coverage.include=src/product-loop/verify-fix-loop.ts`: 215 files / 2313 tests green (1 skipped);
VFL statements 216/241 (89.62%), branches 188/227 (82.81%), functions 100%.

Uncovered statement lines: 422 440 445 450 (identity: test-unattributable, gate-could-not-run, infra,
default kinds), 951 (onRoundStart throws), 987-1003 (fixer throws), 1064-1069 (D12 re-check throws),
1121-1122 (D12 round cap), 1171-1176 (D2 re-check throws), 1231-1232 (D2 round cap), 1248-1264
(re-verify throws).

Measured: the existing test "the fixer throws: stopReason is error …" never reaches the fixer-throw
catch (987 uncovered): `runIsolatedGuarded` turns a rejected `runIsolatedTask` into
`{ success: false }`, so it passes through the plain fixer-failure stop (B1).

## Goldens (`src/product-loop/__tests__/verify-fix-loop-golden.test.ts` + `.snap`)

Record per scenario: every clock read (`now <t>`, a scripted clock), `onRoundStart`, the
`runIsolatedGuarded` call (label, deadline, signal / observation presence — a pass-through spy on
`../plan-adherence-review.js`), the fixer request (agent, model, description, option keys, full
prompt), `runFloorRecheck` / `runVerifyPass` labels, every yielded chunk, the first line of every
`console.error`, then the full result JSON. No paths, no real time: environment-independent.

Scenarios (41): gate (disabled by arg / by env, pre-existing skip, clean pass, empty FAIL, gate could
not run, no capability, pre-aborted, spent deadline, invalid env values); full rounds (pass, onRoundStart
throws, no onRoundStart, no_progress with the cheap path disabled, round cap, undecidable prose, re-verify
throws with a 700-char summary, registration + build combined identity, measured zero coverage);
fixer (guard throws, task rejects, abort during the fixer, deadline during a failed fixer, plain
failure, failure without text); D12 (ineligible, same, changed + round 2, changed on the last round,
re-check throws, inconclusive, floor passes, disabled by env, no callback, deadline at the re-check
gate); D2 (same -> no_progress, changed to the round cap, floor green -> full pass, throws, inconclusive,
deadline before round 2). Plus three pure tables: trigger / identity / key / undecidable / cheap
eligibility over 24 inputs; the config readers and timeout classifier over 9 env values; the fixer
prompt (bounds on tail, plan, task text; with and without must-fix / errors / tasks).

Goldens-only coverage of VFL: statements 241/241 (100%), branches 212/227. Mutation checks
(`vfl_mutate.py`, CI=1): see Result.

## Tasks

- [x] 1 coverage + this plan (doc commit).
- [x] 2 test: goldens (+ mutation checks).
- [x] 3 `verify-fix-config.ts`.
- [x] 4 `verify-fix-identity.ts` (+ `verifyOutputOf`).
- [x] 5 `verify-fix-trigger.ts`.
- [x] 6 `verify-fix-types.ts` (pass outcomes, records, result, args).
- [x] 7 `VerifyFixLoopState` / `VerifyFixLoopEnv` / `VerifyFixRoundContext` routed in place.
- [x] 8 `verify-fix-fixer.ts` (prompt, timeout, bound + `dispatchFixRound`).
- [x] 9 `verify-fix-recheck.ts` (eligibility + `recheckAfterTimeout` + `recheckAfterFix`).
- [x] 10 `verify-fix-reverify.ts` (`reverifyRound`).
- [x] 11 cleanup (stale comments, this plan's Result / Status).

## Bugs found (recorded, NOT fixed — refactor phase)

- **B1** the fixer-throw catch (VFL 986-1004) is unreachable in production: `runIsolatedGuarded`
  (plan-adherence-review.ts) catches every rejection of the task and returns `{ success: false }`, so a
  throwing fixer goes through the plain failure stop (1137-1153, `passKind: "full"`, summary with the
  "; observed 0 sub-agent activity events" suffix). The existing test named "the fixer throws" pins the
  plain path. Pinned by goldens "runIsolatedTask rejects" (plain path) and "runIsolatedGuarded throws"
  (the catch, reachable only by replacing the guard).
- **B2** the D12 post-timeout fold (1082-1087) folds `floorDelta` / `floorChecks` / `floorMustFixNote`
  but NOT `floorDetail`, while the D2 fold (1194-1202) folds it and says "Folded with the checks, never
  separately: a record that describes a different pass than `floorChecks` came from is worse than none."
  After a D12 round `final.floorDetail` describes the previous pass. Pinned by golden "D12 … same
  failure: no_progress" (re-check `floorDetail: "D"` absent from `final`).
- **B3** a cheap (D2 / D12) round records `verifyVerdictAfter: cur.verifyVerdict`, the verdict of the
  LAST full pass, not of anything this round ran — readers of `sprints/<n>-verify-fix.json` cannot tell
  a stale verdict from a fresh one except via `passKind`. Pinned by every cheap-round golden.

## Review Focus

1. A moved line reading a different binding — highest risk: `st.cur` after the state commit (the
   re-check folds and the full pass all write it; the next round's `identityBefore` reads it), and
   `previousKey` updates in three steps.
2. Clock reads: the goldens record every `now()`; a step must call `now()` / `deadlineExceeded()` exactly
   where VFL did.
3. `vi.mock` reach: `./plan-adherence-review.js` specifier identical in `verify-fix-fixer.ts`;
   `runVerifyFixLoop` still defined in `verify-fix-loop.ts`.
4. No try/catch around a new `yield*`; the re-verify's existing try around `yield* args.runVerifyPass`
   moves whole.

Line numbers are VFL at 78903ae3 and shift after each move: re-locate by symbol name.

## Result (executed 2026-12-20)

Moved vs non-moved +/- lines per commit (`git diff --color-moved=dimmed-zebra
--color-moved-ws=allow-indentation-change`, src/product-loop production files, tests excluded).
Non-moved lines are the declared substitutions: module headers / imports / re-exports, `export` on
moved declarations, step signatures and the env / st / rc destructures, call sites and the outcome
mapping, the `st.*` routing (7).

| # | commit | subject | moved | non-moved |
|---|---|---|---|---|
| 1 | afba83c9 | plan (docs only) | - | - |
| 2 | b3fc653d | goldens 41 loop scenarios + 3 tables (test only) | - | - |
| 3 | 24ee221b | verify-fix-config.ts | +117 -117 | +25 -0 |
| 4 | 94d68bf6 | verify-fix-identity.ts (+ verifyOutputOf) | +242 -242 | +32 -2 |
| 5 | a49fe1c4 | verify-fix-trigger.ts | +123 -123 | +22 -1 |
| 6 | a5a56f35 | verify-fix-types.ts | +173 -173 | +29 -2 |
| 7 | 9103f3a9 | VerifyFixLoopState routed in place | +0 -0 | +83 -64 |
| 8 | 0bf8f6fb | verify-fix-fixer.ts (+ dispatchFixRound, hasFixerCapability) | +131 -131 | +87 -5 |
| 8a | aacbf211 | fix: `...cur` -> `...st.cur` in the two folds (+ 2 goldens) | - | +2 -2 |
| 9 | 1f10276e | verify-fix-recheck.ts (recheckAfterTimeout, recheckAfterFix) | +213 -213 | +81 -19 |
| 10 | bb1cf138 | verify-fix-reverify.ts (reverifyRound) | +83 -83 | +45 -4 |
| 11 | (this) | cleanup: cross-module comments, VFL header map, this Result | - | - |

Mutation checks (commit 2, `vfl_mutate.py`, CI=1; each mutation applied to VFL, the golden file must
go red, bytes restored) — all 27 KILLED: config default rounds, cheap switch; identity structure
suffix, manifest filter, key separator, verify errorSet union; trigger gate skip; eligibility
reasons; prompt tail bound; timeout pattern; summary bound; loop disabled result, no-capability log,
deadline chunk, dispatch order, fixer-threw passKind, between-check reason, D12 deadline gate, D12
floorDetail fold (B2 "fix"), D12 label, D2 fold, D2 round cap, re-verify throw key, undecidable gate,
pass label, fixer deadline, skip chunk.

Reverse substitution (after commit 10): the multiset of trimmed lines of the original
`runVerifyFixLoop` vs the split driver + `dispatchFixRound` + `recheckAfterTimeout` +
`recheckAfterFix` + `reverifyRound`, with `st.cur` / `st.previousKey` / `st.stopReason` normalized
to the bare names, differs only in: the 3 state declarations -> the state literal, `let cur` ->
`const cur`, the capability guard, 6 `break;` -> `return { kind: "stop" }`, 2 `continue;` -> 2
`next-round` returns (+1 at the end of `reverifyRound`), 2 `fall-through` returns, the step
signatures / destructures / call sites, and the result line.

Deviations from the plan, each for a measured reason:
- Commit 7 left `...cur` in the D12 and D2 fold spreads (the routing regex skipped identifiers after a
  dot), so the folds spread the INITIAL outcome. The 44 goldens stayed green: none folded after a full
  pass. Found while reading the moved D12 block for commit 9; two goldens for that gap were added in
  aacbf211, recorded on the unsplit VFL (b3fc653d's file restored for the recording), red on 0bf8f6fb,
  green after the two-line fix. The only golden change on the branch is that addition.
- `args.runIsolatedTask` is narrowed for the steps by a type guard (`hasFixerCapability`, same
  truthiness as `!args.runIsolatedTask`) so the steps keep reading it live from `args`, rather than
  a snapshot in the env or a new `!`.
- The between-check (abort / deadline after the fixer) and the fixer-failure stop stayed in the
  driver: both are loop stop decisions, not part of a re-check or the fixer.
- `isCheapRecheckEnabled` lives with the other env knobs in `verify-fix-config.ts` (the plan table had
  it there; the eligibility set moved to `verify-fix-recheck.ts`).

Sizes: verify-fix-loop.ts 1327 -> 314 (runVerifyFixLoop 475 -> 166 lines, of which ~60 are the
trigger gate and early returns). Modules: verify-fix-recheck 281, verify-fix-identity 260,
verify-fix-types 225, verify-fix-fixer 176, verify-fix-trigger 138, verify-fix-config 127,
verify-fix-reverify 124. Largest functions: deriveFailureIdentity 134, recheckAfterTimeout 116,
computeVerifyFixTrigger 105, recheckAfterFix 99, reverifyRound 92, dispatchFixRound 68; none over 300.

Baselines: silent-catch 477 = baseline throughout (VFL had no entries; every moved catch logs).
Hardcoded-ids: no change (141, OK). Reachability `--rev HEAD` clean on every commit. Biome
(`--line-ending=lf`) clean on every touched file.

## Status

Done 2026-12-20 on `refactor/verify-loop-split` (base develop 78903ae3): tasks 1-11, not pushed.
Every move commit: tsc 0; gate tests (verify-fix-loop*, project-registration-check,
verify-floor-runs-on-fail, sprint-runner*, run-artifacts; CI=1, workers 2) 22 files / 307 tests
(309 after aacbf211) green, goldens unchanged. Full-suite evidence is in the commit-11 message.
Full `bunx vitest run` (MUONROI_TEST_WORKERS=2) on the commit-11 tree: 1314 files passed, 7 skipped /
12969 tests passed, 1 expected fail, 20 skipped, 2 todo (1238 s); `bun run test:bun` 18 pass / 0 fail.
B1-B3 recorded, not fixed.

