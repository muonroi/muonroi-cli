# StreamRunner.runStream split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `StreamRunner.runStream` (SR:1118-2187 at develop 191dc340, 1070 lines; unchanged since
bcec65aa) by responsibility, so every module has ONE job, leaving `runStream` as a ~130-line driver.

**Architecture:** First give the call's mutable state an owner — `WorkerCallState`, ONE object per
`runStream` call, created at the top of the call; SDK callbacks that fire late (onFinish reads
`assistantText`) keep writing the same object. Then move the leaf phases (context fit, stopWhen,
watchdog, prepareStep, step telemetry), then the drain (`DrainEnd`), then the post-drain phases
(terminal reply, follow-ups). Read-only inputs travel in a `WorkerCallEnv`; billing goes through an
accessor `{ get, set }` over `this.billedUsage` (which accumulates per runner instance).

**Tech Stack:** Bun, TypeScript, AI SDK v6, vitest 4.1.5, coverage-v8.

## Confirmed coverage (191dc340, before the goldens)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/orchestrator --coverage.enabled
--coverage.include=src/orchestrator/stream-runner.ts`: 256 files / 2583 tests green (1 expected fail).
stream-runner.ts: statements 606/712 (85.1%), branches 577/764 (75.5%), lines 556/644 (86.3%).
runStream alone (SR:1118-2187): statements 314/365 covered, branches 236/334.

| Phase | SR lines | Uncovered stmts | Uncovered at (SR line) | Golden |
|---|---|---|---|---|
| a call setup + debug start | 1134-1176 | 2/19 | 1156-1157 (MUONROI_DEBUG_SUBAGENT start) | commit 2 (debug trail) |
| b request wiring | 1177-1215 | 1/9 | 1185 (wireDebug.logRequest) | commit 2 (wire debug) |
| c context fit | 1216-1312 | 3/30 | 1260, 1266 (EE extract fail/throw), 1284 (no gate line) | commit 3 (KEEP_TOOL_IDS elides) |
| d stopWhen | 1313-1341 | 2/11 | 1334-1338 (no-progress stop, /ideal only) | not added (Infinity maxSteps path; covered by ideal-no-limits) |
| e watchdog | 1343-1431 | 3/20 | 1370-1371 (progress timer), 1401 (first-token ceiling) | not added (timer-only paths) |
| f step instrumentation | 1433-1446 | 0/4 | — | — |
| g prepareStep | 1471-1607 | 7/66 | 1481-1483 (host notices), 1525-1529 (KEEP_TOOL_IDS), 1551-1552 (onElide) | commit 3 |
| g onStepFinish | 1611-1670 | 2/17 | 1613 (meter off), 1664 (logging failure) | commit 3 |
| g onFinish | 1671-1716 | 1/12 | 1710 (llm-done emit failure) | commit 3 |
| h drain | 1719-1928 | 18/92 | 1728 + 1882 ([Cancelled]), 1737/1886 (debug counts), 1741-1753 (wire chunk), 1784 (llm-token emit failure), 1858-1864 (debug finish/error), 1908-1912 (failure loop surfaced as rejection), 1921 (stall rejection) | commit 2 |
| i budget + stall exits | 1930-1960 | 7/15 | 1937-1948 (stalledResult), 1959 | commit 2 |
| j follow-up base/runner | 1962-2013 | 1/22 | 2008 (follow-up stalled) | commit 2 (stall report fails) |
| k terminal classification | 2015-2070 | 0/7 | — | commit 3 (all follow-up kinds) |
| l length continuation | 2072-2100 | 3/15 | 2086 (empty continuation), 2092-2093 (continuation failure) | commit 3 |
| m synthesis | 2102-2171 | 1/22 | 2168 (stall report failed → stalled result) | commit 2 |
| n result assembly | 2173-2186 | 0/4 | — | commit 3 (/compact, empty) |

Gaps named by the design and where they are pinned: llm-token/llm-done (commit 2 + 3), subagent_step
wiring (commit 2 drain + 3 meter-off), host notices + owner messages (commit 3), KEEP_TOOL_IDS
(commit 3), scope reminder + soft warn + convergence mirror (commit 3), [Cancelled] (commit 2),
debug-env flows MUONROI_DEBUG_SUBAGENT + wire debug (commit 2).

## Golden record (worker-transcript.ts)

`runWorkerGolden` drives ONE real `runStream` over the AI-SDK multi-step loop with a
`MockLanguageModelV3` (createMockModel rounds, same shape as the prepare helper in
stream-runner-worker-recovery.test.ts) and records: `result`, the `onActivity` sequence, logger keys
(`level:ns:message`, plus `diag:` for appendDiagnostic), logInteraction rows (`type/subtype#step`),
agent-runtime events (llm-token runs merged, llm-done, toast), provider prompts (one line per message
part, head+tail of long texts, tool count, maxOutputTokens, temperature, providerOptions), usage
(recordUsage calls + billed usage) and setCurrentCallId calls. UUIDs and the cwd are scrubbed. These
records must stay byte-identical across every move commit.

## Charters (one job each; ≤300-line functions; never import stream-runner.ts)

| Module | Job | From |
|---|---|---|
| worker-call-state.ts | The per-call mutable state, the read-only call env and the billing accessor types. | new (commit 4/5) |
| worker-context-fit.ts | Measure a worker request against the model window and the gate's input line, and compact it to fit. | c |
| worker-stop-when.ts | Decide when the worker's tool loop stops (step cap, scope ceiling counter, no-progress guard). | d |
| worker-watchdog.ts | Arm the guards that abort a worker call: stall + progress timers, parent liveness ping, failing-tool-loop controller. | e |
| worker-prepare-step.ts | Build the prompt for each worker step (owner/host messages, task context, compaction, annotations, fit). | g prepareStep |
| worker-step-telemetry.ts | Record what each step and the call cost and did (step meter, forensic rows, billed usage, llm-done). | f, g onStepFinish/onFinish |
| worker-stream-drain.ts | Consume the worker's stream parts and say how the drain ended (`DrainEnd`). | h |
| worker-terminal-reply.ts | Decide what the drained call's terminal reply needs and assemble the result. | i, k, n |
| worker-follow-up.ts | Run the tool-free follow-up turns (length continuation, forced synthesis, schema recovery). | j, l, m |

`runStream` keeps: call setup (a), request wiring (b), the `streamText` call, the order of phases
and the early returns. `setup` (SR:430-1111, ~680 lines) stays and is the next target.

## Global Constraints

- Move commits are verbatim except the declared substitutions: `x → st.x` for WorkerCallState fields
  (commit 4 only), `this.deps → deps`, `this.billedUsage → billing.get()/billing.set()`, function
  wrappers, parameter destructuring, `break`/`continue` → `return "break"/"continue"` inside part
  handlers, early `return {...}` → `return { kind: "returned", result: {...} }` in the drain, and
  import/export lines. Prove with `git diff --color-moved=dimmed-zebra
  --color-moved-ws=allow-indentation-change`; record moved vs non-moved line counts per commit.
- WorkerCallState: ONE object per runStream call, field names = today's locals. `runStream` and
  `setup` stay public with the same signatures (tests overwrite `runner.setup` and call `runStream`).
- Drain: the `for await` that owns `result.fullStream` stays in one function and keeps the `break`;
  in the tool-result branch the permission check stays first, then the budget skip, then the detector;
  `if (!st.stallTriggered) await result.response;` stays inside the try.
- Do NOT merge the TE-duplicate logic (register below).
- Baselines: silent-catch total never rises (`--update-baseline`, never `--force`); stream-runner.ts
  has 0 entries today, so every new module must have 0. `bun run lint:reachability --rev HEAD` after
  each commit. biome: lint (formatter off — the CRLF config makes `biome format` red at base) on
  touched files; format new files with `--line-ending=lf`.
- Per commit: `bunx tsc --noEmit`, the golden files + stream-runner* + worker-* + subagent-* +
  ideal-no-limits specs (MUONROI_TEST_WORKERS=2). Full suites at commits 4, 13 and the end. Harness
  cost-leak-b3(-tui), subagent-step-meter, worker-recovery-tui, worker-rail, native-delegation-guards
  (MUONROI_HARNESS_WORKERS=1, MUONROI_HARNESS_RETRY=0) at commits 10 and 13.
- Do not edit src/council/index.ts, src/tools/registry.ts, src/workflow/workflow-tools.ts,
  src/orchestrator/message-processor.ts (parallel splits).

## Duplicate register (TE ↔ SR; flagged for a later reuse plan, NOT merged here)

| Concern | SR (191dc340) | TE twin |
|---|---|---|
| Stall watchdog arming + first-token ping wrapper | SR:1350-1418 | tool-engine-watchdog.ts:90-204 |
| KEEP_TOOL_IDS hand regex (worker ignores PRESERVE_FULL_CONTEXT) | SR:1516-1531 | readContextPreservation (tool-engine-prepare-step.ts:279) |
| Artifact persistence on elision: 4000 chars / 600 ms | SR:1242-1271 | 8000 chars / 700 ms (tool-engine-prepare-step.ts:333, 344) |
| Scope-check reminder + soft warn | SR:1567-1589 | tool-engine-prepare-step.ts |
| Convergence mirror + sticky-annotation pass | SR:1559, 1594-1597 | tool-engine-prepare-step.ts |
| tool_call / tool_result forensic rows | SR:1632-1659 | tool-engine-stream-parts.ts |
| wireDebug.logChunk per part | SR:1740-1757 | tool-engine-attempt.ts |
| `__muonroiAgentRuntime` emit wrapped in try/catch | SR:1697-1714, 1771-1788, 1937-1946 | 8 tool-engine*.ts modules (14 orchestrator modules in all) |
| Length continuation + forced synthesis | SR:2072-2171 | output-limit-continuation.ts, tool-engine-final-answer.ts |

## Tasks

- [x] 1 docs: this plan + confirmed coverage.
- [x] 2 test: worker-transcript.ts helper + drain/exit goldens (tool+text, [Cancelled], failure loop,
  permission refusal, budget refusals, error part, stall before/after tool work, stall report fails,
  MUONROI_DEBUG_SUBAGENT trail, wire debug). Mutation: disable the permission branch → golden red.
- [x] 3 test: follow-up/prompt/telemetry goldens (length continuation ok/exhausted/failed, reasoning
  overflow, forced synthesis, /compact, empty, synthesis throw, schema recovery, host notices + owner
  messages, KEEP_TOOL_IDS, scope reminder + soft warn, meter off, fail-open logging, billed usage
  across calls). Mutation: drop KEEP_TOOL_IDS from the compactor call → golden red.
- [x] 4 WorkerCallState in place (worker-call-state.ts; no moves). Full suites.
- [x] 5 worker-context-fit.ts (+ WorkerCallEnv).
- [x] 6 worker-stop-when.ts.
- [x] 7 worker-watchdog.ts.
- [x] 8 worker-prepare-step.ts.
- [x] 9 worker-step-telemetry.ts (billing accessor).
- [x] 10 worker-stream-drain.ts (DrainEnd, part handlers). Harness subset.
- [x] 11 worker-terminal-reply.ts.
- [x] 12 worker-follow-up.ts.
- [x] 13 runStream driver + stream-runner.ts header rewrite. Full suites + harness subset.
- [x] 14 docs: outcome, sizes, baselines, findings; setup as the next target.

Line numbers are SR at 191dc340 and shift after each move: re-locate by symbol name.

## Status (2026-12-20: tasks 1-14 done on `refactor/stream-runner-split`)

Golden determinism fix (after the rebase onto develop 1343d1eb): ci-matrix ubuntu + macos failed
two drain goldens ("permission refusal", "budget refusals") with an extra llm-done and a
"Worker tool call refused" log. Neither fixture can produce those (the permission run's second
round has no tool call; its finishReason rejects, so no onFinish): they were late writes of the
PREVIOUS golden (failing-tool loop), which the AI SDK emits after runStream returns. A probe
showed the same late llm-done landing in the next capture at 415dfbbe (pre-refactor) and at HEAD
(3/3 runs each), so it is not a refactor regression. runWorkerGolden now copies the record when
runStream returns and then waits for every stream call's `finishReason` (the SDK's completion)
before removing its spies; the probe then saw no foreign writes (3/3). Snapshots unchanged.

Commits (moved / non-moved lines from `git diff --cached --color-moved=dimmed-zebra
--color-moved-ws=allow-indentation-change`, non-blank +/- lines):

| # | Commit | Moved +/- | Non-moved +/- |
|---|---|---|---|
| 1 | e6353539 docs(plan) | — | plan |
| 2 | dafc610f goldens: helper + drain/exits (mutation: permission branch off → red) | — | tests |
| 3 | 3bc60266 goldens: follow-ups/prompts/telemetry (mutation: drop KEEP ids → red) | — | tests |
| 4 | 059372ee WorkerCallState in place (x → st.x only) | 0/0 | 140/78 (diff stat) |
| 5 | 6cdaf6ad worker-context-fit + WorkerCallEnv + stream-runner-types | 234/227 | 108/12 |
| 6 | e8863e1f worker-stop-when | 31/31 | 17/0 |
| 7 | 5342dd3b worker-watchdog | 88/88 | 23/5 |
| 8 | 9ea42b09 worker-prepare-step (+ prepareSubAgentPromptMessages, re-exported) | 167/167 | 35/11 |
| 9 | 85fb2730 worker-step-telemetry (billing accessor) | 108/108 | 57/11 |
| 10 | 08fb83c9 worker-stream-drain (DrainEnd, part handlers) | 192/192 | 95/30 |
| 11 | 0a20bee6 worker-terminal-reply | 113/113 | 41/5 |
| 12 | 5138c61d worker-follow-up (+ worker-prompt-issues leaf) | 190/189 | 80/9 |
| 13 | e15b2c15 header + runStream doc | 0/0 | 26/21 |

Sizes: stream-runner.ts 2400 → 1302 lines; runStream 1070 → 183 lines (call setup, request
wiring, the 26-line env literal, the streamText call, phase calls). Modules: worker-stream-drain
282 (drainWorkerStream 149), worker-follow-up 229, worker-prepare-step 197, worker-terminal-reply
155, worker-context-fit 144, worker-step-telemetry 139, stream-runner-types 131,
worker-call-state 115, worker-watchdog 111, worker-stop-when 49, worker-prompt-issues 32. Every
new function ≤ 153 lines. `setup` (~690 lines, SR:218-905) is the next target.

Coverage after the goldens (subset: goldens + stream-runner* + worker-* + subagent-* +
ideal-no-limits, 24 files): runStream statements 350/365 (was 314/365 over all of
src/orchestrator), branches 269/334 (was 236/334). Still uncovered: EE extract failure paths,
the /ideal no-progress stop, the progress/first-token timers, the unreachable debug error
branch (below), a failure loop surfaced as a stream rejection, a stall surfaced as a rejection,
the stall-toast emit failure, an empty length continuation.

Deviations from the design, with reasons:
- Commit 5 also moves `StreamRunnerDeps` / `PreparedSubAgentCall` to stream-runner-types.ts
  (re-exported from stream-runner.ts): the worker-* modules need the types and may not import SR.
  `GATE_FIT_RATIO` (no importer outside SR) became module-local in worker-context-fit.ts.
- Commit 12 moves `workerPromptSchemaIssues` to the leaf worker-prompt-issues.ts (only SR used it).
- `runStream`'s inline return type became the named `WorkerRunResult` (same shape, commit 10).
- WorkerCallState holds only the locals read across phases or by callbacks; drain-only counters
  (`subTokenIndex`, `textDeltaCount`, `partCounts`) and prepareStep-only state
  (`selfVerifyNotices`, `StickyAnnotations`) live in their module, created once per call.
- The streamText call, its `onError` and the stopWhen array stay in runStream (call wiring).
- runStream is 183 lines, not ~130: the env literal (26 lines) and the call setup/wiring stay.

Findings (flagged, not fixed in move commits):
- Dead branch: the MUONROI_DEBUG_SUBAGENT "Sub-agent stream error" debug (now in
  worker-stream-drain.ts) never runs: every error part is thrown first (SR:1761 at 191dc340).
  Golden "logs the request and every chunk to the wire debug sink" shows the throw.
- Worker usage of an aborted stream call is lost or late (corrected 2026-12-20 after the
  ci-matrix golden failure, measured with a 2 s settle on Windows at 415dfbbe and HEAD alike):
  - `[Cancelled]`, permission refusal and a stall before any tool work: `result.finishReason`
    rejects and onFinish never fires, so `recordUsage` is never called.
  - Failing-tool loop and a mid-stream error part: onFinish fires AFTER runStream has returned
    (llm-done arrives late), with `totalUsage` input/output undefined; the wire-debug case
    (error part after one tool step) records 100/10 late. run() reads `billedUsage` right after
    runStream, so the FC3 usage it returns misses all of these.
  - After a stall with completed tool work, onFinish fires before the return but `totalUsage`
    input/output arrive undefined although step 1 reported 100/10.
  Candidate cost under-count; not root-caused.

Baselines: silent-catch total 485 = develop (no worker-* module has a silent catch);
`lint:reachability --rev HEAD` green after every commit; biome lint: stream-runner.ts 7 → 6
noExplicitAny warnings (one moved to worker-prepare-step.ts), no new diagnostics.

Suites (MUONROI_TEST_WORKERS=2, MUONROI_HARNESS_WORKERS=1): commit 4 and commit 13 each
`bunx vitest run` 1281 files passed / 7 skipped, 12466 tests passed (1 expected fail, 19 skipped,
2 todo); `bun run test:bun` 15 pass / 0 fail. Harness subset (MUONROI_HARNESS_RETRY=0:
cost-leak-b3, cost-leak-b3-tui, subagent-step-meter, worker-recovery-tui, worker-rail,
native-delegation-guards) at commits 10 and 13: 6 files / 10 tests passed.
