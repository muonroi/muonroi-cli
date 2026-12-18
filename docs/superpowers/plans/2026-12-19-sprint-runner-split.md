# sprint-runner.ts split, phase 1 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Move the ~1900 lines of top-level helpers out of `src/product-loop/sprint-runner.ts` (4626 lines) into five cohesive modules, leaving `runSprint` and its local state in place (~2750 lines).

**Architecture:** Pure moves. Each module is extracted verbatim and re-exported from `sprint-runner.ts` with `export { … } from "./<module>.js"` (the pattern already at sprint-runner.ts:93-99), so every existing import keeps working. Splitting `runSprint` itself (SR:1892-4376, one generator whose closures write its locals, e.g. `goalGateBaseCommit` declared 2858, assigned 3330) is NOT a pure move and is out of scope (phase 2).

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, `@vitest/coverage-v8` (`bun run test:coverage`).

**Spec:** user-approved P1 rules (2026-12-18): coverage first; characterization tests for uncovered branches before moving code; each move commit is a pure move; extracted modules carry no `@ts-nocheck`. Seam analysis with file:line evidence: session analysis of 2026-12-19 (summarised below).

## Global Constraints

- A move commit changes no behaviour: code is moved verbatim; only import/export lines change. No renames, no reformatting beyond what biome forces.
- Characterization tests land in their own commit BEFORE the move, and must pass on the pre-move code.
- New modules: no `@ts-nocheck`, no hardcoded model/provider ids, no import of `sprint-runner.ts` (no cycles).
- Source-text pins: `isolated-impl-cancellation.test.ts:187-193` and `isolated-impl-idle-deadline.test.ts:326-332` read the `runSprint` call-site text in sprint-runner.ts — `runSprint` stays, so they must keep passing unchanged.
- `scripts/.silent-catch-baseline.json:106` (15 for sprint-runner.ts): all 15 handlers are inside `runSprint`, so the baseline must not change.
- Per commit: `bunx tsc --noEmit`, `bunx vitest run src/product-loop` (full suite before push), `bun run lint`, `bun run lint:silent-catch`, `bun run lint:reachability --rev HEAD` (if present in package.json).
- Commit trailers: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01DtoU2rm3jWBj4wRhBzfRAE`.

## Review Focus

1. A moved function that reads module-level state of sprint-runner (`_cb2RetryUsed`, SR:124) — must stay in SR.
2. Tests that `vi.mock` a dependency by path keep working (mocks are by module path, not by importer) — confirm per task by running the affected test files.
3. Type-only vs value imports: a moved type must not turn into a runtime import cycle.
4. `export *`/re-export lists must cover every symbol tests import from `../sprint-runner`.
5. Dynamic imports inside moved code keep their relative specifiers valid from the new file location.

---

### Task 1: sprint-product-llm.ts (region J, SR:4503-4627: `detectRoleFromSystem`, `createProductLlm`)
- [ ] Characterization tests for uncovered lines: customer/moderator roles (4516-4519), onUsage-captured paths (4570-4578), `research` usage (4600-4605), `debate` (4623). Commit `test(product-loop): characterize createProductLlm before the move`.
- [ ] Pure move into `src/product-loop/sprint-product-llm.ts`; re-export from SR. Commit `refactor(product-loop): move createProductLlm out of sprint-runner`.

### Task 2: sprint-plan-support.ts (regions F+G, SR:1587-1890)
- [ ] Characterization: read error path (1607-1608), deferral error path (1684-1685), cap `break` (1724), non-Error value (1826), task with no verdict (1875), evidence fallback (1884).
- [ ] Pure move; re-export.

### Task 3: sprint-impl-stage.ts (region E, SR:916-1547)
- [ ] Characterization: isolated idle env override (973-974), idle timer cleanup (1127), non-Error log value (1225), idle message without `idleMs` (1288), unbounded path (1413-1420), late rejection / `deadlineFired` rethrow (1429-1442), double-fire and after-settle guards (1455, 1491).
- [ ] Pure move; re-export.

### Task 4: sprint-verify-budget.ts (region B SR:185-521 + `envPositiveInt` SR:126-131, exported)
- [ ] Characterization: multiplier env override (234-235), floor/ceiling message cases (448-459), no-observation branch (468-469), `lastDetail ??` fallback (477), no-flowDir early return (503), `resolveVerifyBudget` error path (515-516), `envPositiveInt` invalid values (128-129).
- [ ] Pure move; re-export.

### Task 5: sprint-verify-stage.ts (regions C SR:522-911 + I SR:4378-4501; imports sprint-verify-budget)
- [ ] Characterization: `MUONROI_DEBUG_VERIFY` (590), human-pause re-arm in total mode (682, 696-700), throw path + timer cleanup (754/758), salvage of `work-threw` (849-859), salvage error path (872-880), "rejected" wording (907-908), `buildVerifyAgent` `getCwd`/`get/setSandboxSettings` (4389-4392), no-`processMessageFn` path (4423-4424).
- [ ] Pure move; re-export.

Line numbers are from sprint-runner.ts at 2a861175 and shift after each move: re-locate by symbol name.
