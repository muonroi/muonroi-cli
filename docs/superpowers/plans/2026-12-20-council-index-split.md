# council/index.ts split (runCouncil), phase 2 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `runCouncil` (IX = `src/council/index.ts`, 2717 lines at develop 65916bc0, `runCouncil`
IX:120-2638) into one module per council step, leaving `runCouncil` as a ~130-line driver that threads
an explicit environment and a small mutable state between them. Every module has ONE job.

**Architecture:** the runSprint / executeToolEngine phase-2 method. Each step becomes a module-level
async generator `runXxxStep(env, state, …)` called with `yield*`. Values written once and read later
are RETURNED by the step that writes them (layered results Panel → Brief → Plan → Launch → Debate →
Synthesis); values written by several steps live in `CouncilRunState` (one object, by reference).
Read-only inputs and the R0 setup closures live in `CouncilRunEnv`. Moved bodies open with
`const { … } = env;` so every line inside keeps its local names.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, `@vitest/coverage-v8`.

## Module charters (one job each)

| Module | Job | From IX (65916bc0) |
|---|---|---|
| `council-run-state.ts` | The run's environment (inputs + R0 setup closures) and its multi-writer state; the step result shape | 131-201 |
| `council-step-roster.ts` | Resolve the leader and the panel (task-aware selection, member tier policy), announce them | 202-319 |
| `council-step-brief.ts` | Build the conversation/project context and run clarify → preflight until the brief is approved | 321-548 |
| `council-step-debate-plan.ts` | Decide research need, load EE warnings, let the leader plan stances, separate critic from author | 550-722 |
| `council-step-launch.ts` | Show the launch card (edit / cheap / refine / cancel) and return the run shape + corrected topic | 724-888 |
| `council-step-debate.ts` | Run the debate, persist its transcript, stop when no panelist opened | 890-1062 |
| `council-step-synthesis.ts` | Synthesize the outcome, report degraded/recovered steps, build the outcome envelope | 1064-1250 |
| `council-post-debate-card.ts` | Pure: confidence badge, option set + default, card header (no yields) | 1254-1669 |
| `council-post-debate-ask.ts` | Ask (or auto-lock) the post-debate question and resolve the answer through the gates | 1671-1837 |
| `council-post-debate-routes.ts` | Re-synthesis routes: retry, follow-up, sprint plan lock (+ action-item helpers), refine | 1839-2042, 2650-2717 |
| `council-plan-handoff.ts` | implement → planner draft → panel review → post-plan card → execute/save | 2043-2299 |
| `council-step-post-debate.ts` | The post-debate try/catch shell: card → ask → route → terminal relay | 1238-1252, 2300-2328 |
| `council-step-persist.ts` | Build the council record, hand it to the caller, persist outcome + decisions lock | 2330-2479 |
| `council-step-finish.ts` | Judge, Phase E execution, FLOW restore, session completion, stats banner, return value | 2481-2638 |

`index.ts` keeps the export surface (re-exports) and the `runCouncil` driver.

## State model

- **`CouncilRunEnv`** (read-only after R0): the nine `runCouncil` parameters except `topic`, `stats`,
  `interactionSessionId`, `budgetGuard`, `councilCostNow`, `councilCostLine`, `costAware`, `llm`,
  `userAborted`, `terminalDone`, `degraded` (collection, changed in place; `stats.degraded` is a live
  alias of it until R11), `onDegraded`, `contractLanguage`.
- **`CouncilRunState`** (multi-writer): `panelTierDecision` (R1 closure + 256, R5 693 → R11),
  `criticIsAuthor` (R5 692, plan-handoff closure 2102 → R11), `outcome`/`plan`/`synthesisText`/
  `synthesisFailReason` (R9 1101/1142/1167; every re-synthesis route; read R10-R12), `postDebateAction`
  (2315 → 2369, 2490), `executePlanPath` (2256 → 2537), `flowStateBefore` (2068 → 2574).
  Initial values are the current `let` initialisers (`undefined` / `null`).
- **`topic`**: a parameter reassigned only by the launch edit loop (IX:842). The launch step returns it
  and the driver writes it back (`topic = launch.topic`); later steps receive it as an argument.
- **Collections** (`active`, `degraded`, `debateState.*`) are changed in place only; passed by reference.
- **Step-local**: `resolvedPostDebateAction` (returned by the plan handoff to the shell), the clarify
  loop's `spec`/`approved` (returned in Brief), `launchRounds/Participants/CostAware` (returned in Launch).

## Step result shape and early bails

Every early bail (IX:272-281, 339-343, 544-548, 613-617, 719-723, 865-871, 1018-1022, 1036-1062,
1096-1100, 1143-1148, 2370-2374) becomes `return { halted: true }` AFTER yielding its message,
`yield* terminalDone()` and writing `stats.bailReason` exactly as now; the driver does
`if (x.halted) return null;`. The clarify loop's `break` (IX:516) stays a `break` inside the brief step.

## Declared substitutions (the only non-moved lines)

1. Module headers, imports, function signatures/returns, the `const { … } = env;` destructures.
2. Multi-writer locals → `state.<name>` (commit 3, inside IX, before anything moves).
3. R0 locals → env members (commit 4): R0 moves into `createCouncilRunEnv`, `runCouncil` destructures it.
4. `return null;` at a bail → `return { halted: true };`; the driver adds the `if (…halted) return null;`.
5. `topic = edited.problemStatement;` stays; the launch step returns `topic` and the driver writes it back.
6. `randomUUID` (from the post-debate shell's dynamic `import("crypto")`) is passed to the card, ask,
   routes and plan-handoff modules through their context object.

Never: string-literal changes (prompt/copy pins), try/catch around `yield*`, splitting the post-debate
try/catch (it stays whole in `council-step-post-debate.ts` with the sub-generators inside) or Phase E's
try/catch/finally (moves whole into `council-step-finish.ts`).

## Global constraints

- Goldens G1-G6 land FIRST and pass on the pre-move code; each test commit carries ≥1 mutation check.
- Moves are verbatim except the substitutions above; prove with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change` (moved vs non-moved
  `+/-` counts per commit in the Result table).
- New modules import `runDebate` / `evaluateResearchNeed` / `MAX_OPENING_ATTEMPTS` from `./debate.js`
  (five tests partially `vi.mock("../debate.js")` to replace `runDebate`) and NEVER import `./index.js`
  (32 product-loop/orchestrator test files replace `council/index.js` with `{ runCouncil: vi.fn() }`).
  Same relative specifiers for every collaborator so path-based `vi.mock` still applies.
- `sessionless-interaction-log.test.ts` reads IX by name: it gets a source-list helper
  (`__tests__/council-index-source.ts`) that lists `index.ts` + every new runCouncil module (each listed
  file must exist; the list grows in the commit that creates a file); assertions unchanged.
- Do not edit `debate.ts` or `llm.ts` (split on parallel branches).
- Functions ≤ 300 lines; no file > 1000 lines.
- Silent-catch total never rises: `bun scripts/check-silent-catch.ts --update-baseline` (never `--force`);
  IX's 3 move to `council-step-debate.ts` (1) and `council-step-finish.ts` (2).
- `bun run lint:reachability --rev HEAD` clean; biome clean on touched files (format checked with LF —
  `bun run lint` is red at base from the CRLF config; regressions only).
- Per commit: `bunx tsc --noEmit`, `bunx vitest run src/council` (MUONROI_TEST_WORKERS=2), goldens,
  silent-catch, reachability, biome. Harness subset (council-surface, council-plan-gate,
  plan-review-convergence, flow-hard-gate, ideal-autopilot; MUONROI_HARNESS_WORKERS=1,
  MUONROI_HARNESS_RETRY=0) at commits 8, 15, 18. Full `bunx vitest run` at commits 9 and 18.
- Product bugs found by the goldens are recorded below, not fixed in move commits.

## Coverage at 65916bc0 (confirmed)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/council --coverage.enabled --coverage.include=src/council/index.ts`:
144 files / 1256 tests green; IX statements 73.36% (526/717), branches 62.06% (427/688), functions
69.23% (36/52), lines 74.55% (501/672).

Uncovered statement lines: 290-297 340-342 363 368 388-391 397-427 469-479 516 545-547 599 606-609
613-615 640 675 710-713 719-721 992 1037-1061 1261-1262 1385-1429 1442-1447 1490 1493-1494 1502-1507
1522 1547-1556 1594-1601 1682-1689 1771-1783 1840-1860 1908-2042 2075 2100 2102 2134 2136-2145
2184-2187 2205-2207 2266-2270 2278-2285 2325-2326 2371-2373 2467 2475-2476 2496 2504-2512 2580 2587
2595 2636 2664-2668 2682-2716. Uncovered functions: `pickActionItemsFromOutcome`,
`synthesizePlanFromActionItems` (+ its map callback), the review critic-separation closure (2100-2102),
the judge `.then` body (2504) and its `.catch` (2522), the EE pre-fetch `.catch` (386), the clarify
path (397-427).

Corrections to the design's gap list, from the measurement: "Cheap run", "Council not started",
"Council synthesis failed", "Debate Transcript", "Council stats:" and "Plan execution stopped" ARE
covered (launch-card-intent-lock, council-degraded/contract tests, plan-execution-seam). Not in the
design list but uncovered: the interactive clarify path (397-427, `runClarification` drained),
cancel-after-roster/clarify/plan bails (340, 545, 613, 719), the EE-warnings line (606), stance trim
(675), the deterministic fallback option set (1385-1429), the sprint-planning auto-lock (1682-1689),
retry_synthesis (1840-1860), planner failure (2134-2145), Esc / revise loop on the post-plan card
(2184-2187, 2266-2285), cancel-before-persistence (2371), the end-of-run empty-synthesis bail (2636).
The goldens cover all of these plus the design's gaps (refine, sprint plan lock fast + synthesis paths,
revision budget, transition gate, dissent, no openings, NEEDS HUMAN REVIEW, leader auto-promoted).

## Goldens (`src/council/__tests__/council-golden.ts` + `council-golden-*.test.ts`)

Record = normalized chunks (one line each, timings/uuids/temp dirs scrubbed) + `CouncilStats`
(phase names, bailReason, escalation, structuredActionItems, degraded) + return value +
`onPostDebateAction` calls + storage writes (system messages, interaction rows, session status,
council record, decisions lock) + collaborator calls (debate topic, synthesis passes, planner/review/
execution, idealTrace markers). Scripted fakes: leader, debate (partial `../debate.js` mock),
debate planner, planner, plan phase, plan execution, judge, PIL, storage.

- G1 pre-debate: leader auto-promoted, no reachable provider, cancel after roster/clarify/plan, clarify
  path with PIL seed, EE warnings, stance trim, launch card edit → topic written back, cheap run,
  refine / cancel ("Council not started").
- G2 debate: no openings ("Council aborted"), `[Debate Transcript]` filtering, escalation → stats,
  cancel before synthesis.
- G3 synthesis: contract synthesis failure, degraded + recovered lines, Decision Quality note,
  cancel during synthesis.
- G4 post-debate card + routes: fallback option set, transition gate block, dissent "Re-run with",
  refine ("Let's clarify…"), retry_synthesis, typed follow-up, sprint plan lock fast + synthesis paths,
  degraded implement refused, Esc dismiss, empty answer → default.
- G5 plan handoff: approve → execute (ok / "Plan execution stopped"), planner failure, revision budget
  exhausted, Esc on the post-plan card, FLOW state restore.
- G6 persist + finish: NEEDS HUMAN REVIEW, stats banner, session completed / continue_session,
  decisions lock written / skipped (degraded), cancel before persistence, end-of-run empty synthesis.

## Tasks

- [ ] 1 test: goldens G1-G6 (+ mutation checks).
- [ ] 2 test: source-list helper for `sessionless-interaction-log.test.ts`.
- [ ] 3 `CouncilRunState` in `council-run-state.ts`; route the multi-writer locals through `state` in IX.
- [ ] 4 `CouncilRunEnv` + `createCouncilRunEnv` (R0 moves in); `runCouncil` destructures it.
- [ ] 5 R1 → `council-step-roster.ts`.
- [ ] 6 R2-R3 → `council-step-brief.ts`.
- [ ] 7 R4-R5 → `council-step-debate-plan.ts`.
- [ ] 8 R6 → `council-step-launch.ts` (+ harness subset).
- [ ] 9 R7-R8 → `council-step-debate.ts` (silent-catch baseline; full suite).
- [ ] 10 R9 → `council-step-synthesis.ts`.
- [ ] 11 10a → `council-post-debate-card.ts`.
- [ ] 12 10b → `council-post-debate-ask.ts`.
- [ ] 13 10c routes + action-item helpers → `council-post-debate-routes.ts`.
- [ ] 14 implement flow → `council-plan-handoff.ts`.
- [ ] 15 R10 shell → `council-step-post-debate.ts` (+ harness subset).
- [ ] 16 R11 → `council-step-persist.ts`.
- [ ] 17 R12 → `council-step-finish.ts` (silent-catch baseline).
- [ ] 18 cleanup (imports, header, this plan's Result, baselines), full suite + harness.

## Review Focus

1. A moved line that now reads a different binding (env vs state vs returned value) — the moved-line
   diff will NOT show it; the goldens are the guard. Highest risk: the synthesis fields after a
   re-synthesis route, `topic` after a launch edit, `criticIsAuthor`/`panelTierDecision` at the record.
2. Generator semantics across `yield*`: a `finally` that yields still runs on `return()`.
3. `vi.mock` reach: a new module importing a collaborator through a different specifier escapes it.
4. Every bail still yields its message, `terminalDone()` and the same `stats.bailReason`.

Line numbers are IX at 65916bc0 and shift after each move: re-locate by symbol name.

## Status

Planned 2026-12-20 on `refactor/council-index-split` (base develop 65916bc0).
