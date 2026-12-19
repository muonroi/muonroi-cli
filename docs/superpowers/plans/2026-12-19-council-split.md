# council split, phase 1 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Move the top-level helpers out of the three largest council modules — `src/council/debate.ts` (3859 lines, DB), `src/council/index.ts` (3591, IX) and `src/council/llm.ts` (2524, LL) — into ten modules (~4000 lines), leaving `runDebate`, `runCouncil` and `createCouncilLLM` in place.

**Architecture:** Same pure-move process as `2026-12-19-sprint-runner-split.md` / `-tool-engine-split.md` / `-orchestrator-split.md`. Each region is moved verbatim and re-exported from its old module (`export { … } from "./<module>.js"`), so every importer and every `vi.mock("../debate.js" | "../index.js" | "../llm.js")` keeps working. The three generators/factories are NOT movable by pure moves — that is phase 2, out of scope:
- `runDebate` (DB:892-3040, 82 `yield`s): closures write its locals — `runGroundingVerifyPass` (1005) sets `groundingVerifyRan` (declared 998, written 1019) and `verifiedEvidence` (1000/1089).
- `runCouncil` (IX:994-3513, 83 `yield`s): `let participants` (1078) is reassigned at 1107/1129; `onDegraded` (1061) pushes into the local `degraded` (1057).
- `createCouncilLLM` (LL:928-1808): every returned method closes over `billCouncilCall` (948), itself a closure over the `sessionId`/`stats` parameters.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, coverage-v8 (`bunx vitest run src/council --coverage.enabled --coverage.include='src/council/**'`; at b0d48e76: DB 928/1032 stmts, IX 622/813, LL 479/561).

**Spec:** user-approved P1 rules (2026-12-18): coverage first; characterization tests for uncovered lines in the moving region before the move; each move commit a pure move; no `@ts-nocheck` in extracted modules.

## Global Constraints

- Move commits change no behaviour: verbatim code; only import/export lines change, plus `export` on a moved declaration the old module still uses. Re-exported symbols the old module still calls also get a plain `import` (an `export … from` does not bind locally). Remove imports that become unused. Moved code keeps its original import specifiers (e.g. `./llm.js`, never the new sibling), so existing `vi.mock` paths still intercept it.
- New modules import neither their old module nor `src/ui`/`orchestrator.ts`; no hardcoded model/provider ids; no `@ts-nocheck`.
- Source-text pins must pass unchanged — all stay in `runDebate`: `leader-directive-delivery.test.ts:81-84` (`leaderDirective: leaderDirectiveBlock`, 2 lines: DB:1922/1963), `leader-judging-context.test.ts:147-180` (`yield* evaluateDebate(` ×2, `const priorVerdicts = buildPriorVerdicts(`, `lastCriteriaEvidence = alignCriteriaEvidence(`, `buildLeaderEvidenceBundle({ exchanges: flatExchanges, runningSummary })`, exactly one `.slice(-8).join(` line (DB:2206), `lastCriteriaMet = aligned;` (2408), `OR-accumulation ratchet`/`Rejected.` (2397-2398)), and `sessionless-interaction-log.test.ts:74-83` (no `logInteraction(x ?? "unknown"` in index/llm/debate — moved code must not add one; new files are not scanned, so grep them too).
- Prompt-text sniffing tests (`r1-instruction-preservation.test.ts` + `fixtures/r1-prompts-before.json`, snapshot `verified-evidence-prompts.test.ts.snap`) must pass unchanged: no string literal changes.
- `scripts/.silent-catch-baseline.json:11` (IX allows 3): the three handlers are IX:1875, 3386, 3396 — all inside `runCouncil`, so no move changes the baseline. DB and LL have none.
- Per commit: `bunx tsc --noEmit`, `bunx vitest run src/council src/orchestrator`, `bun run lint:silent-catch`, `bun run lint:reachability --rev HEAD`, `bunx biome check --line-ending=lf` on touched files (`bun run lint` is red at base from the CRLF formatter config; with LF the three files have 5 warnings at base — report only regressions). Full `bunx vitest run`, `bun run test:bun` and the harness suite once at the end. `MUONROI_TEST_WORKERS=4`.
- Purity per move: removed non-import lines of the old module == non-import lines of the new module (ordered and sorted, `export ` prefix normalised); report counts.
- Trailers: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` / `Claude-Session: https://claude.ai/code/session_01DtoU2rm3jWBj4wRhBzfRAE`.

## Review Focus

1. Module state moves only with every reader and writer: `councilStreamedCharsTotal`/`councilLastDeltaAt` (LL:562-575, written only by `noteCouncilStreamDelta`, read by `councilStreamLivenessReader`) and `billedUsageByError` (LL:642, a WeakMap read by `createCouncilLLM`; exported object identity is preserved).
2. `declare global { var __muonroiMockLlm }` (LL:402-405) and `getMockLlm` stay in LL.
3. Private helpers reached only through `runDebate`/`createCouncilLLM` are characterized through those entry points (fake `CouncilLLM` as in `debate-fallback.test.ts`), not by exporting them first.
4. Characterization tests restore globals/env/mocks (`__muonroiAgentRuntime`, `MUONROI_*` env, `Math.random`, `setTimeout` spies) in `finally`/`afterEach`.
5. Tests that `vi.mock("../debate.js")` with a partial factory keep intercepting `index.ts`'s imports (IX keeps importing from `./debate.js`).

---

### Task 1: council-post-debate.ts (IX:377-901 — `PostDebateAction` … `buildNeutralPostCouncilContinuation`)
- [ ] Characterization: 769 degraded card with no concerns (the only untaken arm; 73/73 stmts covered).
- [ ] Pure move; re-export.

### Task 2: council-run-setup.ts (IX:91-375 `withCouncilSignal`, clarify/launch-card helpers, `RunCouncilOptions`; IX:903-992 `collectSpecEdit`)
- [ ] Characterization: 125/127 explicit per-call signal wins for `debate`/`research`.
- [ ] Pure move; re-export.

### Task 3: llm-traced.ts (LL:1810-2524 — `tracedGenerate`, `CouncilCandidateFailure`, `tracedGenerateWithFallback`, `summarizeCandidateFailures`, `tracedAsync`)
- [ ] Characterization: tick-interval 0 paths (1919/2447-2449), telemetry/callback throw logging (2102, 2187), liveness read failure (2395-2399), `summarizeCandidateFailures` status/unknown/empty arms (2352-2355), fallback defaults (2303/2305).
- [ ] Pure move; re-export.

### Task 4: llm-stream.ts (LL:562-926 — stream liveness state, `toCouncilSystemMessages`, `billedUsageByError`, `collectStreamText`, `recordCouncilProviderFailure`, `councilBashFork`, the two `__test*` aliases)
- [ ] Characterization: 579 non-positive delta, 813 arm (via `__testCollectStreamText`).
- [ ] Pure move; re-export.

### Task 5: llm-runtime.ts (LL:66-149 factory + 412-560 timeouts/runtime) and llm-telemetry.ts (LL:150-393)
- [ ] Characterization: 91 unexpected key-load error rethrows; 437 timeout env arms; telemetry 181-188 `truncate`/`emitToolTrace`, 206-228 `capToolResult`, 260, 326 (through `createCouncilLLM` with a mocked `streamText`).
- [ ] Pure moves; re-export.

### Task 6: debate-budget.ts (DB:67-191 — tool budget, round ceilings, `shouldGrantRoundExtension`, `resolveDebateRoundBudget`)
- [ ] Characterization: `/ideal` scope arms 114/119/144/185 (`runInIdealScope`).
- [ ] Pure move; re-export.

### Task 7: debate-conductor.ts (DB:3411-3859 — leader-conductor flags, grounding verify, coverage/escalation, directive/verdict, citation density; imports debate-budget)
- [ ] Characterization: 3565 zero-engagement arm, 3469/3505/3712/3736 arms.
- [ ] Pure move; re-export.

### Task 8: debate-eval.ts (DB:3042-3409 — `evaluateResearchNeed`, `evaluateDebate`, `extractEvalJson`, criteria alignment, `buildPriorVerdicts`; imports debate-conductor)
- [ ] Characterization: 3090-3095 research-need parse fallback, 3188 arrow, 3225/3278/3360/3398 arms.
- [ ] Pure move; re-export.

### Task 9: debate-transcript.ts (DB:192-399 — leader evidence bundle, `makeExcerpt`, `emitCouncilTurnLength`, lock-phrase convergence, `isFailedTurn`)
- [ ] Characterization through `runDebate`: 316-317 emit failure log, 377-380 negation guard, 395/397 failed-turn arms, 277 long excerpt.
- [ ] Pure move; re-export.

### Task 10: debate-calls.ts (DB:400-890 — `openingWithRetry`, `pickDebateFallbackModel`, research web-model pick, `researchWithFallback`, `debateWithRetry`; imports debate-budget)
- [ ] Characterization: opening backoff/empty/throw/total-failure (432-466), fallback-model edge arms (489-505), isolated research throw (687-689), research fallback arms (716-731), tool-breaker streak (815-822), retry-empty (844-848), fallback failure (878-884).
- [ ] Pure move; re-export.

Phase-2 candidates (not pure moves): the three generators above; IX:3516-3591 `pickActionItemsFromOutcome`/`synthesizePlanFromActionItems` (0/31 stmts covered in src/council — only reachable through `runCouncil` with `sprintPlanningMode` and ≥3 action items); `clarifier.ts`, `leader.ts`.

Line numbers are at b0d48e76 and shift after each move: re-locate by symbol name.
