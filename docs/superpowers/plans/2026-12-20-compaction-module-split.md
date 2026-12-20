# compaction.ts split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `src/orchestrator/compaction.ts` (CT, 1313 lines at develop 78903ae3) BY RESPONSIBILITY so
every module has ONE job. CT is the primitives library under the compaction runner (already split, see
`2026-12-20-compaction-runner-split.md`): it holds nine jobs — the proposer call, token estimates and the
trigger, the cut point, the summarizer's transcript text, the summary message format, the checkpoint
ledger reconciliation, the mechanical stub, the summarizer call with its prompts / budgets / rejection,
and the usage accounting of summary calls. After the split CT keeps the cut point
(`findCutPoint` / `prepareCompaction` / `relaxCompactionSettings` + the summarize-slice dedup) and one
re-export block. Behaviour-preserving moves only; bugs are recorded, NOT fixed.

**Architecture:** pure functions + two async model calls, no state except the billed-usage WeakMap. Every
moved item moves verbatim into a same-directory module; new modules import each other directly and
NEVER import `./compaction` (no cycle, and no new reach for the mocks below). CT re-exports every moved
public name, so its ~45 import sites keep their specifier. That is load-bearing:

- 8 test files `vi.mock("../compaction.js", importOriginal)` and override `proposeCompaction` and/or
  `generateCompactionSummary` (compact-summary-failure, compaction-cache-usage,
  compaction-delegation-ledger, compaction-empty-summary, compaction-runner-golden,
  compaction-shrink-reload, conversation-alignment-compaction, working-context-compaction). Their
  consumers (compaction-runner.ts, compaction-summarizer.ts) import both from `./compaction`, so the
  overrides keep intercepting through the re-export.
- `src/flow/compaction/__tests__/compress.test.ts` replaces the whole module with a factory
  (`serializeConversation`, `DEFAULT_RESERVE_TOKENS`, …); compress.ts imports from CT.
- `consult-parent.ts` reads `serializeConversation` off `await import("./compaction.js")`.

The runner modules (compaction-runner / -settings / -preparation / -summarizer / -rebuild / -notices /
-working-set / -budget) are NOT touched: their jobs are the runner's steps; the new modules are the
primitives those steps call. No new module duplicates a runner module's job:
`compaction-summarizer.ts` (runner) = the compact → main → mechanical CHAIN and its billing rows;
`compaction-summary-call.ts` (new) = ONE summarizer model's call. `compaction-preparation.ts` (runner)
= protection / scrub / ledger around the cut; CT keeps the cut itself.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, coverage-v8.

## Responsibilities found in CT (78903ae3) and where each goes

| Module | Charter (one job) | From CT |
|---|---|---|
| `compaction.ts` | Split a conversation into summarized / turn-prefix / kept slices at the token cut point (dedup of repeated tool results in the summarized slices, retry relaxation). | 217-233, 332, 508-547, 730-826 |
| `compaction-proposer.ts` | Ask the proposer model whether and what to compact, bounded by a per-attempt deadline and one retry. | 23-210 |
| `compaction-trigger.ts` | Estimate conversation tokens and decide whether a compaction is due (window trigger, thrash guard, the default settings). | 212-215, 334-336, 692-728 |
| `compaction-transcript-text.ts` | Render messages as the text summarizer and proposer read (per-role extraction, tool-result stringify + head/tail truncation). | 331, 351, 455-506, 549-601, 674-690, 828-880 |
| `compaction-summary-message.ts` | The checkpoint summary message format: create it, recognise it, read its text. | 352, 603-621 |
| `compaction-checkpoint-ledger.ts` | Keep host-authoritative facts authoritative in a checkpoint: the ledger header + status reconciliation, and the verbatim original request. | 235-329 |
| `compaction-mechanical-stub.ts` | Build the deterministic no-LLM checkpoint used when every summarizer failed. | 623-672 |
| `compaction-input-budget.ts` | Bound a compaction model's input to its own window (fit check, head/tail cap). | 1149-1189 |
| `compaction-summary-usage.ts` | Account the tokens summary calls were billed, including failed attempts. | 882-889, 968-1030, 1205-1219 |
| `compaction-summary-prompts.ts` | The summarizer's system prompt and its three instruction prompts. | 354-453 |
| `compaction-summary-call.ts` | Produce a checkpoint summary with one summarizer model: output budget, the one wider retry, rejection of unusable output, split-turn halves, ledger checkpoint. | 337-350, 891-966, 1032-1147, 1191-1203, 1221-1313 |

Every top-level item of CT is in exactly one row (CT imports are distributed to the modules that use
them). Exported names keep their names; helpers now called across a module boundary get `export`
(declared substitution): `isRecord`, `getTextParts`, `stringifyForSummary`, `extractAssistantText`,
`extractToolCallText` (transcript text); `attachBilledCompactionUsage`, `readUsage`, `emptyUsage`,
`addUsage` (usage); the four prompt constants (prompts); `TOOL_RESULT_MAX_CHARS` stays private to the
transcript module, `MIN_KEPT_TOKENS_ON_RETRY` / `DEDUP_MIN_CHARS` / `hashString` /
`dedupToolResultsWithState` / `isValidCutPoint` / `findTurnStartIndex` stay private in CT.

Dependency order (leaves first): summary-message, prompts, input-budget, usage, trigger; transcript
text imports summary-message; checkpoint-ledger imports transcript text (`extractUserContent`);
mechanical-stub imports nothing but the `PreparedCompaction` type from CT (type-only, erased);
proposer imports transcript text + input-budget; summary-call imports prompts, usage, input-budget,
transcript text, checkpoint-ledger. CT imports trigger + transcript text + summary-message.

## Decisions

1. **Re-export, do not rewire** (same as the subagent-compactor split): CT ends its imports with one
   `export { … } from` block per module. No importer changes, so every mock above keeps its reach.
2. **Type-only imports from CT are allowed** (`PreparedCompaction`, `CompactionSettings`): erased at
   runtime, so no cycle; `compaction-proposal.ts` already does this for `CompactionProposal`.
3. **`CompactionSettings` moves with the trigger** (its defaults live there); `PreparedCompaction`,
   `CutPointResult` stay in CT with the cut point; `CheckpointLedger` moves with the ledger.
4. **Silent catches:** CT has 0 baseline entries; the moved catches all log (stringifyForSummary logs at
   debug, summarizeConversation rethrows). `lint:silent-catch` must stay at its total.
5. **Comment line references** to `compaction.ts:<line>` elsewhere stay as history (bug B6).

## Declared substitutions (the only non-moved lines)

Module headers, `import` lines, the CT re-export blocks, `export` added on a moved declaration listed
above. Nothing else.

## Global constraints

- Golden first (commit 2), never edited afterwards. Every area has ≥ 1 killed mutation.
- Per commit: `bunx tsc --noEmit`; gate tests (`MUONROI_TEST_WORKERS=2`): `compaction compact-
  conversation-alignment-compaction dedup-compaction-interaction post-turn-compact-characterization
  message-processor-characterization batch-turn-runner turn-runner-deps-closures cost-log
  flow-metrics-aggregate compress extract-session resume-delegation-ledger sub-session-delegation
  prompt-breakdown`; `lint:silent-catch`; `lint:hardcoded-ids`; `lint:reachability --rev HEAD`; biome;
  dimmed-zebra moved / non-moved counts in the commit body.
- End: full `MUONROI_TEST_WORKERS=2 bunx vitest run` (0 failed), `bun run test:bun`, `lint:silent-catch`.
- New modules: one-job header, functions ≤ 300 lines, import neither orchestrator.ts nor ui/, never
  `./compaction` at runtime.

## Coverage at 78903ae3 (measured, before the golden)

`MUONROI_TEST_WORKERS=1 bunx vitest run <gate tests> --exclude "**/compaction-module-golden.test.ts"
--coverage.enabled --coverage.include=src/orchestrator/compaction.ts`: 49 files / 472 tests green. CT
statements 85.82% (442/515), branches 73.63% (296/402), functions 96.92% (63/65), lines 88.38%.

Uncovered statement lines: 101/106 (proposer skipped: transcript exceeds the proposer window), 269
(reconcile with no ledger), 283-290 / 300 (fences and "Historical status" in reconcile), 461 465 477 478
(getTextParts edge parts, legacy `reasoning` field), 491/494 (unserializable tool output), 528 530 (dedup
edge parts), 551-566 (extractUserContent non-string / image / file parts), 593-600 + 675-688 (dead, B2),
638-648 (mechanical stub's touched-file scan), 740 752 (cut point with no user / no cut point), 785
(only a summary message), 802 (unreachable, B3), 857-867 (serializer tool edge parts, string tool
content), 981 (billed usage on a non-object error), 1135/1136 (provider throw on the wider retry), 1217
(cache-write sum in addUsage), 1299 (split turn with one empty half). Functions never called:
`messageToString`, `extractToolResultText`.

## Golden (`src/orchestrator/__tests__/compaction-module-golden.test.ts` + `.snap`)

Byte-exact (strings over 160 chars as head + length + sha256): `generateTextStreamed` is faked and
records every request field (model, system, prompt, temperature, maxOutputTokens, providerOptions,
maxRetries, signal); logger (file/warn/debug/info/error) and `markProposerStalled` are observed; stack
frames are pinned as present only. Scenarios: token estimates + trigger + thrash + constants +
relaxation; findCutPoint (no cut point, user cut, split turn, no user before the cut); prepareCompaction
(split turn with dedup across history and prefix, user boundary, previous summary, only-summary null,
keep-everything null, small dup, odd tool parts); serializeConversation over every branch + an
unserializable output; extractUserContent + summary message create / recognise / read; original-request
retention; reconcileCheckpointSummary (no ledger, working set, delegation only, fences, preserved block,
trimming twice); mechanical stub; meta max tokens + wider budget + input budget + cap; rejection +
billed usage; proposeCompaction × 11 (valid, rejected, empty, length, deadline retry, double stall,
failure, env deadline, mid-attempt abort, pre-aborted, oversized transcript); generateCompactionSummary
× 20 (plain, update + focus, meta with step cache usage, small reserve, usage not a record, meta and
plain on a non-reasoning model, wider retry ok / rejected / provider throw, ledger checkpoint retry,
first rejection at the ceiling, empty stop, provider throw, split halves with cache, split with a raw
string failure, empty history half with / without prior summary, one half rejected, ledger checkpoint).

Golden-only coverage of CT: statements 96.5% (497/515), branches 90.04%, functions 63/65. Uncovered:
`messageToString` + `extractToolResultText` (dead, B2), 528 (dedup of a non-record part in the
summarized slice), 802 (`keptMessages.length === 0`, unreachable: the cut index is always < length).

Mutation checks (unsplit CT, restored after each): 29 mutations over every area (proposer 4, ledger 3,
original request 1, transcript text 3, summary message 1, stub 1, trigger 2, cut 3, summary call 6,
usage 2, rejection 1, input budget 2) — 29 killed (meta-reserve needed the non-reasoning-model
scenario: a reasoning model widens every budget to its ceiling, which hid it).

## Tasks

- [x] 1. docs: this plan.
- [x] 2. test: golden + mutation checks.
- [x] 3. `compaction-summary-message.ts`.
- [x] 4. `compaction-transcript-text.ts`.
- [x] 5. `compaction-trigger.ts`.
- [x] 6. `compaction-checkpoint-ledger.ts`.
- [x] 7. `compaction-mechanical-stub.ts`.
- [x] 8. `compaction-input-budget.ts`.
- [x] 9. `compaction-proposer.ts`.
- [x] 10. `compaction-summary-usage.ts`.
- [x] 11. `compaction-summary-prompts.ts`.
- [x] 12. `compaction-summary-call.ts`.
- [x] 13. docs: CT header, REPO_DEEP_MAP, this plan's outcome; full suite, test:bun.

## Bugs (recorded, NOT fixed)

- **B1** `TOOL_RESULT_MAX_CHARS_CONFIGURABLE` (CT:351) is exported and read by nothing; the name claims a
  configurability that does not exist (the real cap is the private `TOOL_RESULT_MAX_CHARS`, CT:331).
- **B2** `messageToString` (CT:674) is dead; `extractToolResultText` (CT:592) is reachable only from it.
- **B3** `prepareCompaction`'s `keptMessages.length === 0` guard (CT:801) is unreachable: `findCutPoint`
  returns an index of an existing message or `startIndex` < `messages.length` (checked at CT:784).
- **B4** The proposer's final `return null` (CT:209) is unreachable (its own comment says so).
- **B5** A rejected summary on a REASONING model never gets the wider retry when
  `resolveMaxOutputTokensParam` already widened the first call to the model's ceiling
  (`widerSummaryBudget` returns null at the ceiling). With a `visibleLimit` (ledger checkpoint) the
  retry is clamped to `visibleLimit + 1024`; a reasoning model's widened first call is clamped to the
  same value, so its retry is skipped as well (by reading; the golden pins the non-reasoning case:
  first call 3000, retry 4024). Pinned: deepseek-v4-flash rejected at 8000 = one call, no retry.
  Behaviour, not necessarily a defect — recorded for review.
- **B6** Stale comment line references to `compaction.ts:<n>` in other files (e.g.
  compaction-proposer-malformed-json.test.ts:2 "compaction.ts:52", main-handoff-stream.test.ts:93
  "compaction.ts:112") — predate this split.

## Review Focus

1. Every moved block byte-identical (dimmed-zebra) — the prompts and the checkpoint text are what the
   summarizer and the next turn's model read.
2. Mock reach: the 8 `vi.mock("../compaction.js")` overrides still intercept (their tests are in the
   per-commit gate); compress.test.ts's factory still satisfies compress.ts.
3. No module imports `./compaction` at runtime (type-only allowed).
4. `billedUsageByError` stays ONE WeakMap (moved once, to the usage module) — attach and read must
   share it.
5. Microtask order: summarizeConversation's `await attempt()` and the split-turn `Promise.allSettled`
   are moved whole; no new `await` boundary is introduced.

Line numbers are CT at 78903ae3; re-locate by symbol after each move.

## Outcome (2026-12-20)

Commits on `refactor/subagent-compactor-split` after the subagent-compactor series (base develop
78903ae3, not pushed). compaction.ts 1313 -> 229 lines (17 of them the new header); largest functions
unchanged and moved whole: `proposeCompaction` 128 lines (-proposer), `summarizeConversation` 116 and
`generateCompactionSummary` 93 (-summary-call). Every module ≤ 355 lines.

| Commit | Module | Lines | dimmed-zebra moved / non-moved (+/-) |
|---|---|---|---|
| 164e3691 | plan | — | — |
| 19eae2a5 | compaction-module-golden.test.ts + .snap | 15 tests | 29/29 mutations killed |
| 284e7227 | compaction-summary-message.ts | 32 | 20/20 ; 20/1 |
| 10e59a89 | compaction-transcript-text.ts | 197 | 180/180 ; 29/3 |
| 6226bb99 | compaction-trigger.ts | 59 | 45/45 ; 25/1 |
| ef1bbf0a | compaction-checkpoint-ledger.ts | 111 | 96/96 ; 27/1 |
| ffa37419 | compaction-mechanical-stub.ts | 62 | 50/50 ; 13/1 |
| 3738ff77 | compaction-input-budget.ts | 54 | 42/42 ; 14/1 (commit body says 41/41 ; 15/2: counted before the countTokens import drop, which the counter scores as moved) |
| 7b7b1e85 | compaction-proposer.ts | 211 | 193/193 ; 25/8 |
| 7f1cf5d8 | compaction-summary-usage.ts | 101 | 85/85 ; 25/5 |
| 8df6430f | compaction-summary-prompts.ts | 110 | 96/96 ; 20/5 |
| edbe34d1 | compaction-summary-call.ts | 355 | 337/339 ; 31/10 |

Every non-moved line is a module header, an import, a re-export, an `export` keyword added on a moved
declaration, an import narrowed or dropped because its user moved, or a blank line. Per commit: tsc 0
errors; 50 files / 487 tests green (incl. the 8 vi.mock(compaction.js) suites and the golden, never
edited); lint:silent-catch 477 = baseline; hardcoded-ids OK; reachability clean; biome 0 errors.

End gate (both series, at edbe34d1 + this docs commit, comment/docs only):
- `MUONROI_TEST_WORKERS=2 bunx vitest run`: Test Files 1315 passed | 7 skipped (1322); Tests 12963
  passed | 1 expected fail | 20 skipped | 2 todo (12986); exit 0. (At c66acc8a, end of the
  subagent-compactor series: 1314 passed | 7 skipped, 12948 passed, exit 0.)
- `bun run test:bun`: 18 pass, 0 fail.
- `bun run lint:silent-catch`: 477 = baseline.
- Harness (`MUONROI_HARNESS_WORKERS=1 MUONROI_HARNESS_RETRY=0`): anti-mu-compaction, cost-leak-b3,
  cost-leak-b4, cost-leak-b4-tui, prove-compaction-bug, compaction-reasoning-collapse: 6 files / 16
  tests passed.

Deviation: none from the move map. Bugs B1-B6 unchanged (refactor only).
