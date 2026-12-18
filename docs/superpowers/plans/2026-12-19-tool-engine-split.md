# tool-engine.ts split, phase 1 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Move the top-level helpers out of `src/orchestrator/tool-engine.ts` (5889 lines) into four modules (~650 lines), leaving `executeToolEngine` in place.

**Architecture:** Pure moves with re-exports from tool-engine.ts, same process as `2026-12-19-sprint-runner-split.md`. `executeToolEngine` (TE:995-5729, 4735 lines) is NOT movable by pure moves: closures write its locals (`prepareStep` → `hysteresisState` 2011/2901/2973 and `compactConsultAskedThisTurn` 2017/2961/2990; `dynamicStopWhen` → `_hardCapHit`/`_noProgressHit` 2293/2300; `onStepStart` → `remainingMainSteps--` 3169; `recordProviderStall` → `stallTriggered` 2448), `continue streamAttempt` at 4083/4170/4242/4345, 78 `yield`s, reassigned destructured args (`runtime` 1204, `stepRouterPhase` 4614, `attemptedOverflowRecovery` 5101/5559). Phase 2 (state object) is out of scope.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, coverage-v8.

**Spec:** user-approved P1 rules (2026-12-18): coverage first; characterization tests before moving uncovered code; pure-move commits; no `@ts-nocheck` in extracted modules.

## Global Constraints

- Move commits change no behaviour: verbatim code; only import/export lines change. Re-exported symbols that TE still uses internally also need a plain `import` (an `export … from` does not bind locally: TE uses them at 1411, 1480, 1634, 1938, 2992, 4533, 4556, 4705). Remove imports that become unused.
- New modules must NOT import `tool-engine.ts` or `message-processor.ts` (an existing runtime cycle TE:901 ↔ message-processor.ts:235 must not grow).
- Stays in TE: `buildTurnToolPipeline` (tool-pipeline-arg-guard.test.ts:294-299 pins its `wrapToolSetWith*(` calls in TE source), `computeEnvelopeChars`, `hasPendingPlanReview`, the three `.catch` loggers, `RESPONSE_TOOL_SPAM_CAP`, `_injectedGuidanceSha`, the TE:901 import.
- Source-text pins (compaction-consult.spec.ts:133-140, compaction-focus.spec.ts:174-178, tests/harness/scope-adherence-tui.spec.ts:142/174, tool-pipeline-arg-guard.test.ts:294-299) must pass unchanged.
- `scripts/.silent-catch-baseline.json:75` (22 for TE) and `scripts/.hardcoded-ids-allow.json:26` must not change.
- Per commit: `bunx tsc --noEmit`, `bunx vitest run src/orchestrator`, `bun run lint:silent-catch`, `bun run lint:reachability --rev HEAD`, biome on touched files (`bun run lint` is red at base from the CRLF config; report only regressions).
- Trailers: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` / `Claude-Session: https://claude.ai/code/session_01DtoU2rm3jWBj4wRhBzfRAE`.

## Review Focus

1. `globalThis.__muonroiSafetyApproved` is read in the moved `rewriteSafetyApprovedToolResults` (650) and written in TE (3645-3651): the key must stay byte-identical.
2. Type-only moves must stay `import type`/`export type` so no runtime edge appears.
3. Every symbol imported from `./tool-engine` by tests or message-processor stays importable.
4. A second diverged copy of `MessageProcessorDeps` exists at message-processor.ts:682 and an identical `rewriteSafetyApprovedToolResults` at :844 — do not touch them in this plan (follow-up).
5. Characterization tests that set globals restore them in `finally`/`afterEach`.

---

### Task 1: tool-engine-deps.ts (types: TE:447-597 `MessageProcessorDeps`… and 988-993 `ToolEngineArgs`)
- [ ] Pure move (type-only imports/exports). No characterization needed (types).

### Task 2: tool-engine-turn-setup.ts (TE:332-361 `resolveTurnMaxOutputTokens`, 882-899 `SimpleMutex`, 903-986 `stripWriteTools`/`selectRawToolSet`)
- [ ] Pure move. Fully covered (0 uncovered statements).

### Task 3: tool-engine-council.ts (TE:675-840 `runWorkflowReviewCouncil`, `runConveneCouncil`, `spliceConveneToolResult`; imports types from tool-engine-deps)
- [ ] Characterization (extend `src/orchestrator/__tests__/council-cost-callers.test.ts` or a new file): 742 empty-synthesis log, branches 721 `degraded ?? []`, 738 `lastSynthesis ?? ""`, 739, 744 content-hint ternary, 751 cost spread, 804 fallback `reason`.
- [ ] Pure move.

### Task 4: tool-engine-history.ts (TE:640-673 `rewriteSafetyApprovedToolResults`; 5731-5889 `coalesceReadOnlyMessages`, `getToolCalls`, `mergeAssistantMessages`, `mergeToolMessages`)
- [ ] Characterization: approved-map path 651-671 (set/restore `globalThis.__muonroiSafetyApproved`); coalesce: empty input 5732, no user message 5767, consecutive assistants 5780, orphan tool 5788, non-tool between assistant and tool 5791-5795, assistant without tool calls 5808/5820-5822, `getToolCalls` with/without `toolCalls` array 5849/5853, string content 5859-5866, `toolCalls` merge 5876.
- [ ] Pure move.

Line numbers are TE at 1f49c053 and shift after each move: re-locate by symbol name.
