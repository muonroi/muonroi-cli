# tool-engine.ts split, phase 2 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `executeToolEngine` (TE:490-5224 at b0d48e76, 4735 lines) into phase modules behind
explicit state objects, leaving tool-engine.ts as the turn loop + batchApi branch + finally (~550 lines).

**Architecture:** First give the mutable state an owner — `TurnState` (turn-scoped), `AttemptState` and
`StreamCallState` (NEW objects per `streamAttempt` iteration, never reset in place) — then move leaf
phases (watchdog, stopWhen, prepareStep, request assembly, tools), then the stream consumer (one
`async function*` per part kind returning `PartOutcome`), then post-drain, epilogue, thrown-error path,
and last the attempt shell. Phase 1 (`2026-12-19-tool-engine-split.md`) moved the top-level helpers.

**Tech Stack:** Bun, TypeScript, AI SDK v6, vitest 4.1.5, coverage-v8.

## Confirmed coverage (b0d48e76, `bunx vitest run src/orchestrator --coverage.enabled`)

tool-engine.ts: statements 984/1471 (66.9%), branches 723/1318 (54.9%), lines 942/1397 (67.4%);
241 files / 2324 tests green. Uncovered statements per design gap (statements uncovered/total):

| Design gap | TE lines | Uncovered | Status |
|---|---|---|---|
| response-tool spam cap | 2894-2930 | 13/13 | gap — golden in commit 2 |
| safety-block intercept | 3096-3164 | 18/19 | gap — golden in commit 2 |
| tool-error repetition abort | 3443-3465 | 10/10 | gap — golden in commit 2 |
| tool-approval-request | 3466-3488 | all | unreachable by construction (comment at 3467) |
| mid-loop stall continuation | 3754-3843 | 7/29 | covered (conversation-alignment-proof) — golden in commit 1 |
| stall rescue | 3884-3964 | 2/29 | covered — golden in commit 1 |
| convene loop guard (+ convene run) | 3983-4077 | 10/10 guard, whole block | gap — golden in commit 2 |
| SAMR phase-1 → phase-2 | 4096-4111 | 1/9 | covered (conversation-alignment-proof) |
| pattern-loop halt | 4607-4625 | 0/8 | covered |
| DSML intent / dead-end warning | 4904-4925 | 9/10 | gap — golden in commit 2 |
| debug pipeline trace | 4953-5009 | 20/21 | gap — golden in commit 2 |
| thrown transient retry | 5078-5126 | 17/20 | gap — golden in commit 1 |
| thrown abort / stall re-prompt | 5032-5077 | 18/23 | partly — goldens in commit 1 |
| explicit step limit | 693-695 | 3/3 | gap — golden in commit 2 |

## Global Constraints

- Move commits are verbatim except the declared `x → turn.x / attempt.x / stream.x` substitutions,
  function wrappers, parameter destructuring and import/export lines. Prove with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`; record moved vs
  non-moved line counts per commit.
- `AttemptState` / `StreamCallState` are created fresh per iteration (stale SDK callbacks from an
  abandoned `streamText` must keep writing their own iteration's object).
- No try/catch around `yield*`; `.return()` from the UI for-await must still reach the finally blocks.
- New modules never import `tool-engine.ts` or `message-processor.ts` (`stripDsmlMarkup` moves to a leaf
  module first). `buildTurnToolPipeline(rawToolSet, {` stays in TE (tool-pipeline-arg-guard pin).
- Misleading names stay: `compactConsultAskedThisTurn` is per stream call; `stallTriggered` is
  turn-scoped but reset per arm. The cast at TE:4214 stays; no new `!`/`as`.
- Source pins: tool-pipeline-arg-guard.test.ts:294-299 unchanged; compaction-consult.spec.ts:133-140
  and compaction-focus.spec.ts:174-178 repoint to tool-engine-prepare-step.ts in the prepareStep
  commit; tests/harness/scope-adherence-tui.spec.ts:142-150/174-181 read TE + prepare-step together
  so the negative check still guards TE.
- Baselines: silent-catch total never rises (`--update-baseline`, no `--force`); the hardcoded-ids
  allowlist entry (`scripts/.hardcoded-ids-allow.json`) moves with the `"anthropic"` literal (TE:1288).
- Do not touch `_injectedGuidanceSha`, tool-engine-history.ts, tool-engine-council.ts,
  batch-turn-runner.ts, council-manager.ts, message-processor.ts (parallel cleanup branch).
- Per commit: `bunx tsc --noEmit`, `bunx vitest run src/orchestrator` (MUONROI_TEST_WORKERS=4), the
  phase's harness subset (MUONROI_HARNESS_WORKERS=2), `bun run lint:silent-catch`,
  `bun run lint:reachability --rev HEAD`, biome on touched files (`bun run lint` is red at base from
  the CRLF config; report only regressions).

## Tasks

- [x] 1 test: `engine-transcript.ts` helper + recovery goldens (TTFB re-prompt, mid-loop continuation,
  stall rescue, stall error, error-part retry/surface, thrown transient, thrown overflow, thrown fatal).
- [x] 2 test: consumer/post-drain goldens (spam cap, safety block, repetition abort, convene + guard,
  SAMR, pattern halt, DSML dead-end, debug trace, explicit step limit).
- [x] 3 move `stripDsmlMarkup` to a leaf module (dsml-markup.ts) + re-export from message-processor.
  Done after the cleanup branch merged (develop b943fe16).
- [x] 4 move hookFailed / postTurnCompactFailed / logTelemetryFailure / RESPONSE_TOOL_SPAM_CAP /
  hasPendingPlanReview → tool-engine-support.ts.
- [x] 5 TurnState in place (tool-engine-state.ts; no moves).
- [x] 6 AttemptState + StreamCallState in place, fresh per iteration.
- [x] 7 watchdog → tool-engine-watchdog.ts. Specs: turn-watchdog-prestream-and-first-token,
  watchdog-kill-releases-turn, harness watchdog-recovery.
- [x] 8 stopWhen → tool-engine-stop-when.ts. Specs: no-progress-*, dispatch-only-turn-end, scope-ceiling.
- [x] 9 prepareStep + computeEnvelopeChars → tool-engine-prepare-step.ts (+ the 3 pinned specs).
  Specs: dedup-compaction-interaction, compaction-consult/focus, steer-inject, cost-leak-b4(-tui),
  scope-adherence-tui.
- [x] 10 request assembly → tool-engine-request.ts (+ hardcoded-ids entry). The prompt measurer
  (`capturePromptBreakdown`) stays in TE: its closure reads `_topCallId` and `historyReplay`, both
  declared after it, so extracting it needs those declarations moved first. Specs:
  cache-turnstart-prefix, system-fold-prepare-chain.
- [x] 11 tools → tool-engine-tools.ts (pipeline call stays). Specs: model-owned-council-entry,
  select-raw-tool-set, tool-pipeline-arg-guard; harness flow-hard-gate, safe-mode-tool-approval.
- [x] 12 text/reasoning/tool-call handlers → tool-engine-stream-parts.ts.
- [x] 13 tool-result/tool-error/approval handlers.
- [x] 14 error-part + abort recovery → tool-engine-recovery.ts (PartOutcome.restart). Specs:
  rate-limit-error-part, conversation-alignment-proof, mcp-tool-result-payload.
- [x] 15 convene/SAMR/structured response → tool-engine-finalize.ts.
- [x] 16 F6/host checks/persist. Specs: empty-final-recovery, forced-finalize-markup-guard,
  output-limit-main-stream.
- [x] 17 epilogue re-entry → runAttemptEpilogue in tool-engine-finalize.ts (shares FinalizeContext).
- [x] 18 thrown-error handler → handleAttemptError. Spec: harness error-states.
- [x] 19 attempt shell → tool-engine-attempt.ts (TE = loop + batchApi + finally).
- [x] 20 docs: this plan's final baselines/sizes.

Line numbers are TE at b0d48e76 and shift after each move: re-locate by symbol name.

## Status (2026-12-19, second session: all tasks done)

Done: tasks 1-20 on `refactor/tool-engine-phase2`, rebased onto develop b943fe16 (the cleanup
branch). Session 1: tasks 1, 2, 4-10. Session 2: task 3 (unblocked by the cleanup merge),
11-19, a 14b commit that collapses the fullStream switch into `handleStreamPart`, and this update.

Shape now: `executeToolEngine` (tool-engine.ts) = args, TurnState, turn constants, the batchApi
branch, `buildPipeline` (the pinned `buildTurnToolPipeline(rawToolSet, {` call), and
`while (true) { if ((yield* runStreamAttempt(turn, attemptCx)).kind === "restart") continue; return; }`
inside the outer try/finally. One attempt (tool-engine-attempt.ts): AttemptState, compaction,
`assembleRawToolSet` + `wrapToolExecutions` (-tools), request assembly (-request), stopWhen,
prepareStep, streamText, the for-await calling `handleStreamPart` (-stream-parts, with the
error / abort handlers in -recovery), then `runPostDrainTransitions`, `finalizeResponse`,
`runAttemptEpilogue` (-finalize), `handleAttemptError` (-recovery) in the catch, and the attempt
finally. Outcomes: PartOutcome / DrainOutcome (next | restart | end), AttemptOutcome
(done | restart); `restart` is always the old `continue streamAttempt` / `continue`.

Deviations from the design, with reasons:
- The `streamAttempt` label is gone: with one loop left in tool-engine.ts biome flags it
  (noUselessLabel). Inside the attempt's for-await, `continue streamAttempt` became
  `return { kind: "restart" }`, which still closes the provider stream iterator.
- The epilogue lives in tool-engine-finalize.ts (`runAttemptEpilogue`), not a separate
  -epilogue module: it reads the same FinalizeContext as the other post-drain phases.
- AttemptOutcome has no `reason` field: no test or caller reads one (YAGNI).
- Commit 13 dropped the `_pendingStructuredResponse = null / Len = -1` reset after the
  StreamCallState literal (comment moved onto the AttemptState fields): with the writes out
  of the function tsc narrowed the field to `null`; the object is fresh per attempt with
  those exact values, so the reset was a no-op.
- The prompt measurer (`capturePromptBreakdown`) moved with the attempt body unchanged
  (still a closure over `_topCallId` / `historyReplay`).

Sizes: tool-engine.ts 384 lines (5224 at b0d48e76). Modules: -attempt 847, -finalize 1246,
-stream-parts 820, -recovery 769, -prepare-step 724, -tools 484, -stop-when 315, -request 288,
-watchdog 204, -state 90, -support 70, dsml-markup 13.

Baselines: silent-catch total 502 = develop (tool-engine.ts 22 -> 0; -finalize 10,
-stream-parts 8, -recovery 3, -attempt 1; updated with `--update-baseline`, never `--force`);
hardcoded-ids: the `"anthropic"` entry is on tool-engine-request.ts; biome: tool-engine.ts
32 -> 23 (22 pre-existing unused imports + noUselessCatch), moved diagnostics travel with their
code (-tools 3 noExplicitAny + 1 unused `MUTATION_TOOLS`, -stream-parts 1, -prepare-step 2,
-request 2), every new module otherwise clean.

Verification at HEAD: tsc 0; `bunx vitest run` 1237 files passed, 7 skipped / 11988 tests
passed, 1 expected fail (MUONROI_TEST_WORKERS=2, 1152 s); `bun run test:bun` 15 pass;
`bun run test:harness` (MUONROI_HARNESS_WORKERS=1) 100 files passed, 3 skipped /
349 tests passed, 16 skipped, 3 todo. Every move commit: goldens (engine-golden-*) unchanged and green; full
`src/orchestrator` (243 files / 2345 tests) at commits 11, 13, 14b, 16, 18, 19 (each run also
covers the commit before it; the in-between commits ran the goldens plus their phase specs).

Findings recorded by the goldens (not fixed here):
- The engine's bash safety intercept never fires for real registry blocks: registry.ts
  `toolResultText` returns the string `ERROR: BLOCKED (...)`, `toToolResult` maps a string output
  to `success: true`, and `parseSafetyBlock` anchors on `^BLOCKED`. Golden: "passes a real
  registry bash block through as a plain result".
- `respond_*` response tools never reach a turn's tool set: `filterExecutionTools` keeps only
  native tools and granted `mcp_*` tools (since b014c9b9), so response-tool buffering and the
  spam cap run only behind the test shim.
