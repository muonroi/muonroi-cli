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
- [ ] 6 `verify-fix-types.ts` (pass outcomes, records, result, args).
- [ ] 7 `VerifyFixLoopState` / `VerifyFixLoopEnv` / `VerifyFixRoundContext` routed in place.
- [ ] 8 `verify-fix-fixer.ts` (prompt, timeout, bound + `dispatchFixRound`).
- [ ] 9 `verify-fix-recheck.ts` (eligibility + `recheckAfterTimeout` + `recheckAfterFix`).
- [ ] 10 `verify-fix-reverify.ts` (`reverifyRound`).
- [ ] 11 cleanup (stale comments, this plan's Result / Status).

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
