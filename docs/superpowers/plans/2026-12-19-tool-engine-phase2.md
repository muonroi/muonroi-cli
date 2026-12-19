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
- [ ] 3 move `stripDsmlMarkup` to a leaf module + re-export. **Skipped:** it deletes the definition
  from message-processor.ts, which the parallel cleanup branch owns. Later modules that need it
  (epilogue, thrown-error handler) should receive it through their context from TE instead.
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
- [ ] 11 tools → tool-engine-tools.ts (pipeline call stays). Specs: model-owned-council-entry,
  select-raw-tool-set, tool-pipeline-arg-guard; harness flow-hard-gate, safe-mode-tool-approval.
- [ ] 12 text/reasoning/tool-call handlers → tool-engine-stream-parts.ts.
- [ ] 13 tool-result/tool-error/approval handlers.
- [ ] 14 error-part + abort recovery → tool-engine-recovery.ts (PartOutcome.restart). Specs:
  rate-limit-error-part, conversation-alignment-proof, mcp-tool-result-payload.
- [ ] 15 convene/SAMR/structured response → tool-engine-finalize.ts.
- [ ] 16 F6/host checks/persist. Specs: empty-final-recovery, forced-finalize-markup-guard,
  output-limit-main-stream.
- [ ] 17 epilogue re-entry → tool-engine-epilogue.ts.
- [ ] 18 thrown-error handler → handleAttemptError. Spec: harness error-states.
- [ ] 19 attempt shell → tool-engine-attempt.ts (TE = loop + batchApi + finally).
- [ ] 20 docs: this plan's final baselines/sizes.

Line numbers are TE at b0d48e76 and shift after each move: re-locate by symbol name.

## Status (end of session 2026-12-19)

Done: tasks 1, 2, 4-10 (commits 26a68f39..ddbc9862 on `refactor/tool-engine-phase2`). Not started:
11-19 (tools, stream consumer handlers, recovery, finalize, epilogue, thrown-error handler,
attempt shell) — remaining session budget went to per-commit verification. Each later task can
start from the state objects and the verified tools in this plan's process (checker-driven
`x -> turn.x` rewrites, verbatim block moves with context destructuring, moved-line counts).

Sizes now: tool-engine.ts 3999 lines (5224 at b0d48e76); new modules: -state 90, -support 70,
-watchdog 204, -stop-when 315, -prepare-step 724, -request 288.

Baselines: silent-catch total unchanged (507; no silent catch moved, so no per-file update was
needed); hardcoded-ids: the `"anthropic"` entry moved from tool-engine.ts to tool-engine-request.ts;
biome on tool-engine.ts 32 -> 28 warnings (4 noExplicitAny moved with their code: 2 to
-prepare-step, 2 to -request), no new diagnostics.

Findings recorded by the goldens (not fixed here):
- The engine's bash safety intercept never fires for real registry blocks: registry.ts
  `toolResultText` returns the string `ERROR: BLOCKED (...)`, `toToolResult` maps a string output
  to `success: true`, and `parseSafetyBlock` anchors on `^BLOCKED`. Golden: "passes a real
  registry bash block through as a plain result".
- `respond_*` response tools never reach a turn's tool set: `filterExecutionTools` keeps only
  native tools and granted `mcp_*` tools (since b014c9b9), so response-tool buffering and the
  spam cap run only behind the test shim.
