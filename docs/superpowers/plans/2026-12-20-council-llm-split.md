# createCouncilLLM split, phase 2 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Every module has one job. `createCouncilLLM` (LL:96-976 at develop 65916bc0, 881 lines;
llm.ts 976 lines) becomes a ~45-line assembler: it builds the per-council call context and delegates
each `CouncilLLM` method to a module that owns that call kind.

**Architecture:** Phase 1 (`2026-12-19-council-split.md`) moved the top-level helpers out of llm.ts
(llm-runtime, llm-stream, llm-telemetry, llm-traced). What is left is one factory whose four returned
methods share no state with each other; they share only the factory parameters and `billCouncilCall`
(LL:116), a closure over `sessionId` + `stats`. Method: give that shared input an owner
(`CouncilCallContext`), hoist each method body in place to a module-level function whose body opens
with `const { … } = ctx;` (verbatim otherwise), then move each function verbatim to its module.

**Tech Stack:** Bun, TypeScript, AI SDK v6, vitest 4.1.5, coverage-v8.

## Module charters (one job each)

| Module | Job | Target size |
|---|---|---|
| `llm.ts` | Assemble a council's `CouncilLLM`: breadcrumb session, billing closure, call context, method delegation; re-export the llm-* support API | ~145 |
| `llm-call-context.ts` | Type of the per-council inputs every call reads (tool host, session/cache identity, stats sink, evidence sink, billing) | ~30 |
| `llm-mock.ts` | The `--mock-llm` bypass: the `__muonroiMockLlm` global declaration and its accessor | ~25 |
| `llm-generate.ts` | Plain text and schema-validated generation (`generate`, `generateStructured`): one streamed call, billing, diagnostics, failure records | ~355 |
| `llm-debate.ts` | One debater turn: verification toolset (builtin allowlist + MCP web filter), streamed call, traces, degrade-to-string on failure | ~250 |
| `llm-research.ts` | One research call: full toolset on a bash fork, URL / internet-first gap notes, degrade-to-template on failure, fork cleanup | ~280 |

New modules import neither `./index.js` nor `./debate.js` nor `./llm.js`; moved code keeps its import
specifiers (`./llm-stream.js`, `./llm-runtime.js`, `../providers/runtime.js`, `ai`, …), so every
existing `vi.mock`/`vi.doMock` target keeps intercepting it.

## Confirmed coverage (65916bc0)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/council --coverage.enabled --coverage.include='src/council/llm.ts'`:
144 files / 1256 tests green; llm.ts statements 175/234 (74.8%), branches 68/144 (47.2%),
functions 21/31, lines 169/224. Uncovered, by arm (LL line numbers):

| Arm | LL lines | Status |
|---|---|---|
| billing failure log (`billCouncilCall` catch) | 125-129 | gap — G4 |
| `isModelBlocked` / `takeModelBlockWarning` | 134-141 | gap — G21 |
| generate: throwing `onDiagnostics`, mock bypass | 175-178, 183-190 | gap — G3, G2 |
| generateStructured mock throw | 398 | gap (design) — G8 |
| debate mock, MCP web filter, MCP failure, toolset failure | 490-492, 532-551 | gap — G14, G10, G11, G12 |
| debate prepareStep, `/ideal` stopWhen | 603-607 | gap — G10, G15 |
| debate failure catch + MCP close failure | 666-708 | gap — G13, G10 |
| research mock, prepareStep, tool evidence, traces | 724-726, 826-837, 880, 892 | gap — G19, G16 |
| research internet-first gap warning | 780 (cond #0) | gap (design) — G16 |
| research URL-without-browser arm | 899-909 | gap — G17 |
| research `/ideal` (no deadline, no-progress stop) | 799, 824 | gap — G20 |
| research failure template, MCP close + fork cleanup failures | 915-971 | gap — G18 |

## Global Constraints

- Goldens first (commit 1): `council-llm-call-goldens.test.ts` records, normalized, the `streamText`
  args (stopWhen/prepareStep evaluated, tools by name, providerOptions incl. the council cache key),
  return value / thrown error, billing (onUsage, `usage_events` rows, cost-log rows, `stats.calls`,
  `stats.cost`), `generate` diagnostics, interaction-sink failure rows, logger/console errors, tool
  evidence and traces, MCP close and bash-fork cleanup calls. ≥1 mutation check recorded in the commit.
- Move commits are verbatim except declared substitutions; commit 2 is the only non-move restructure
  (method → `async function councilX(ctx, …params) { const { … } = ctx; <body> }`). Prove with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`; record moved vs
  non-moved line counts per commit.
- No string literal changes: r1-instruction-preservation (+ `r1-prompts-before.json`),
  verified-evidence-prompts and debate-verify-before-eval snapshots must pass unchanged.
- `sessionless-interaction-log.test.ts:74` scans llm.ts for `logInteraction(x ?? "unknown"`. llm.ts has
  no `logInteraction(` call at base (only a doc-comment mention, LL:106), so nothing it guards moves:
  the file list stays; grep the new modules at the end.
- Silent-catch total never rises (`--update-baseline`, no `--force`); llm.ts has no baseline entry.
- Per commit: `bunx tsc --noEmit`; `bunx vitest run src/council` + the five outside callers'
  tests (orchestrator detached-council-return, ideal-abort-propagation, product-loop
  create-product-llm-signal, loop-driver-audit, providers subscription-http); `bun run lint:silent-catch`;
  `bun run lint:reachability --rev HEAD`; `bunx biome check --line-ending=lf` on touched files.
  `MUONROI_TEST_WORKERS=2`. Harness `council-surface` + `council-plan-gate` (MUONROI_HARNESS_WORKERS=1,
  MUONROI_HARNESS_RETRY=0) after the last move. Full `bunx vitest run`, `bun run test:bun`, full
  harness once at the end.
- Do not touch `debate.ts` / `index.ts` (parallel runDebate split). Product bugs are flagged, not fixed
  in move commits.

## Tasks

- [x] 1 test: call goldens G1-G22 (+ mutation checks).
- [x] 2 refactor: `CouncilCallContext` (llm-call-context.ts); hoist the four method bodies in place to
  module-level `councilGenerate` / `councilGenerateStructured` / `councilDebate` / `councilResearch`
  taking `ctx`; `createCouncilLLM` builds `ctx` and delegates.
- [x] 3 move: mock bypass (LL:79-94) → llm-mock.ts (`export` on `getMockLlm`).
- [x] 4 move: `councilGenerate` + `councilGenerateStructured` → llm-generate.ts.
- [x] 5 move: `councilDebate` → llm-debate.ts.
- [x] 6 move: `councilResearch` → llm-research.ts.
- [x] 7 cleanup: llm.ts one-job header, import tidy, plan outcome; harness subset.

## Outcome

| Commit | Subject | dimmed-zebra moved | non-moved |
|---|---|---|---|
| 977cdb33 | call goldens G1-G22 | test only | test only |
| 6b808b80 | CouncilCallContext + in-place hoist | +779/-777 | +63/-26 (`git diff -w`: wrappers, signatures, destructure lines only) |
| bdfecda1 | llm-mock.ts | +15/-15 | +5/-2 |
| 084c7115 | llm-generate.ts | +340/-340 | +38/-15 |
| 02046718 | llm-debate.ts | +234/-234 | +38/-2 |
| 7569b295 | llm-research.ts | +293/-293 | +12/-10 |

Goldens: llm.ts coverage 175/234 -> 233/234 stmts before the moves; mutation checks
(billing phase `debate`->`debatex`: 6 goldens red; debate cache seed `cacheSessionId`->`sessionId`:
G22 red). Per-commit gate green each time (tsc 0; src/council + 5 outside callers 150 files /
1314 tests; silent-catch 495 = baseline; reachability clean; biome clean). Harness
council-surface + council-plan-gate (WORKERS=1, RETRY=0): 2 files / 7 tests passed.
No string literal changed; sessionless-interaction-log list unchanged (no `logInteraction(` in
any llm*.ts).

Full suites at the cleanup commit: `bunx vitest run` (WORKERS=2) 1275 files passed / 7 skipped,
12412 tests passed, 1 expected fail, 19 skipped, 2 todo, 0 failed; `bun run test:bun` 15 pass / 0 fail;
harness (WORKERS=1) 100 files passed / 3 skipped, 349 tests passed, 16 skipped, 3 todo, 0 failed.

Line counts: llm.ts 976 -> 94 (createCouncilLLM 55); llm-generate.ts 373 (councilGenerate 234,
councilGenerateStructured 91); llm-debate.ts 271 (councilDebate 235); llm-research.ts 302
(councilResearch 264); llm-mock.ts 19; llm-call-context.ts 23. No file > 1000, no function > 300.

## Known product bugs (flag only)

- research URL arm (LL:901-908): when the topic has a URL and no browser tool ran, the return is
  `result.text + "## Research Gap…"` — `stripThinkBlocks` is skipped and the internet-first gap
  warning is dropped (golden G17 records `<think>u</think>url findings` in the result).

Line numbers are at 65916bc0 and shift after each commit: re-locate by symbol name.
