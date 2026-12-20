# subagent-compactor.ts split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `src/orchestrator/subagent-compactor.ts` (SC, 1448 lines at develop 78903ae3) BY
RESPONSIBILITY so every module has ONE job. SC is the in-loop (`prepareStep`) compactor shared by the
sub-agent (B3) and top-level (B4) loops; it also grew seven unrelated jobs (keep-verbatim policy, the
elided-args marker contract, reasoning replay, history measurement/slicing, O3 hysteresis, Anthropic
cache breakpoints). After the split SC keeps the compaction PASS (`compactSubAgentMessages`) and its
ceiling-pressure escalation (`fitSubAgentMessagesToCeiling`), plus one re-export block. Behaviour-
preserving moves only: bugs found are recorded below, NOT fixed.

**Architecture:** pure functions, no state, no host. Every moved item moves verbatim into a
same-directory module; modules import each other directly (leaf → pass), none imports SC, so there is
no import cycle. SC re-exports every moved public name so the 27 import sites keep their specifier —
that matters for `tool-engine-sticky-annotations.test.ts` (`vi.mock("../subagent-compactor.js")`
spreads the actual module and wraps `compactSubAgentMessages` / `estimateCompactionPressure`; the
consumer `tool-engine-step-compaction.ts` imports both from SC, so the wrap still intercepts) and for
`scripts/bench/b4-budget-sim.ts` (`await import(".../subagent-compactor.js")`, members read off the
namespace, not type-checked).

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, coverage-v8.

## Responsibilities found in SC (78903ae3) and where each goes

| Module | Charter (one job) | From SC |
|---|---|---|
| `subagent-compactor.ts` | Run the in-loop compaction pass over a message array, and escalate it under the hard input ceiling. | header 1-49, 756-947 (minus nothing) |
| `subagent-compactor-gate.ts` | Decide whether a pass compacts and how much it keeps: options, their resolution, the G1/G2 threshold + keep window, the O2 tail budget, the C3 pressure estimate. | 55-174, 176-178, 180-186, 227-239, 310-419, 709-754 |
| `subagent-compactor-keep.ts` | Decide which older tool results stay verbatim: high-value tools/content and the agent's focus terms. | 188-225, 241-308 |
| `subagent-compactor-stub.ts` | Rewrite an older tool-result message into its stub or receipt, recognise stubs, and report which results lost content. | 449-465, 488-536 (minus nothing), 538-703, 949-973 |
| `subagent-compactor-args.ts` | Elide large tool-call arguments in older assistant turns and recognise the elided-args marker wherever it appears. | 995-1259 |
| `subagent-compactor-reasoning.ts` | Strip reasoning parts that carry no provider replay metadata. | 975-993 |
| `subagent-compactor-history.ts` | Measure message content and find history boundaries: char cost, keep-from index, turn-safe slice. | 421-447, 467-486, 705-707, 1395-1448 |
| `compaction-hysteresis.ts` | Hold the frozen compacted prefix between compactions within one turn (O3). | 1261-1320 |
| `anthropic-prompt-caching.ts` | Place the Anthropic prompt-cache breakpoint on the last parts-capable message. | 1322-1393 |

Every top-level item of SC is in exactly one row. Exported names keep their names; non-exported
helpers that are now called across a module boundary get `export` (declared substitution):
`resolveOpts`, `ResolvedOpts`, `computeDynamicParams`, `shrinkKeepLastToTailBudget` (gate);
`messageChars`, `findKeepFromIndex` (history); `isToolResultMessage`, `isStubbedToolResult`,
`rewriteOlderToolMessage`, `reportElidedToolResults` (stub); `stripAssistantToolCallArgs` (args);
`stripAssistantReasoning` (reasoning). Non-exported helpers used only inside their new module stay
private (`TAIL_BUDGET_MIN_KEEP`, `FOCUS_TERM_MIN_CHARS`, `DEFAULT_*`, `extractOutputPreview`,
`ToolResultPartLike`, `STUB_RE`, `collectLiveToolResultIds`, `generateShortSummary`, `ELIDED_*`,
`carriesElidedNote`).

Dependency order (leaves first): history, keep, reasoning, args, hysteresis, caching have no
in-family imports; stub imports keep; gate imports keep + history; SC imports all.

## Decisions

1. **Re-export, do not rewire.** SC ends with one `export { … } from "./<module>.js"` block per module
   for the moved public API. No importer changes. Rewiring production importers to the owning module
   is a follow-up (it is mechanical, but each moved `vi.mock` reach must be re-proved).
2. **`fitSubAgentMessagesToCeiling` stays in SC.** It is the pass run at three stronger option levels;
   moving it out would make it import `compactSubAgentMessages` from SC (cycle through the re-export)
   or from a third module, and the sticky-annotations mock would then intercept its internal calls
   where today it does not.
3. **`estimateCompactionPressure` moves to the gate.** It mirrors the gate chain (resolveOpts →
   computeDynamicParams → slice → tail budget → keep index) and performs no rewrite. Consumers still
   import it from SC (re-export), so the sticky mock still wraps it.
4. **Silent-catch baseline:** SC's 2 entries (extractOutputPreview 462, generateShortSummary 582) move
   to `subagent-compactor-stub.ts`; `bun scripts/check-silent-catch.ts --update-baseline` (total
   unchanged, never `--force`).
5. **Comment/doc line references** to `subagent-compactor.ts:<line>` in other files
   (no-progress-elided-marker.test.ts:25, scripts/bench/b4-budget-sim.ts:88/339, docs) are left as
   historical; the final docs commit updates REPO_DEEP_MAP only.

## Declared substitutions (the only non-moved lines)

Module headers, `import` lines, the SC re-export blocks, `export` added on a moved declaration listed
above. Nothing else: no renames, no string-literal changes, no reordering inside a moved block.

## Global constraints

- Golden first (commit 2), never edited afterwards. Every area has ≥ 1 killed mutation.
- Per commit: `bunx tsc --noEmit`; gate tests (below, `MUONROI_TEST_WORKERS=2`); `lint:silent-catch`;
  `lint:hardcoded-ids`; `lint:reachability --rev HEAD` after committing; biome on touched files; the
  dimmed-zebra diff with moved / non-moved `+/-` counts in the commit body.
- Gate tests: subagent-compactor-golden, subagent-compactor(.spec, -elision.spec), compaction-focus,
  subagent-ceiling-fit, anthropic-prompt-caching, dedup-compaction-interaction, delegation-compaction,
  task-context, working-context, no-progress-paraphrased, no-progress-elided, sub-agent-cap,
  compaction-evidence-retention, native-ee-context, compaction-caps, compaction-consult,
  tool-engine-sticky (18 files, 217 tests green at 78903ae3).
- End: full `MUONROI_TEST_WORKERS=2 bunx vitest run` (0 failed), `bun run test:bun`,
  `bun run lint:silent-catch`. Harness specs that import SC (anti-mu-compaction, cost-leak-b3,
  cost-leak-b4, prove-compaction-bug) with `MUONROI_HARNESS_WORKERS=1`.
- New modules: one-job header, functions ≤ 300 lines, import neither orchestrator.ts nor ui/.

## Coverage at 78903ae3 (measured, before the golden)

`MUONROI_TEST_WORKERS=2 bunx vitest run <gate tests> --coverage.enabled
--coverage.include=src/orchestrator/subagent-compactor.ts`: 18 files / 217 tests green. SC statements
88.08% (392/445), branches 84.31% (328/389), functions 97.61% (41/42), lines 92.3% (336/364).

Uncovered statement lines: 284 (respond_ keep) 290 (plan-text keep) 306 416 (G2 halving) 425 455-463
(output preview shapes) 491-496 528 530 549 551 564 568-581 (file / grep short summaries) 607 609 617
621 (large native EE receipt + its persist failure) 686 (persist failure log) 706 (buildSlimContext)
742 805 969 (onElide throw) 979 988 1143 1229 1353 1363 1377-1387 (cache breakpoint on array content)
1402 1413 1442. Function never called: `buildSlimContext`.

Golden-only coverage of SC (commit 2): statements 97.3% (433/445), branches 92.8% (361/389),
functions 100%, lines 99.45%. Still uncovered — all unreachable from the public API: 306 (second
explicit-keep check after the first), 425 (content neither string nor array), 463 (JSON.stringify
throw — `messageChars` stringifies the same output first and would throw before), 492 (tool content
neither string nor array), 528 / 607 / 988 / 1229 (guards re-checking what the only caller already
checked), 551 (result part without toolCallId), 1253 (no-inflation guard, documented as never firing),
1363 / 1442 (defensive returns after a guard that already returned).

## Golden (`src/orchestrator/__tests__/subagent-compactor-golden.test.ts` + `.snap`)

Byte-exact: every produced message array is recorded as JSON with strings over 160 chars replaced by
head + length + sha256 prefix, plus the identity bit (`out === input`) and the ordered trace of
`persistArtifact`, `onElide`, `logger.file`, `console.error`. Scenarios: below threshold (identity);
keepLast ≥ tool turns (B1); keep window at index 0 (identity); the mixed history (every elision rule:
file/grep/plain summaries, size gate at 200, high-value tools/content, respond_, delegation_read
short/long receipt, APPROVED PLAN, mcp_muonroi-docs, explicit keep ids, focus by preview and by tool
name, native EE receipt short/long, context_load task/working/too long, json / error-text / number
outputs, already-stubbed message, args elision incl. string input, existing marker, id > 256, reasoning
replay strip, second user, string assistant) with focus + keep ids + persist + onElide; same history
with label / preview chars / no persist; persist throwing everywhere + onElide throwing; forceElide +
stripTailReasoning true; stripTailReasoning "all"; > 30 messages slice; tail budget exact fit and floor;
context window fill 0.9 / 0.82 / 0.7 / 0.3; odd output shapes with keepLast 0; envelope chars;
second-pass idempotency; `estimateCompactionPressure` (8 inputs); `fitSubAgentMessagesToCeiling`
levels 0-3 + not fitted; `applyCompactionHysteresis` (7 steps); `applyAnthropicPromptCaching`
(6 cases); constants; focus terms; `isHighValueToolResult` table; compacted-output / marker
predicates; replay metadata; history measurement + slicing.

Mutation checks (on the unsplit SC, restored after each): 20 mutations over every area (keep 2,
stub 4, args 2, reasoning 1, history 3, gate 5, pass 1, ceiling 1, hysteresis 1, caching 1) — 19
killed, 1 equivalent (`firstUserSeen`, see B3).

## Tasks

- [x] 1. docs: this plan.
- [x] 2. test: golden + mutation checks.
- [x] 3. `anthropic-prompt-caching.ts`.
- [x] 4. `compaction-hysteresis.ts`.
- [x] 5. `subagent-compactor-history.ts`.
- [x] 6. `subagent-compactor-keep.ts`.
- [x] 7. `subagent-compactor-reasoning.ts`.
- [x] 8. `subagent-compactor-args.ts`.
- [x] 9. `subagent-compactor-stub.ts` (+ silent-catch baseline).
- [x] 10. `subagent-compactor-gate.ts`.
- [ ] 11. docs: SC header, REPO_DEEP_MAP, this plan's outcome; full suite, test:bun, harness subset.

## Bugs (recorded, NOT fixed)

- **B1** `findKeepFromIndex` (SC:479) returns `messages.length` when there are no more tool turns than
  `keepLastTurns`; its doc comment (SC:470) says it "Returns 0 … nothing is compacted". The pass then
  treats EVERY message as older and stubs every tool result — the opposite of the comment, and of the
  `keepFrom <= 0` no-op at SC:805, which is reachable only when the keep anchor is message 0/1.
  Pinned by golden "threshold exceeded with no more tool turns than keepLast stubs every result".
  (`estimateCompactionPressure` reports `wouldCompact: true` for the same input, consistently.)
- **B2** `buildSlimContext` (SC:705) is exported and called by nothing (dead).
- **B3** `firstUserSeen` (SC:812/837) is behaviourally inert: a later user message falls through to the
  final `out.push(msg)` unchanged anyway (the mutation that drops the flag is equivalent).
- **B4** `isHighValueToolResult` checks the explicit keep set twice (SC:279 and SC:306); the second is
  unreachable.
- **B5** `generateShortSummary`'s `try { … } catch { // fallback }` (SC:575-584) wraps code that cannot
  throw (string split/includes) and swallows silently; it is a baseline silent catch.
- **B6** Stale doc line references: header of `CompactionPressure`'s doc mentions mirroring the gate,
  `CONTEXT-CONTROL-LAYERS.md` cites `subagent-compactor.ts:469`, `b4-budget-sim.ts` cites 238 / 795-876,
  `no-progress-elided-marker.test.ts:25` cites 928 — all predate this split.

## Review Focus

1. Every moved block byte-identical (dimmed-zebra) — the stub and marker strings are what the
   provider cache keys on.
2. `vi.mock` reach: `tool-engine-sticky-annotations` still wraps the two SC exports;
   `native-ee-context` is imported by the stub module with the same specifier the golden mocks.
3. No cycle: no new module imports SC.
4. SC re-exports every previously exported name (tsc catches importers; the bench script does not).

Line numbers are SC at 78903ae3; re-locate by symbol after each move.

## Outcome (2026-12-20)

Commits on `refactor/subagent-compactor-split` (base develop 78903ae3, not pushed).
subagent-compactor.ts 1448 -> 300 lines; largest function unchanged (`compactSubAgentMessages` 113 lines,
`rewriteOlderToolMessage` 113 lines, now in -stub). Every module ≤ 324 lines.

| Commit | Module | Lines | dimmed-zebra moved / non-moved (+/-) |
|---|---|---|---|
| c04b12bd | plan | — | — |
| 2e491bab | subagent-compactor-golden.test.ts + .snap | 25 tests | 19/20 mutations killed, 1 equivalent |
| c3ee86ed | anthropic-prompt-caching.ts | 83 | 72/72 ; 13/1 |
| 857373ef | compaction-hysteresis.ts | 71 | 60/60 ; 16/1 |
| 94c98f12 | subagent-compactor-history.ts | 119 | 105/106 ; 21/2 |
| b3340495 | subagent-compactor-keep.ts | 117 | 107/107 ; 24/1 |
| 653d0f1d | subagent-compactor-reasoning.ts | 30 | 18/18 ; 14/2 |
| 56798583 | subagent-compactor-args.ts | 277 | 265/265 ; 19/1 |
| 47aa3fc7 | subagent-compactor-stub.ts (+ silent-catch baseline entry renamed) | 275 | 258/259 ; 25/10 |
| c66acc8a | subagent-compactor-gate.ts | 324 | 307/307 ; 33/4 |

Every non-moved line is a module header, an import, a re-export, an `export` keyword added on a moved
declaration, or a blank line (listed per commit message). Per commit: tsc 0 errors; 19 files / 242
tests green (the 18 gate files + golden 25/25, never edited); lint:silent-catch 477 = baseline;
hardcoded-ids OK; reachability no unreachable new exports; biome clean on touched files (2 moved
noExplicitAny warnings in anthropic-prompt-caching.ts).

Deviation: none from the move map. The full-suite / test:bun / harness evidence is recorded in the
compaction-module-split plan's outcome (both series share the end gate).
