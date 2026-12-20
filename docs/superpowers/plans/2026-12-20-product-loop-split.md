# product-loop/index.ts split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `src/product-loop/index.ts` (IX, 2719 lines at develop ea88e309) BY RESPONSIBILITY so every
module has ONE job. `index.ts` keeps only the `runProductLoop` envelope (dispatch + the single
`run-finished` announcement) and re-exports the option/result types.

**Architecture:** same-directory modules, moved verbatim. Every new module imports its collaborators
with the SAME relative specifier IX used (tests replace collaborators by path with `vi.mock`), keeps
dynamic `await import(...)` dynamic, and never imports `./index.js` (three orchestrator tests replace the
whole module with `{ runProductLoop }`). The one closure-heavy function (`runPhasesPath`, 301 lines) is
first routed through an explicit `PhaseRunState` in place, then its closures become functions with
explicit arguments, then it moves.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, `@vitest/coverage-v8`.

## Module charters (one job each)

| Module | Job | From IX (ea88e309) |
|---|---|---|
| `index.ts` | The `runProductLoop` envelope: dispatch once, announce `run-finished` exactly once (approved/halted/error/threw/abandoned) | 148-285 |
| `product-loop-options.ts` | The option/result types and the `RunIdSink` the drivers publish to | 49-146, 222-234 |
| `route-dispatch.ts` | Pick the path for a subcommand / `start` request (Mode C, existing-repo bypass, hot path, council) | 287-409 |
| `run-hot-path.ts` | The complexity=low path: one sprint, no council | 411-678 |
| `maintenance-task.ts` | Pure: classify a Mode C idea, derive its acceptance criteria, build the task record | 680-711, 796-810 |
| `run-maintain.ts` | The Mode C flow: intel → task cycle → PR artifact → optional `gh pr create` | 713-898 |
| `council-handoff.ts` | From council result to sprint input: announce a driver bail, load the spec, build backlog + sprint plan | 900-930, 1148-1279, 1920-1958 |
| `run-start.ts` | `start`: create the run, drive the council FSM, commit the plan, hand off to a sprint driver | 932-1146 |
| `sprint-drain.ts` | The legacy sprint loop: run sprints until shipped / halted / no progress / `--max-sprints` | 1281-1551 |
| `chat-bridge.ts` | Optional chat: resolve the provider, auto-report, the customer-verdict awaiter, phase broadcast | 1553-1607, 1743-1795, 1825-1846 |
| `phase-path.ts` | The phase-orchestrated sprint path: the sprint adapter, runPhases, the derived run verdict | 1609-1918 minus chat |
| `run-catalog.ts` | Which runs are resumable, newest first, and how to name them | 2104-2121, 2285-2329 |
| `run-inspect.ts` | Read-only `status` / `review` rendering | 1960-2102, 2123-2230 |
| `run-terminal-commands.ts` | `abort` and `ship` | 2232-2283, 2675-2719 |
| `run-resume.ts` | `resume`: re-enter a run (crashed sprint, interrupted debate, undebated gate) | 2331-2580 |
| `role-assignments.ts` | Resolve one model per RoleSlot from the reachable inventory (+ EE override) | 2582-2673 |

## State model

- `RunIdSink` (`{ runId, sprintsRun }`) is shared BY REFERENCE: created in `runProductLoop`, written by
  every driver that creates a run or starts a sprint (IX 431, 748, 947, 1310, 1680). It moves to
  `product-loop-options.ts`; nothing else changes.
- `runPhasesPath` multi-writer locals: `let sprintsRun` (IX:1627, written by the sprint adapter closure
  1679, read 1888/1915), `currentPhaseId` / `sprintHistory` (1663-1664, adapter-only). Commit 11 routes
  all three through one `PhaseRunState` object in place; commit 12 turns the adapter into
  `createPhaseSprintRunner(state, …)`. `chatClient` / `slug` are written once → passed by value.
- No module-level mutable state exists in IX.

## Declared substitutions (the only non-moved lines)

1. Module headers, imports, `export` on moved declarations, function signatures.
2. Call sites that now name an imported function (no renames).
3. Commit 4: the Mode C task literal (IX 798-810) becomes `buildMaintenanceTask(idea, taskId, nowIso)`;
   `taskId` / `nowIso` stay in `runMaintain`.
4. Commit 11: `sprintsRun` / `currentPhaseId` / `sprintHistory` → `state.<name>` inside `runPhasesPath`.
5. Commit 12: the closures `sprintRunner`, `terminalFallback` + `awaitCustomerVerdict`, and the
   push-notification broadcast block become `createPhaseSprintRunner(state, args)`,
   `createCustomerVerdictAwaiter(args)` and `broadcastPhaseChunk(args)`; closure-captured names become
   explicit arguments (destructured at the top so moved lines keep their names).
6. Commit 18: stale `IX:<line>` comments (IX:315, IX:2387 and the out-of-module references listed
   below), the unused `readRunSpendUsd` import, the plan Result/Status.

Never: string-literal changes, try/catch around `yield*`, moving `runProductLoop`'s try/catch/finally
(it stays whole in `index.ts`), reading env outside function bodies, converting the CJS
`require("../chat/factory.js")` (it moves unchanged into `chat-bridge.ts`, same directory, same specifier).

## Global constraints

- Goldens land FIRST and pass on the pre-move code; ≥1 mutation check per area (table below). They are
  never changed by a move commit (the B1 fix after commit 18 is the one commit allowed to update them).
- Moves verbatim except the substitutions above; per commit report moved vs non-moved `+/-` from
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change` (production files).
- Repoint tests that import a moved function to its new module (no test-only re-exports):
  `maintenance-task-synthesis.test.ts` (commit 4), `role-assignment-{disabled-provider,single-provider-e2e}.test.ts` (commit 3).
- Silent-catch total never rises: `bun scripts/check-silent-catch.ts --update-baseline` (never `--force`);
  IX's 26 entries travel with their code. `scripts/.hardcoded-ids-allow.json`'s
  `src/product-loop/index.ts: {"xai":1}` moves with IX:2601 (commit 3).
- Functions ≤ 300 lines. `bun run lint:reachability --rev HEAD` after every commit.
- Per commit: `bunx tsc --noEmit`; `bunx vitest run src/product-loop` + orchestrator
  `ideal-abort-propagation`, `product-loop-pause-release`, `permission-elevation`
  (MUONROI_TEST_WORKERS=2); `lint:silent-catch`; `lint:hardcoded-ids`; reachability; biome on touched
  files. Full `bunx vitest run` at commits 10, 17 and the end. Harness subset (MUONROI_HARNESS_WORKERS=1,
  MUONROI_HARNESS_RETRY=0: ideal, ideal-autopilot, ideal-halt, ideal-halt-sprint, ideal-run-resume,
  ideal-local-subcommands, ideal-init-new-flow, undebated-gate-withdrawal, events, wrapper-happy-path)
  at commits 13, 16, 17, 18; commit 18 also runs `bun run test:core`.

## Coverage at ea88e309 (confirmed)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/product-loop --coverage.enabled --coverage.include=src/product-loop/index.ts`:
189 files / 1967 tests green; IX statements 70.87% (589/831), branches 55.89% (332/594), functions
60.52% (46/76), lines 71.37% (556/779).

Uncovered statement lines: 279-283 407 423-424 446 461 586-595 654-655 728-897 (all of Mode C but the
dispatch) 939-940 962 977 1052-1072 1093 1176-1177 1181-1182 1190-1193 1232-1236 1257-1260 1277 1359
1466-1467 1522-1533 1590-1606 1653-1656 1718-1733 1748-1750 1756-1763 1773-1794 1824-1847 1858-1862
1895-1906 1926-1941 1971-1978 1982-2032 2046-2051 2073-2074 2094-2100 2128-2129 2146-2150 2160-2161
2177-2178 2193-2229 2239-2240 2246-2247 2306 2313-2314 2376-2381 2398-2400 2408-2411 2488-2494 2506
2542 2639 2644 2671 2682-2688 2703-2710.

Corrections to the design's gap list, from the measurement:
- The drain's halt chunk (IX:1332) and `max_sprints_reached` (1538) ARE covered (run-finished-sprints-run,
  integration); the drain never forwards a plain sprint chunk (1359) in any existing test.
- `projectContext` null fallback (1636) IS covered.
- Not in the design list but uncovered: hot-path halt chunk (586-595) and polish failure (654), the
  start driver throw (1052-1072), the existing backlog+plan reuse (1181), status with no runs / no runs
  dir, the phase leader adapter (1653), phase EE extract on pass (1895), `loadProductSpec`'s parse path
  (1926-1941), review detail (2193-2229), abort/ship guards (2239-2247, 2682-2710), resume aborted run
  (2376), digest line (2408), roles EE-override catch / refusal (2639, 2644).
- Chat is UNREACHABLE under vitest: `chatEnvConfig` loads `require("../chat/factory.js")`, which under
  vitest neither goes through `vi.mock` nor resolves (`.js` → `.ts` is a Bun/vite mapping; measured:
  `Cannot find module '../chat/factory.js'`), so it logs and returns null. 1590-1606, 1748-1750,
  1774-1794 and 1826-1844 cannot be covered without a source change; the goldens pin the logged line
  and the no-chat branches (terminal verdict fallback, push chunk forwarded without broadcast).

## Goldens (`src/product-loop/__tests__/product-loop-golden.ts` + `product-loop-golden-{paths,phase}.test.ts`)

Record = normalized chunks + result + every run's manifest after the run (verdict, aborted, doneAt
presence, pr.md) + agent-runtime events (route-decision, sprint-plan-committed, run-finished; `ts`
dropped) + ordered collaborator calls (sprint/driver/phase args, backlog/plan writes, EE extract,
polish, interaction rows, UI rows, workspace focus, auto-report, maintain calls, questions/preflight,
first line of every `console.error`/`warn`). Run ids, temp paths and ISO timestamps scrubbed. Real
artifact-io / run-manager / run-artifacts on temp dirs; scripted fakes for sprint-runner,
sprint-tracking, loop-driver, phase-runner, discovery-persistence, gather, backlog/sprint stores,
backlog-builder, sprint-planner, cross-run-memory, ship-polish, discovery-detection, cost-preview,
undebated gate, phase-budget, phase-outcome, maintain, chat (guards), auto-fire, active-run,
interaction-sink, debate-checkpoint, leader, storage, workflow flags/product-workspace.

- paths (55): routing (recipe → Mode C, recipe throw → existing-repo hot path, gaps → forced council,
  probe throw + underspecified → council); hot path (shipped + polish + flow workspace, halt chunk,
  throw, not shipped, polish throw, missing idea); Mode C (missing idea/bridges, halted, buildPr throw,
  PR ready + pr.md + gh ok, gh fail); start (missing idea, driver CB throw / plain throw, bail error /
  halted, backlog fail, plan fail, existing backlog+plan, setActiveSprint fail, roadmap spec parse /
  unparsable); drain (fail→fail→ship with carry-over, halt chunk, CB throw, no_progress,
  max-sprints, polish throw); status/review (no runs, unreadable dir, list + unusable Active Run,
  detail, not found, no-idea manifest, review latest, no runs, all unreadable, not found vs
  unreadable); abort/ship (all guards, newest pick, reject → approve); resume (bare none, bare newest
  + crashed sprint + digest, not found / manifest missing / aborted, interrupted debate throw / bail /
  approved, undebated gate halt).
- phase (7): projectContext fallback, two phases (carry-over, per-phase reset, phase scope, push chunk,
  terminal verdict reject + feedback, leader adapter, pass + EE), halt sentinel (pins B1), verdict
  abort / accept-on-null, unreadable sprint outcomes, resume via the phase path, impl-stage throw.

Goldens-only coverage of IX: statements 89.65% (745/831), lines 90.75% (707/779). Lines uncovered by
BOTH the goldens and the existing suite: the chat branches above (unreachable under vitest) and
log-only catch callbacks (279-283, 446, 461, 962, 977, 1176-1177, 2046-2051, 2073-2074, 2128-2129,
2306, 2313-2314, 2398-2400, 2542, 2639), plus 763, 826, 1277, 2671.

Mutation checks (`pl-mutate.py`: each mutation applied to IX, the named tests must go red, bytes restored):
see the Result table.

## Tasks

- [x] 0 coverage + this plan (doc commit).
- [x] 1 test: goldens paths + phase (+ mutation checks).
- [x] 2 `product-loop-options.ts` (types + RunIdSink); index re-exports the types.
- [x] 3 `role-assignments.ts` (+ allowlist entry, repoint 2 tests).
- [x] 4 `maintenance-task.ts` + `run-maintain.ts` (repoint maintenance-task-synthesis.test.ts).
- [x] 5 `run-catalog.ts`.
- [x] 6 `run-inspect.ts`.
- [x] 7 `run-terminal-commands.ts`.
- [x] 8 `chat-bridge.ts` (chatEnvConfig, fireAutoReport).
- [x] 9 `council-handoff.ts`.
- [x] 10 `sprint-drain.ts` (full suite).
- [x] 11 `PhaseRunState` in place.
- [x] 12 closures → functions (createPhaseSprintRunner in IX; verdict awaiter + broadcast into chat-bridge).
- [x] 13 `phase-path.ts` (+ harness subset).
- [x] 14 `run-hot-path.ts`.
- [x] 15 `run-start.ts`.
- [x] 16 `run-resume.ts` (+ harness subset).
- [x] 17 `route-dispatch.ts` (full suite + harness subset).
- [x] 18 cleanup (stale comments, unused import, baselines, this plan's Result) + test:core + harness subset.
- [x] B1 fix (test-first) after commit 18.

## Bugs found (recorded, not fixed in move commits)

- **B1** phase-mode halt reason lost: the phase sprint adapter (IX:1730) reads `(n.value as any).reason`
  but the chunk is `{ type: "halt", haltChunk }` (sprint-step-preflight.ts:153), so every phase-mode halt,
  including CB-3 `zero_coverage`, returns a sentinel with `lastVerifyResult: "no_recipe"`; the other two
  sites read `.haltChunk?.reason` (IX 588, 1334). Pinned by golden "halt in a phase sprint returns the
  halted sentinel" (`[halt] {"reason":"zero_coverage"}` vs sentinel `"lastVerifyResult":"no_recipe"`).
  FIXED after commit 18, test-first (the only behaviour change on this branch): the adapter
  (phase-path.ts `createPhaseSprintRunner`) reads `(n.value as StreamChunk).haltChunk?.reason`.
  New golden-phase test "B1: …" was red on the old line (`no_recipe` x2), green after; the pinning
  golden's sentinel line changed `no_recipe` → `zero_coverage` (its only diff); reverting the fix
  turns both red.
- **B2** backlog/plan build failures are discarded: both callers pass `onChunk: (chunk) => void chunk`
  (IX 1093, 2506), so "[backlog] Build skipped: …" / "[sprint-plan] Build skipped: …" (1233, 1258) are
  never shown or logged; the comment at 1093 ("chunks yielded below via the emit event") is false.
  Pinned by goldens "backlog build fails", "sprint plan fails", "interrupted debate: approved".
- **B3** `abort` / `ship` say "Run not found" for an existing run whose manifest has no idea
  (`readManifest` null; IX 2244, 2680), while status/review/resume name the defect. Pinned by golden
  "abort: run not found / manifest without idea".
- **B4** the hot path never counts its sprint: `sprintsRun: 0` on halt/throw (IX 595, 610) and the sink is
  never written (hot-path.spec.ts:163 pins 0). Pinned by goldens "hot path > halt chunk" / "sprint throws".
- **B5** hot-path labels say `complexity=low` for a medium existing-repo route (chunk at IX:467,
  interaction data at 492); Mode C's route-decision says `forceCouncil:false` even when `--maintain`
  overrode `--force-council` (IX:777). Pinned by golden "recipe detection throws → … hot path".
- **B6** `runShip` builds continue-feedback on rejection (IX 2705-2709) and discards it.
- **B7** (new) chat is unreachable under vitest (see Coverage); every chat branch is untested.

## Review Focus

1. A moved line reading a different binding — highest risk: the phase adapter after commit 12 (`state`
   fields, `runIdSink`), the verdict awaiter's captured `manifest` / `leader` / `ctx`.
2. `vi.mock` reach: every collaborator specifier identical (`../storage/index.js`,
   `../council/interaction-sink.js`, …); dynamic imports still dynamic.
3. The `require("../chat/factory.js")` is relative to the requiring FILE: it must stay in a module in
   `src/product-loop/` (the logged `Cannot find module '../chat/factory.js'` line in the goldens is the
   guard under vitest; under Bun it resolves).
4. No module imports `./index.js`; `runProductLoop`'s try/catch/finally envelope untouched.

Line numbers are IX at ea88e309 and shift after each move: re-locate by symbol name.

## Result (executed 2026-12-20)

Moved vs non-moved +/- lines per commit (`git diff --color-moved=dimmed-zebra
--color-moved-ws=allow-indentation-change`, src/product-loop production files, tests excluded).
Non-moved lines are the declared substitutions: module headers/imports, `export` on moved
declarations, call sites, the PhaseRunState routing (11), the closure wrappers (12) and the
Mode C `buildMaintenanceTask` call/wrapper (4); biome re-sorted index.ts imports.

| # | commit | subject | moved | non-moved |
|---|---|---|---|---|
| 0 | 2e9a233a | plan (docs only) | - | - |
| 1 | 3932747b | goldens paths 55 + phase 7 (test only) | - | - |
| 2 | 36d996ab | product-loop-options.ts | +111 -111 | +15 -3 |
| 3 | 1229cb03 | role-assignments.ts (+ allowlist, 2 tests repointed) | +100 -100 | +13 -2 |
| 4 | d6c5176d | maintenance-task.ts + run-maintain.ts (1 test repointed) | +218 -217 | +14 -3 |
| 5 | 387c4d9f | run-catalog.ts | +61 -61 | +15 -4 |
| 6 | 0c2b4e09 | run-inspect.ts | +249 -249 | +23 -6 |
| 7 | 35fab414 | run-terminal-commands.ts | +96 -96 | +21 -4 |
| 8 | 0383455b | chat-bridge.ts (chatEnvConfig, fireAutoReport) | +54 -54 | +13 -3 |
| 9 | 5b67535f | council-handoff.ts | +206 -206 | +24 -5 |
| 10 | eaf379d3 | sprint-drain.ts (full suite) | +272 -272 | +26 -4 |
| 11 | 74c3f86f | PhaseRunState in place | +0 -0 | +25 -14 |
| 12 | 32bfb022 | closures -> createPhaseSprintRunner / createCustomerVerdictAwaiter / broadcastPhaseChunk | +140 -140 | +53 -2 |
| 13 | be190348 | phase-path.ts (+ harness subset) | +279 -279 | +23 -4 |
| 14 | 41e20b22 | run-hot-path.ts | +271 -271 | +21 -3 |
| 15 | 616c568b | run-start.ts | +218 -218 | +15 -10 |
| 16 | 1730fea9 | run-resume.ts (+ harness subset) | +263 -263 | +14 -2 |
| 17 | 749e7d67 | route-dispatch.ts (full suite + harness subset) | +128 -128 | +13 -2 |
| 18 | (this) | cleanup: stale comments, unused imports, index header, this Result | - | - |

Mutation checks (commit 1, `pl-mutate.py`; each mutation applied to IX, the named tests must
go red, bytes restored) — all 16 KILLED: routing (existing-repo `!== "high"` → `"medium"`),
hot-path (halt `sprintsRun: 0` → 1), maintain (`pr.md` path), maintenance-task (criterion text),
council-handoff (`targetEffortPerSprint: 8` → 9), sprint-drain (`no_progress` reason),
phase-path (per-phase history reset removed), phase-halt-sentinel (`no_recipe` default),
chat-bridge (terminal `x` → abort), chat-bridge-env (log text, 27 goldens), run-inspect
("Resume Digest:"), run-terminal (`force_shipped`), run-resume (crashed `nextSprint`),
run-catalog (sort order), role-assignments (disabled-provider skip removed;
role-assignment-disabled-provider), envelope (`abandoned`; run-finished-emit).

Deviations from the design, each for a measured reason:
- The design's chat-bridge mutation/coverage cannot exercise a configured chat client under
  vitest (B7); the goldens pin the logged `Cannot find module '../chat/factory.js'` line instead,
  which also guards that the CJS specifier did not change when it moved.
- `createPhaseSprintRunner` stayed in phase-path.ts (it is the phase path's adapter, not chat);
  the verdict awaiter takes `leader: LeaderLike` (the resolver's own type) instead of the
  closure's inferred object type.
- protocol.ts:306 was in the stale-comment list but is still true (`runProductLoop` is still in
  src/product-loop/index.ts); left unchanged. Also fixed: positional "above"/"below" comments that
  crossed a module boundary (sprint-drain, phase-path, product-loop-options) and five test/source
  comments that named index.ts for code that moved (sprint-step-plan, task-runner.test,
  run-verdict-finalize.test, sprint-nested-turn-terminator.test, sprint-plan-council-bail.test).
- The unused `logger` and `readRunSpendUsd` imports (unused at base; biome noUnusedImports
  warnings) were kept in index.ts until this commit and removed here.

Sizes: index.ts 2719 -> 139 (runProductLoop 63 lines). Modules: phase-path 298, sprint-drain 295,
run-hot-path 291, run-resume 276, run-inspect 268, run-start 230, council-handoff 228,
run-maintain 182, chat-bridge 162, route-dispatch 140, product-loop-options 123,
run-terminal-commands 115, role-assignments 111, run-catalog 75, maintenance-task 49.
Largest functions: drainSprints 270, runHotPath 262, runResume 250, runStart 214; none over 300
(runPhasesPath 301 -> 160).

Baselines: silent-catch total 485 throughout (index.ts 26 -> 0: route-dispatch 2, run-hot-path 5,
run-maintain 3, run-start 4, council-handoff 2, sprint-drain 5, phase-path 1,
run-terminal-commands 2, run-resume 1, role-assignments 1; `--update-baseline`, never `--force`).
Hardcoded-ids: `{"xai":1}` moved to role-assignments.ts. Reachability `--rev HEAD` clean on
every commit. Biome: no new diagnostics on touched files (format checked with LF).

## Status

Moves done 2026-12-20 on `refactor/product-loop-split` (base develop ea88e309): tasks 0-18.
Every move commit: tsc 0; `src/product-loop` + 3 orchestrator tests 194 files / 2049 tests green
(goldens 62/62 unchanged). Full `bunx vitest run` (MUONROI_TEST_WORKERS=2) at commits 10 and 17:
1283 files passed, 7 skipped / 12552 tests passed, 1 expected fail, 19 skipped, 2 todo. Harness
subset (MUONROI_HARNESS_WORKERS=1, RETRY=0) at commits 13, 16, 17: 10 files / 98 tests green.
B1 fixed test-first in 4248bfdd (src/product-loop 194 files / 2050 tests green).
Final verification at 4248bfdd: tsc 0; `bunx vitest run` (MUONROI_TEST_WORKERS=2) 1283 files
passed, 7 skipped / 12553 tests passed, 1 expected fail, 19 skipped, 2 todo (1210 s);
`bun run test:bun` 15 pass / 0 fail; `bun run test:harness` (MUONROI_HARNESS_WORKERS=1) 100 files
passed, 3 skipped / 349 tests passed, 16 skipped, 3 todo (774 s). B2-B7 recorded, not fixed.
