# orchestrator.ts split, phase 1 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Move the ~210 lines of top-level helpers out of `src/orchestrator/orchestrator.ts` (7066 lines, OT) into four modules, and delete the dead legacy council path (`runCouncilRound`/`runCouncilRoundCore`, ~459 lines).

**Architecture:** Same pure-move process as `2026-12-19-sprint-runner-split.md` / `2026-12-19-tool-engine-split.md`. 92% of OT is the `Agent` class (OT:513-7050, 79 fields; dependency builders capture `const self = this` at 4559/5295/6322 and write 18 members; `processMessageCore` 5497-6320 writes `this.session`/`this.modelId`), so methods cannot be pure-moved — that is phase 2 (host interfaces), out of scope.

**Spec:** user-approved P1 rules (2026-12-18) + "follow the recommendation" (2026-12-19) for deleting dead code.

## Global Constraints

- Move commits: verbatim code; only import/export lines change; remove imports that become unused (`createProviderFactory` 43, `createBuiltinTools` 78, `BatchChatCompletionResponse` 155, `BatchFunctionTool` 157 — verify each); `batch-api-stubs.ts` uses `import type { BashTool }`.
- New modules import neither orchestrator.ts nor ui/ nor index.
- `export const __testGenTitle = genTitle;` stays in OT (OT:409-410) with `import { genTitle }` from the new module; `fallbackTitle` re-exported from OT.
- Source-text pins must pass unchanged: compaction-consult.spec.ts:177-185; tests/arch/delegation-preserved.test.ts:16-37.
- `scripts/.silent-catch-baseline.json:68` (OT allows 11): unchanged by moves; the deletion removes 5 catches (OT:5087, 5150, 5207, 5216, 5249) — lower the baseline to the new count in the deletion commit.
- `scripts/.hardcoded-ids-allow.json:20-22` unchanged (OT:6879 stays).
- Per commit: `bunx tsc --noEmit`, `bunx vitest run src/orchestrator`, `bun run lint:silent-catch`, `bun run lint:reachability --rev HEAD`, biome on touched files (`bun run lint` red at base from CRLF config; report only regressions).

## Review Focus

1. Spies on Agent methods (`vi.spyOn(agent, "runTaskRequest"|"processMessage"|"runCouncilV2"|"runDelegation")`) — no Agent method moves, so they must keep working.
2. `tests/harness/modal-focus.spec.ts:63` mentions `agent.runCouncilRound()` in a skip reason string — update the wording in the deletion commit (it would otherwise describe a method that no longer exists); the harness must still pass.
3. Comments that name `runCouncilRound` (council-manager.ts:6/100, use-app-logic.tsx:6471/6612) — update to say it was removed.
4. Batch stubs: 424/430/434 are unreachable (an earlier stub always throws first) — characterization covers what is reachable and says so.

---

### Task 1: agent-provider-factory.ts (OT:305-326 `createProvider`, `isAnyProviderApiBase`) — pure move, fully covered.
### Task 2: session-title.ts (OT:328-407) — characterization via `__testGenTitle` (mock setup at compaction-cache-affinity.test.ts:10-31): 356, 373, 392, 393, 396/397, 400, 402, 406; then pure move.
### Task 3: transient-error.ts (OT:7052-7066 `isTransientError`) — characterization for the non-Error arm (7053) (export it from the new module and test it directly after the move is NOT allowed in the move commit; instead test through the existing caller or add the test in the move's follow-up commit and say so); then pure move.
### Task 4: batch-api-stubs.ts (OT:412-501) — characterization with `new Agent(..., { batchApi: true })` for 414/418 and `createTools` (481) via BatchTurnRunner; then pure move.
### Task 5: delete `runCouncilRound` + `runCouncilRoundCore` (OT:4813-5271). Evidence of deadness: no caller outside OT (only comments and a harness skip string reference it); 0% covered (203 statements). Commit `refactor(orchestrator): delete the dead legacy council round`, lowering the silent-catch baseline, fixing the stale comments/skip string. Remove imports only it used.

Line numbers are OT at 5672902d; re-locate by name after each commit.
