# Agent class split, phase 2 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Move eight method clusters (~2360 lines) of the `Agent` class out of `src/orchestrator/orchestrator.ts` (6399 lines at b0d48e76, OT) into collaborator modules, leaving one-line delegators on `Agent` for every public or spied method. Target: OT ~4150 lines.

**Architecture:** Phase 1 (`2026-12-19-orchestrator-split.md`) moved the top-level helpers. Phase 2 moves `Agent` methods behind *hosts*: object literals of late-bound closures (`() => this.delegations`, `(...a) => this.compactForContext(...a)`), the `CouncilManagerDeps` pattern (council-manager.ts:79-92, built at OT:649). Hosts never capture values or bound methods at build time, so `vi.spyOn(agent, …)` and test-time field swaps keep working; class collaborators are created lazily (`??=`, like the `idealAutopilot` getter OT:1869-1902). Core state stays on `Agent` (tests read/write `session`, `modelId`, `bash`, `delegations`, `executionRole`, `abortController`, `provider`/`apiKey`/`baseURL`/`_oauthInitDone`, `_pinnedSeqs`, `_turnLoadOrdinal`, `_lastPromptBreakdown`, `_helperParentSessionId`, `_delegationLedgerRestorePending`, `_flowReady`).

**Spec:** design-agent-phase2 (read-only analysis at b0d48e76) + the user's "follow the recommendation" (2026-12-19).

## Global Constraints

- Move commits: bodies verbatim except the declared `this.x` → host substitutions; prove with `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change` and report moved vs non-moved line counts.
- Characterization tests FIRST, each with at least one mutation check (mutate OT, watch the test fail, restore).
- Stricter seams: `recordUsage.call(plainOwner)` (orchestrator-status-identity.test.ts:44-99) — `recordUsage` keeps every `this.` read incl. `this.observeCacheBreak`; `Object.create(Agent.prototype)` + `sendDelegation` (worker-messaging-runtime.test.ts:155-163) — `sendDelegation`/`waitForDelegation` bodies stay on Agent.
- New modules import neither orchestrator.ts nor ui/ nor index.
- Source pins: tests/arch/delegation-preserved.test.ts unchanged (the `"task"` literal stays in OT inside the batch host closure). compaction-consult.spec.ts:177-185 — only its FILE PATH is retargeted to compaction-runner.ts when step 11 moves the pinned text; assertion text unchanged (controller-approved).
- Silent-catch total never rises (`bun scripts/check-silent-catch.ts --update-baseline`, no `--force`); the `.hardcoded-ids-allow.json` entry for the `"anthropic"` literal (OT:6228) moves with it.
- Do NOT edit council-manager.ts, batch-turn-runner.ts, message-processor.ts, tool-engine*.ts, src/ui/**, src/product-loop/**, src/council/** (parallel branches own them). Agent's public method signatures do not change.
- Per commit: `bunx tsc --noEmit`, `bunx vitest run src/orchestrator tests/arch`, the cluster's harness specs, `bun run lint:silent-catch`, `bun run lint:hardcoded-ids`, `bun run lint:reachability --rev HEAD`, biome on touched files (`bun run lint` red at base from CRLF config; regressions only).

## Coverage at b0d48e76 (confirmed)

`bunx vitest run src/orchestrator tests/arch --coverage.enabled --coverage.include=src/orchestrator/orchestrator.ts`: 244 files, 2335 passed + 1 expected fail; OT statements 69.7% (1505/2159). Per cluster (statements hit/total, then the uncovered statement lines):

| Cluster | Lines | Stmts | Uncovered statement lines |
|---|---|---|---|
| A detectVerifyRecipe | 6312-6355 | 0/18 | all |
| B executeBatchToolCall | 2095-2149 | 0/14 | all (unreachable through the Phase 0 stubs) |
| B runTaskRequestBatch | 2151-2378 | 13/68 | 2178-2358 (everything after `createBatch`, which always throws) |
| C ideal coordination | 1841-2076 | 70/105 | 1859-1860, 1887, 1896-1897, 1916, 1932, 1944-1961, 1969-1972, 1982, 2005, 2011, 2018, 2041-2061 |
| D requireProvider | 6110-6132 | 8/8 | — |
| D _initOAuthProvider | 6147-6311 | 63/74 | 6179-6180, 6228, 6276-6280, 6302-6303, 6308 |
| E recordUsage tail | 1546-1625 | 24/25 | 1619 |
| F ledger carry/restore | 3007-3098 | 39/44 | 3033, 3052-3053, 3058-3059 |
| F compactForContext | 3099-3741 | 195/230 | 32 lines incl. 3433-3436, 3511-3521 |
| F postTurnCompact | 3742-3818 | 13/21 | 3757, 3765, 3785-3787, 3792, 3799, 3806 |
| G runCouncilV2Core | 3888-4192 | 49/76 | 3926, 3962, 4024-4043, 4069, 4078, 4123-4170 |
| G runProductLoopV1Core | 4222-4620 | 70/112 | 4251-4297, 4393-4395, 4427-4488, 4512-4516, 4557 |
| H delegation guards | 2609-2653 | 18/32 | 2610-2651 (13 lines) |

---

### Task 1: test `detectVerifyRecipe` (A) — LLM JSON path, deterministic fallback, throwing turn, null.
### Task 2: extract `verify-recipe-detect.ts` — `detectVerifyRecipe(host, settings?, abortSignal?)`, host `{getCwd, getSandboxSettings, runTaskRequest}`; `Agent.detectVerifyRecipe` stays as a delegator.
### Task 3: test `executeBatchToolCall`'s four arms (unavailable tool, invalid JSON, success, failure incl. abort rethrow).
### Task 4: extract `task-request-batch.ts` — `executeBatchToolCall` exported pure; `runTaskRequestBatch(host, args)` with host `{getClientOptions, recordTaskUsage, getCrossTurnDedup, getMaxTokens, getProviderId}`; the `"task"` literal stays in OT's closure; `Agent.runTaskRequestBatch` stays as a delegator.
### Task 5: test ideal gaps — session-less run record, kill failure clearing the aborted id, status/abort ledger-read failures.
### Task 6: extract `IdealCoordinator` (ideal-coordinator.ts) with `unsavedIdealRun`, `abortedIdealJobIds`, `_idealAutopilot`; host `{getCwd, getSession, conversationView, getExecutionRole, getDelegations, killDelegation}`; six public methods + `readIdealRun` stay as delegators.
### Task 7: test OAuth gaps — latch re-armed on throw, sentinel/deferred branches without a key.
### Task 8: extract `provider-auth.ts` — `initOAuthProvider(host)`, `requireProvider(host)`; host is a get/set accessor object over Agent fields; `_initOAuthProvider`/`requireProvider` stay as delegators; allowlist entry moves.
### Task 9: extract pure `applyUsageAccounting` (usage-accounting.ts) from the `recordUsage` tail; `recordUsage` still reads every field through `this`.
### Task 10: test compaction gaps — `postTurnCompact` thresholds, ledger restore when pending.
### Task 11: extract `CompactionRunner` (compaction-runner.ts) logic only (fields via host); retarget the compaction-consult pin path.
### Task 12: move `_compactionStats`/`_lastCompactionTokensAfter` into the runner with `resetForNewSession()` called from `startNewSession`.
### Task 13: test council abort-controller ownership; product-loop status/abort short-circuit.
### Task 14: extract `runCouncilV2Flow` (council-flows.ts); public wrapper keeps `withTurnLogging(this, …)`.
### Task 15: extract `runProductLoopFlow` (council-flows.ts).
### Task 16: extract `delegation-guards.ts` (workerAuthFanoutRefusal, parallelDelegationRefusal, delegationCapacityNote) as functions of (list, modelId).
### Task 17: docs — record the outcome in this plan.

Line numbers are OT at b0d48e76; re-locate by name after each commit. processMessageCore (~820 lines) is phase 3.

## Outcome (2026-12-19)

All 16 tasks landed (Task 17 is this section). One extra test commit was added before Task 16: the design listed no characterization step for cluster H, and the rule is characterization first.

| Module | Lines | Moved from OT (dimmed-zebra moved / non-moved +/-) |
|---|---|---|
| verify-recipe-detect.ts | 75 | 44 / +41 -5 |
| task-request-batch.ts | 328 | 285 / +60 -22 |
| ideal-coordinator.ts | 301 | 225 / +105 -19 |
| provider-auth.ts | 232 | 140 / +143 -62 (62 = `this.` -> `host.` lines, 1:1) |
| usage-accounting.ts | 122 | 72 / +60 -8 |
| compaction-runner.ts | 1006 | 802 / +246 -31, then stats +8 -8 / +12 -19 |
| council-flows.ts | 822 | 249 / +183 -48 and 350 / +113 -47 (the `this.` lines, 1:1) |
| delegation-guards.ts | 70 | 37 / +41 -14 |

orchestrator.ts: 6399 -> 4171 lines. Every function-style move was checked by reverse-substituting the module body (`host.` -> `this.`) and diffing it against the parent's lines; the only differences are biome reflowing a call chain (compaction-runner `this.host.compactForContext`, council-flows `host.runTaskRequest(...).finally`). Class-style moves (IdealCoordinator, CompactionRunner) keep the bodies verbatim behind private late-bound accessors over the host.

Notes for later phases:
- `RunCouncilV2FlowOptions` / `ProductLoopFlowPayload` (council-flows.ts) mirror the inline parameter types of `Agent.runCouncilV2` / `Agent.runProductLoopV1`, which stay unchanged; tsc enforces assignability at the delegator, so a new option read by a flow must be added to both.
- Tests that set private compaction state go through one helper line each (`agent.compaction._lastCompactionTokensAfter`).
- processMessageCore (~820 lines) and the two dependency builders remain on Agent (phase 3).
