# CompactionRunner.compactForContext split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `CompactionRunner.compactForContext` (CR = `src/orchestrator/compaction-runner.ts`,
CR:302-943 at develop 87ab4bf0, 642 lines; `git diff --stat 314c070f HEAD -- CR` is empty, so the
design's line numbers hold) by responsibility, so every module has ONE job and `compactForContext`
becomes a ~130-line driver that keeps the proposer gate (C4) and the stats/status bar (C15).

**Architecture:** Same late binding as agent phase 2 (`CompactionRunnerHost`, built by the Agent as
closures over its fields and methods). The moved bodies read the runner through a `CompactionView`
(types only, `compaction-view.ts`) that `CompactionRunner` itself implements: its existing accessors
(`session`, `conversation`, `bash`, `modelId`, `_pinnedSeqs`, …) stay getters over the host, now
public, so every read still happens at use time through the host and Agent-level spies
(`getContextProtection`, `getCompactionSettings`, `compactForContext`, `fireHook`, `recordUsage`,
`delegations.list` / `ledgerSnapshot`) keep intercepting. The iteration number is a getter,
`compactionIteration` (= `_compactionStats.count + 1` at read time), because `resetForNewSession`
replaces `_compactionStats`.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, coverage-v8.

## Global constraints

- REFACTOR only: behaviour-preserving moves. The bugs below are recorded, not fixed.
- Golden first (commit 2), never edited afterwards. Each area has at least one mutation check.
- Moves verbatim except the declared substitutions:
  - `this.<member>` → `view.<member>` for the runner accessors and methods (`session`, `conversation`,
    `bash`, `modelId`, `_pinnedSeqs`, `recordUsage`, `getPromptCacheSessionId`, `fireHook`,
    `getContextProtection`, `loadCompactionDelegations`);
  - `this._compactionStats.count + 1` → `view.compactionIteration`;
  - locals that cross a new function boundary become parameters or result fields; an early
    `return <value>` of `compactForContext` inside a moved block returns a tagged result the driver
    turns back into the same `return`.
  Proven per commit with `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`.
- Same import specifiers as CR (`./compaction` for the 7 `vi.mock("../compaction.js")` tests,
  `../ee/intercept.js`, `../providers/runtime.js`, `../storage/index.js`).
- New modules: one-job header, 0 silent catches, functions ≤ 300 lines, import neither
  orchestrator.ts nor ui/. compaction-runner.ts never grows.
- Order invariants (kept exactly): protection await before `setSource`; proposer before ledger
  snapshot #1; PreCompact before `keptSeqs`/`startedAt`; `throughSeq`/`seqsBefore`/`tailSeqs`
  captured before `appendCompaction`; `appendCompaction` → ledger snapshot #2 → `restore` → budget
  → shrink spec → EE extract → stats → PostCompact → `logInteraction` → `_compactedThisTurn`.
- Per commit: `bunx tsc --noEmit`; gate tests (below, `MUONROI_TEST_WORKERS=2`); `lint:silent-catch`;
  `lint:reachability --rev HEAD` after committing; biome on touched files.
- Gate tests: compaction-runner-golden + `compaction` + `compact-` + working-context-compaction +
  conversation-alignment-compaction + dedup-compaction-interaction + post-turn-compact-characterization
  + message-processor-characterization + batch-turn-runner + turn-runner-deps-closures +
  compaction-consult.spec + cost-log + flow-metrics-aggregate.
- Harness (`MUONROI_HARNESS_WORKERS=1 MUONROI_HARNESS_RETRY=0`) at commit 5 and the end:
  anti-mu-compaction, compaction-reasoning-collapse, prove-compaction-bug, cost-leak-b4(-tui).
  Full `bunx vitest run` + `bun run test:bun` at the end.
- Do not edit tool-engine-*.ts, stream-runner.ts, worker-*.ts, loop-driver files (parallel branches).

## Confirmed coverage (87ab4bf0, before the goldens)

`MUONROI_TEST_WORKERS=2 bunx vitest run compaction compact- conversation-alignment-compaction
dedup-compaction-interaction post-turn-compact-characterization message-processor-characterization
batch-turn-runner turn-runner-deps-closures cost-log flow-metrics-aggregate --coverage.enabled
--coverage.include=src/orchestrator/compaction-runner.ts`: 42 files / 420 tests green. CR statements
275/319 (86.2%), branches 162/213 (76.05%); compactForContext (302-943) 194/230 statements.

| Section | CR lines | Stmts | Branches | Uncovered statement lines |
|---|---|---|---|---|
| C1 no-session guard | 310 | 1/2 | 1/2 | 310 |
| C2 working-set projection | 312-330 | 13/13 | 8/11 | — |
| C3 pruning-only exit | 331-345 | 5/5 | 8/8 | — (executed, asserted nowhere) |
| C4 proposer / heuristic | 347-367 | 4/8 | 4/10 | 354, 357, 365 |
| C5 preparation | 369-423 | 34/36 | 23/24 | 381, 388 ("nothing older than the kept tail") |
| C6 promptStale, transcript, PreCompact | 425-466 | 8/11 | 5/6 | 437, 449, 462 |
| C7 kept seqs, sub-session, instructions | 468-508 | 14/19 | 2/4 | 473, 482, 486, 504, 507 |
| C8 summarizer chain | 510-643 | 38/43 | 9/12 | 595, 636-639 |
| C9 usage + cost row | 645-689 | 3/4 | 0/0 | 685 |
| C10 appendCompaction | 691-706 | 9/9 | 6/6 | — |
| C11 pinned / SessionStart / ledger / restore | 708-774 | 17/28 | 14/24 | 714-724 (pinned reinjection) |
| C12 budget pass | 776-808 | 11/11 | 9/9 | — |
| C13 shrink spec | 810-845 | 12/13 | 8/13 | 841 |
| C14 EE checkpoint extract | 847-874 | 2/3 | 1/2 | 867 |
| C15 stats + status bar | 876-898 | 16/16 | 8/10 | — |
| C16 PostCompact | 900-911 | 2/3 | 0/0 | 907 |
| C17 interaction log | 913-943 | 5/6 | 3/4 | 935 |

Asserted nowhere (0 grep hits in tests): the context_pruning exit, "nothing older than the kept
tail", PreCompact/PostCompact order, "fell back to the main model", the `compact-checkpoint-N`
surfaced id, the `hasDelegationLedger` reconcile. Covered elsewhere: mechanical stub
(compact-summary-failure), rejected billing (compaction-empty-summary), cost rows
(compaction-cache-usage), shrink spec (compaction-shrink-persist), budget / summaryModel
(working-context-compaction).

The golden (commit 2) is `__tests__/compaction-runner-golden.test.ts`: one ordered side-effect trace
per scenario (proposer + transport calls, ledger snapshots, `delegations.list`, EE promptStale /
extract / updateLastSurfacedState, transcript snapshot, Pre/PostCompact hooks, appendCompaction,
setLatestCompactionShrink, logInteraction, usage + cost rows, stall notices, status bar, compaction
logs), then the final view with seqs and the persisted compactions / usage_events / interaction_logs
rows. Scenarios: no session; pruning-only exit; proposer declines + heuristic declines; nothing older
than the kept tail; full path ×3 (auto with a billed rejected compact summary → main-model fallback,
ledger reconcile, pinned reinjection, EE; manual with the compact model cooling down, iteration 2;
after `resetForNewSession`, iteration 1 again); mechanical stub; budget pass + shrink spec with pins;
every fail-open path. Remaining gaps: 473 (unreachable), 482/486 (the sub-session DB lookup failing).

## New modules (one job each)

| Module | Charter | From |
|---|---|---|
| `compaction-view.ts` | Name the late-bound reads of the runner the compaction modules share (types only). | — |
| `compaction-working-set.ts` | Build the history a compaction reads (working-set pruning + newest receipt) and take the pruning-only exit when pruning alone suffices. | C2, C3 |
| `compaction-preparation.ts` | Choose what a compaction summarizes and keeps: cut point, protected evidence, stale ledger/receipt scrub, checkpoint ledger, original request. | C5 (ledger passed in) |
| `compaction-summarizer.ts` | Produce the checkpoint summary through compact model → main model → mechanical stub and bill every attempt. | 470-508, C8, C9, 691 |
| `compaction-rebuild.ts` | Persist the compaction and rebuild the live view: host head, kept tail, budget pass, durable shrink spec. | C10-C13 |
| `compaction-notices.ts` | Tell the outside world a compaction happens: EE stale/extract, transcript snapshot, Pre/PostCompact hooks, interaction log. | C6, C14, C16, C17 |

The driver keeps C1, the calls in order, C4 (proposer), ledger snapshot #1, 468-469 (keptSeqs,
firstKeptSeq), C15 and the flag. Line 691 (`reconcileCheckpointSummary` of the produced summary) ends
the summarizer's synchronous billing step (`billCompactionSummary`): the summary it returns is the one
persisted and extracted.

## Tasks

- [x] 1. docs: this plan (charters + confirmed coverage).
- [x] 2. test: compaction-runner golden + mutation checks.
- [x] 3. compaction-view.ts + compaction-working-set.ts (C2, C3).
- [x] 4. compaction-preparation.ts (C5).
- [x] 5. compaction-summarizer.ts (470-508, C8, C9, 691) + repoint the compaction-consult.spec.ts
      source pin (assertion text unchanged). Harness subset.
- [x] 6. compaction-rebuild.ts (C10-C13).
- [x] 7. compaction-notices.ts (C6, C14, C16, C17).
- [x] 8. docs: CR header, REPO_DEEP_MAP, plan outcome. Full suites + harness.

## Bugs (recorded, not fixed)

1. Unused `provider` parameter (CR:303), only forwarded by postTurnCompact (CR:1003).
2. Ledger read twice (CR:369 vs CR:753): `hasDelegationLedger` comes from snapshot #1, the placed
   ledger from snapshot #2; a job that changes during the summarizer await makes summary and ledger
   disagree (no repro).
3. Heuristic fallback (CR:363) measures the unprojected view, the pruning check (CR:336) the
   projected `sourceMessages`.
4. Persist before rebuild: `appendCompaction` (CR:700) runs before the `await` at CR:753 and the
   `restore` at CR:771 — a throw between leaves the DB compacted and the live view not
   (hypothesis; order preserved).
5. Stale line references in comments: CR:849 "(1449)", CR:878 "line 986".
6. Unchecked: whether the `proposeCompaction` call is billed (compaction.ts:83+ has no recordUsage /
   appendCostLog; it may be metered by the gate stage "compaction").

## Outcome (2026-12-20)

All 8 commits on `refactor/compaction-runner-split` (base develop 87ab4bf0, not pushed).
compaction-runner.ts 1006 -> 458 lines; compactForContext 642 -> ~107 lines (driver).

| Commit | Module(s) | Lines | dimmed-zebra moved / non-moved (CR -, module +) |
|---|---|---|---|
| 2fbdeec0 | plan | — | — |
| 0432d3d9 | compaction-runner-golden.test.ts + .snap | 561 | 9 scenarios; 15/15 mutations killed |
| b978dbac | compaction-view.ts, compaction-working-set.ts | 31 (final), 72 | 25 / -14 |
| 8be4cab2 | compaction-preparation.ts | 101 | 53 / -3 |
| a29e36cf | compaction-summarizer.ts (+ consult.spec pin) | 288 | 218 / -23 |
| bb31ffef | compaction-rebuild.ts | 217 | 125 / -40 |
| b76471e8 | compaction-notices.ts | 174 | 88-92 / -27 |
| (docs) | CR header, REPO_DEEP_MAP, this outcome | — | — |

Every move was also checked by reverse substitution (`view.` -> `this.`, `view.session!.id` ->
`this.session.id`, `view.compactionIteration` -> `this._compactionStats.count + 1`) against the
parent's compaction-runner.ts (scratch cr-subst.py): what remains are headers, imports, types,
signatures, destructures, tagged returns and the declared changes in each commit message.
Longest new function: summarizeCompaction, 181 lines. New silent catches: 0 (repo total 478 = baseline).

Findings:
- An `await` of an extracted async function adds a microtask before the caller resumes. With the
  summarizer's billing inside the async function, the golden's fail-open scenario saw the
  fire-and-forget "cost-log append for compaction failed" log move BEFORE appendCompaction. Fixed by
  making `billCompactionSummary` synchronous (called in the same synchronous segment as the rebuild's
  appendCompaction) and by having the hook functions RETURN the hook promise so the driver keeps the
  single `await`. A throwaway probe (mechanical path + fail-fast cost log) produced the same trace on
  8be4cab2 and after the change. In production the cost log rejects only after async fs I/O, so the
  unsplit and split orders agree anyway; the golden pins the stricter order.
- `getCompactionSettings`' sub-session `require("../storage/db.js")` fails under vitest (Node); every
  golden trace pins the observed debug log, as the phase-4 golden did.
- Remaining uncovered: CR:473 (unreachable second session guard inside the sub-session lookup) and the
  sub-session lookup failing (482/486) — now compaction-summarizer.ts.
- Bugs 1-6 above are unchanged (refactor only).

## Status

Done: commits 1-8 landed; full suites and harness results are in the commit-8 message.
