# Agent class split, phase 4 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Move the remaining responsibilities out of `src/orchestrator/orchestrator.ts` (OT, 3306 lines at
1343d1eb, equal to a8de3ed7 for OT) so every module has ONE job. Expected landing ~1400 lines: the public
API (~83 methods), the test-pinned method names and the bodies tests call with a foreign `this` stay.
Line count is a backstop, not the goal.

**Architecture:** Same as phases 2-3 (`2026-12-19-agent-phase2.md`, `2026-12-19-agent-phase3.md`):
moved code reads and writes the Agent through late-bound hosts (accessors over fields, closures over
methods, built with `Object.defineProperties` — never a spread), so `vi.spyOn(agent, …)` and test-time
field swaps keep working. Every test-pinned name stays on Agent as a one-line delegator.

**Spec:** design-orch-phase4 (read-only analysis at a8de3ed7) + phase-2/3 rules.

## Global Constraints

- Goldens first; each test commit carries at least one mutation check (mutate OT, the test fails, restore).
  Move commits never change a golden.
- Move commits: bodies verbatim except the declared `this.x` → `host.x` substitutions; prove with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`; report moved vs non-moved.
- Declared substitution (commit 5): one `workerLaunchSettings` replaces the three copied launch literals
  (delegate, council, plan review); the golden pins all three literals, key order included, first.
- Stay on Agent: `recordUsage` body (orchestrator-status-identity.test.ts calls it with a plain owner),
  `sendDelegation`/`waitForDelegation` bodies (worker-messaging-runtime.test.ts), `runTaskRequestBatch`
  with the `"task"` literal and everything tests/arch/delegation-preserved.test.ts greps for, the three
  delegation-guard wrappers, `_resolveModelForTask`, and every private field a test reads via `as any`.
- Spied names keep intercepting: runTaskRequest, processMessage, compactForContext, startCouncil,
  runDelegation, getCompactionSettings, appendCompletedTurn, getContextProtection, getBatchClientOptions,
  plus every name turn-runner-deps-closures.test.ts drives through `it.each`.
- New modules import neither orchestrator.ts nor ui/ nor index. Only public DelegationManager methods.
- Do not grow compaction-runner.ts (1006). Do not edit src/product-loop/**, delegations.ts,
  delegation-*.ts, utils/settings.ts, stream-runner.ts, worker-*.ts (parallel branches own them).
- Silent-catch total never rises (`--update-baseline`, no `--force`); `lint:hardcoded-ids` clean;
  `lint:reachability --rev HEAD` after each commit.
- Per commit: `bunx tsc --noEmit`; `bunx vitest run src/orchestrator tests/arch
  src/product-loop/__tests__/sprint-runner-abort-ownership.test.ts`; the commit's harness subset
  (MUONROI_HARNESS_WORKERS=1, MUONROI_HARNESS_RETRY=0); biome on touched files with `--line-ending=lf`
  (`bun run lint` is red at base from the CRLF config; regressions only). Full suites after 13 and at the end.

## Coverage at 1343d1eb (confirmed, step 0)

`bunx vitest run src/orchestrator tests/arch src/product-loop/__tests__/sprint-runner-abort-ownership.test.ts
--coverage.enabled --coverage.include=src/orchestrator/orchestrator.ts`: 262 files, 2619 passed +
1 expected fail; OT statements 76.39% (822/1076), branches 64.06% (394/615).

| Responsibility | OT lines | Stmts | Uncovered statement lines (confirmed gaps) |
|---|---|---|---|
| permission + elevation | 308-430 | 23/26 | 329 (invalid mode), 414, 417 (unbalanced close) |
| ctor + _initFlow + MCP pre-warm | 503-665 | 76/89 | 529-541, 549, 570-571 (closures), 606, 663 |
| model binding | 740-884 | 40/50 | 828, 831-833 (setMode), 839-845, 853, 883 |
| context stats / title / side question | 937-1017 | 0/34 | all |
| handlers + hard ceiling | 1019-1116 | 20/24 | 1033, 1074-1076 |
| clearHistory + startNewSession | 1118-1221 | 24/31 | 1120-1128 (clearHistory), 1133-1139 (SessionEnd) |
| session readers + pins | 1223-1350 | 9/55 | 1250-1277 (pins), 1280-1337 (readers) |
| recordUsage | 1365-1447 | 19/21 | 1386, 1431 |
| cache-break observer | 1449-1505 | 14/16 | 1472, 1499 |
| background delivery | 1507-1598 | 40/47 | 1517, 1545, 1559, 1562, 1574, 1592, 1596 |
| job snapshot + approvals | 1600-1652 | 13/15 | 1645, 1651 |
| runTaskRequest (StreamRunner deps) | 1727-1772 | 21/28 | 1737-1744, 1749, 1752, 1768 |
| runTask | 1774-1867 | 13/34 | 1776-1786 (refusals), 1793-1866 (inline path + hooks) |
| runDelegation | 1869-1950 | 20/31 | 1875-1882, 1897, 1904, 1926-1931 |
| read/send delegation | 1967-2029 | 13/21 | 1973, 1990-1992, 2001, 2018, 2027-2028 |
| delivery watermark + host ACK | 2031-2079 | 18/22 | 2067-2068, 2074, 2077 |
| accept / council / plan review / list / kill | 2081-2208 | 17/36 | 2082-2097, 2121-2126, 2146-2147, 2154, 2190-2191, 2202-2203 |
| compaction settings | 2210-2250 | 12/14 | 2222, 2234 |
| task model + context protection | 2252-2312 | 11/11 | — |
| transcript append + hooks | 2701-2785 | 39/41 | 2702, 2764 |
| digests | 3127-3198 | 30/33 | 3177, 3182, 3193 |
| runVerify | 3283-3305 | 0/16 | all (dead: zero callers) |

Goldens added (commits 1-3) close every gap above that a move touches, except: the withStreamRetry
onRetry telemetry closure in runTask (1822-1836, needs a real retry backoff) and the sub-session arm of
getCompactionSettings (2228-2235): its `require("../storage/db.js")` cannot resolve under vitest (Node),
so the 8000-token child budget only runs on Bun; the golden pins the observed fail-open log.

## New modules (one job each)

| Module | Charter |
|---|---|
| permission-state.ts | Hold the session's permission mode and the depth-counted /ideal elevation, and the mode workers launch at. |
| delegation-surface.ts | Turn the model's worker/council/plan-review tool calls into DelegationManager launches, reads and kills. |
| background-delivery.ts | Put finished background work into main's transcript once, and acknowledge what a completed turn processed. |
| background-job-snapshot.ts | Serve the UI one coalesced live snapshot of background jobs. |
| session-transcript.ts | Persist a turn's messages with their seqs and read the session's transcript views. |
| session-reset.ts | End the current session and start a fresh one with every session-scoped accumulator zeroed. |
| model-binding.ts | Bind the Agent to a model, provider and key without cross-wiring providers. |
| conversation-digest.ts | Summarise the live conversation for routing, budgets and side questions (pure). |
| compaction-settings.ts | Decide how much recent history compaction keeps, and what it must protect. |
| task-model.ts | Pick the model an internal task (sub-agent, compaction) runs on. |
| cache-break-observer.ts | Judge each top-level call against the previous one and record prompt-cache breaks. |
| entry-options.ts | Declare the option types of the Agent's streaming entry points (types only). |
| late-bound.ts | Build late-bound live-field views of an owner object, refusing keys it does not have. |

Existing modules gaining code: interactive-handlers.ts (the UI handler registry), flow / mcp
(session flow-run init, MCP pre-warm).

## Tasks

- [x] 1. test: delegation goldens (hook payloads, worker_role_refused, three launch literals + un-elevated mode, list formatting, kill/accept/read errors, StreamRunner deps).
- [x] 2. test: delivery + permission goldens (stub replace, pending worker message without a session, helper child, /ideal-aborted job, host ACK, invalid mode, user change mid-elevation).
- [x] 3. test: session/model/digest goldens (clearHistory, readers, generateTitle, releaseStaleAbort, digests, accumulators, setMode, cross-provider reset, compaction settings, cache break).
- [x] 4. permission-state.ts.
- [x] 5. delegation-surface.ts (+ declared workerLaunchSettings substitution).
- [x] 6. background-delivery.ts + background-job-snapshot.ts.
- [x] 7. session-transcript.ts.
- [x] 8. session-reset.ts.
- [x] 9. model-binding.ts.
- [x] 10. conversation-digest.ts + compaction-settings.ts + task-model.ts.
- [x] 11. cache-break-observer.ts + handler registry + flow-run init + MCP pre-warm.
- [x] 12. entry-options.ts types.
- [x] 13. late-bound.ts hosts (+ key-existence test). Full suites.
- [x] 14. test-first fix: an approved plan survives /clear into the new session's prompt (bug 1).
- [x] 15. delete dead runVerify; log the three unscanned silent catches; teach EMPTY_PROMISE_CATCH_RE the trailing-comma form.

Bug 2 (the registry `delegate` path skips workerAuthFanoutRefusal; runTask checks it) is recorded, not
fixed: whether delegate should refuse is a product decision.

Line numbers are OT at 1343d1eb; re-locate by name after each commit.

## Outcome (2026-12-20)

All 15 commits landed on `refactor/orchestrator-phase4` (not pushed). orchestrator.ts 3306 -> 1989
lines (177 imports/header, ~214 field block, 335 comment lines, 168 blank). Above the ~1400
estimate because the public API (~83 methods), the test-pinned delegators, the recordUsage /
sendDelegation / runTaskRequestBatch bodies and the documented fields stay by rule; going lower
means changing test contracts or the public API (phase 5, not in scope).

| Commit | Module(s) | Lines | dimmed-zebra moved / non-moved (OT -/+, module +) |
|---|---|---|---|
| aeae81c3 | permission-state.ts | 134 | 93 / -7 +24, +39 |
| 1a0fcd9a | delegation-surface.ts | 514 | 239 / -128 +100, +275 (this.->host.; workerLaunchSettings declared) |
| 1f0d5599 | background-delivery.ts, background-job-snapshot.ts | 182, 71 | 132 / -46 +75, +121 |
| 0bc16a02 | session-transcript.ts | 171 | 73 / -45 +36, +98 |
| 7e8aac5e | session-reset.ts | 166 | 60 / -40 +86, +100 |
| 69eff0aa | model-binding.ts | 155 | 54 / -46 +77, +101 |
| a6b8a246 | conversation-digest.ts, compaction-settings.ts, task-model.ts | 94, 90, 49 | 142 / -30 +43, +91 |
| cbd29076 | cache-break-observer.ts, InteractiveHandlerRegistry, initSessionFlowRun, mcp/prewarm.ts | 83, +56, +43, 30 | 106 / -56 +49, +102 |
| cf7682f2 | entry-options.ts (+ council-flows / turn-host aliases) | 101 | 69 + 38 / OT -14 +12 |
| 6a4fc8e8 | late-bound.ts + late-bound.test.ts | 70, 132 | host rewrite: OT -594 +212 (2428 -> 2025) |
| 0fdc123b | bug 1 fix + plan-context-clear.test.ts | — | behaviour change, test-first |
| 11b445af | runVerify deleted, catches logged, scanner regex | — | OT -44 |

Every function move was checked by reverse substitution (`host.` -> `this.`, plus the declared
substitutions) against the parent's orchestrator.ts (scratch o4-subst.py): what remains are
headers, host types, imports, signatures, and the declared changes listed in each commit.

Findings:
- A host closure written `(input, signal) => self.fireHook(input, signal)` called fireHook with a
  trailing `undefined` the original did not pass; delivery-permission-golden caught it in the first
  gate of commit 6. Host closures forward `(...args)` where a call site omits optional arguments.
- getCompactionSettings' sub-session arm `require("../storage/db.js")` cannot resolve under vitest
  ("Cannot find module"), so the 8000-token child budget only runs on Bun; pinned as observed.
- biome reflowed the moved `.catch(\n() => {},\n)` in clearHistory onto one line, making it visible
  to the silent-catch scanner; it now logs (7e8aac5e). The scanner regex now accepts the trailing
  comma (11b445af); repo-wide newly detected sites: 0.
- Bug 1 (plan survives /clear) reproduced and fixed (0fdc123b). Bug 2 (registry `delegate` skips
  workerAuthFanoutRefusal while runTask applies it) recorded, not fixed. Bug 3
  (validateWorkerSelection runs twice for an orchestrator runTask: once in runTask, again in
  runDelegation) unchanged.
- Remaining gap: runTask's withStreamRetry onRetry telemetry (two best-effort catches) is still
  uncovered (needs a real retry backoff).
