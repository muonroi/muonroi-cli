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

- [ ] 0 coverage + this plan (doc commit).
- [ ] 1 test: goldens paths + phase (+ mutation checks).
- [ ] 2 `product-loop-options.ts` (types + RunIdSink); index re-exports the types.
- [ ] 3 `role-assignments.ts` (+ allowlist entry, repoint 2 tests).
- [ ] 4 `maintenance-task.ts` + `run-maintain.ts` (repoint maintenance-task-synthesis.test.ts).
- [ ] 5 `run-catalog.ts`.
- [ ] 6 `run-inspect.ts`.
- [ ] 7 `run-terminal-commands.ts`.
- [ ] 8 `chat-bridge.ts` (chatEnvConfig, fireAutoReport).
- [ ] 9 `council-handoff.ts`.
- [ ] 10 `sprint-drain.ts` (full suite).
- [ ] 11 `PhaseRunState` in place.
- [ ] 12 closures → functions (createPhaseSprintRunner in IX; verdict awaiter + broadcast into chat-bridge).
- [ ] 13 `phase-path.ts` (+ harness subset).
- [ ] 14 `run-hot-path.ts`.
- [ ] 15 `run-start.ts`.
- [ ] 16 `run-resume.ts` (+ harness subset).
- [ ] 17 `route-dispatch.ts` (full suite + harness subset).
- [ ] 18 cleanup (stale comments, unused import, baselines, this plan's Result) + test:core + harness subset.
- [ ] B1 fix (test-first) after commit 18.

## Bugs found (recorded, not fixed in move commits)

- **B1** phase-mode halt reason lost: the phase sprint adapter (IX:1730) reads `(n.value as any).reason`
  but the chunk is `{ type: "halt", haltChunk }` (sprint-step-preflight.ts:153), so every phase-mode halt,
  including CB-3 `zero_coverage`, returns a sentinel with `lastVerifyResult: "no_recipe"`; the other two
  sites read `.haltChunk?.reason` (IX 588, 1334). Pinned by golden "halt in a phase sprint returns the
  halted sentinel" (`[halt] {"reason":"zero_coverage"}` vs sentinel `"lastVerifyResult":"no_recipe"`).
  FIXED after commit 18 (the only behaviour change on this branch).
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

## Result

(filled at commit 18)

## Status

In progress on `refactor/product-loop-split` (base develop ea88e309).
