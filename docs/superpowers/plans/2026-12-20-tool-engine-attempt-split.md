# runStreamAttempt + createPrepareStep split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `runStreamAttempt` (tool-engine-attempt.ts:95-844 at develop 314c070f, 750 lines) and
the `prepareStep` closure of `createPrepareStep` (tool-engine-prepare-step.ts:142-723, 582 lines) by
responsibility. Refactor phase: behaviour-preserving moves only. The main-turn request is model-facing
and prompt-cache sensitive — its payload bytes must not change.

**Architecture:** prepareStep becomes an ordered pipeline over a per-step view `StepCx`
`{sn, stepMessages, stripped, mirrorNote, keepToolIds, currentTurnToolIds, envelopeChars, compacted, coalesced}`:

```ts
const s = await beginStep(...);
return finalizeStep(s, preserved(s) ?? compactStep(s) ?? preWarn(s) ?? batchingReminder(s) ?? scopeReminder(s) ?? compactNoteOrPlain(s));
```

`??` keeps today's short-circuit order (a stage runs only when every earlier stage returned
nothing), and the single `finalizeStep` (today's `withSteers`) keeps "drain steers exactly once per
path". runStreamAttempt keeps the attempt's control flow and delegates each phase to a named function.

**Tech Stack:** Bun, TypeScript, AI SDK v6 (ai@6.0.169), vitest 4.1.5, coverage-v8.

## Module charters (one job each)

| Module | Job | From |
|---|---|---|
| tool-engine-prepare-step.ts | build the stream call's `prepareStep`: factory + the pipeline driver | prepare-step:110-142 |
| tool-engine-step-view.ts | open one step: refresh/restore the history view, steering status, mirror, sanitize, preservation and current-turn ids; the PRESERVE early return | prepare-step:143-170, 266-299 |
| tool-engine-step-compaction.ts | decide and run this step's B4 compaction: envelope size, artifact persistence, proactive / consult / hysteresis, coalesce | prepare-step:49-79, 301-556 |
| tool-engine-step-reminders.ts | pick the one reminder this step carries: pre-compaction warning, batching, scope / soft-warn / ceiling / repetition, compaction note or plain | prepare-step:557-722 |
| tool-engine-step-seal.ts | finish every step exactly once: inject steers, re-apply annotations, project, record + assert the request, fold + cache markers | prepare-step:171-265 |
| tool-engine-state.ts | + `newAttemptState()` / `newStreamCallState()` (fresh per call) and the `StepCx` type | attempt:159-210, 289-322 |
| tool-engine-attempt-setup.ts (new) | `compactBeforeAttempt`: sub-session window, summarizing compaction, its toasts | attempt:219-254 |
| tool-engine-tools.ts | + `buildAttemptTools`: raw set, execution filter, live set, pipeline, wrappers, schema capture | attempt:256-288 |
| tool-engine-prompt-capture.ts (new) | `createPromptCapture`: measure, record and assert every prepared request | attempt:349-388 |
| tool-engine-stop-when.ts | + `buildAttemptStopPolicy`: step limits, no-progress guard, end-turn-after-dispatch, stopWhen | attempt:444-489 |
| tool-engine-request.ts | + `resolveToolChoice` | attempt:490-509 |
| tool-engine-stream-call.ts (new) | `logStreamStart`, `startMainStream` (progress, watchdog, LLM-call cap, streamText) and `createStepCallbacks` (onStepStart / onStepFinish / onFinish) | attempt:510-700 |
| tool-engine-drain.ts (new) | `drainMainStream`: the fullStream for-await (stall pet, chunk counters, cancel / finish breaks, part dispatch) | attempt:702-787 |

New modules never import tool-engine.ts or message-processor.ts, and no module imports one that
imports it back (no cycles). Functions stay at or under 300 lines.

## Confirmed coverage (314c070f, `bunx vitest run src/orchestrator --coverage.enabled`, 2 workers)

263 files / 2663 tests passed, 1 expected fail. Statements uncovered per area:

| File | Statements | Branches | Lines | Uncovered lines |
|---|---|---|---|---|
| tool-engine-attempt.ts | 145/161 | 108/144 | 136/148 | 252-253 (no-window toast), 537 (stream_start telemetry catch), 559-566 (LLM-call cap), 687, 697 (onFinish catches), 755-764 (wire debug) |
| tool-engine-prepare-step.ts | 168/197 | 144/196 | 153/181 | 58-73 (envelope catches), 161-165 (sub-session status), 202 (steer telemetry catch), 348-356 (EE extract catches), 384-387 (focus lookup catch), 457-481 (proactive compaction + toast), 509-513 (consult catch), 715-720 (compaction note) |

Existing coverage of prepared prompts per step: tool-engine-sticky-annotations, cross-turn-request-history,
working-context-compaction, completion-scope-runtime; harness cost-leak-b4(-tui), cache-turnstart-prefix,
steer-inject, scope-adherence-tui, cost-leak-c1-tui; engine goldens consumer / recovery / prestream.
No test references createPrepareStep or runStreamAttempt directly. Payload identity was NOT guarded:
engine-transcript.ts recorded transcript / events / interactions / agent-call count only, and
worker-transcript.ts clips text and omits message-level providerOptions (cache markers) and tool order.

## Goldens (commit 1)

`engine-transcript.ts` gains `payload: true`: per agent round a sha256 (16 hex) of the scrubbed JSON
`{prompt (full, incl. message- and part-level providerOptions = cache markers), tool names in order,
toolChoice, providerOptions, maxOutputTokens, temperature}` plus `promptLines`; the `usage` runtime events
(the engine's only usage sink, `deps.recordUsage`); `llm-done` events; prepared-request call ids and the
agent's call id after the turn. Scrubbed: temp HOME (raw, `/`, JSON-escaped x3), model id, temp-run dir,
ISO timestamps, UUIDs, 32-hex keys (promptCacheKey).

`engine-golden-prepare-step.test.ts`: 12 scenarios x {openai-shaped, claude-shaped} catalog model, file
snapshot `__snapshots__/engine-golden-prepare-step.test.ts.snap` (never changes after commit 1):

1. unchanged step (non-read-only call, no reminder, no compaction) — bug 1 probe
2. PRESERVE_FULL_CONTEXT early return
3. proactive compact (the `compact` tool) forcing a compaction + toast
4. proactive compact with nothing to compact (other toast)
5. consult defer, then hysteresis compaction, compaction note
6. consult with no headroom: ask-and-compact (shim: `maxFillRatio: 0`)
7. second turn over the threshold: compact at turn start
8. pre-compaction warning
9. batching reminder, orchestrator text
10. batching reminder, worker text
11. scope cadence (step 5, 10), soft warn (step 7), ceiling crossing (step 11)
12. repetition reminder

Recorded at commit 1 (three runs, identical): every scenario reaches its branch on both shapes
(prompt view shows the defer / ask-and-compact / turn-start / pre-warning / batching / scope /
soft-warn / crossing / repetition / compaction-note text, and the two proactive toasts).
Scenario 1 CONFIRMS bug 1 on both shapes: step 1 after a `todo_write` call carries no
`[step 1 mirror]` (every other step-1 request in the file carries one).

Mutation checks (source mutated, goldens run, file restored with `git checkout --`):

| Area | Mutation | Failed / 24 |
|---|---|---|
| seal | no fold before cache markers | 12 |
| seal | no sticky re-apply on the base messages | 2 |
| view | mirror never attached | 20 |
| reminders | batching text | 12 |
| reminders | soft-warn label | 2 |
| compaction | defer does not set `compactConsultAskedThisTurn` | 4 |
| compaction | compaction-note text | 8 |
| compaction | proactive toast text | 2 |
| attempt usage | `deps.recordUsage` never called | 24 |
| attempt callbacks | `setCurrentCallId("")` dropped | 24 |
| attempt callbacks | llm-done `totalChars` + 1 | 24 |
| tool choice | non-empty tool set sends `"none"` | 24 |
| request | `maxOutputTokens: 77` | 24 |
| prompt capture | step rows not recorded | 24 |
| stop policy | soft tool-round cap - 12 | 24 |
| drain | text-delta parts not dispatched | 29 / 33 (with the recovery goldens) |

Equivalent mutants (not detectable at the payload): toolChoice `undefined` -> `"auto"` (the SDK
sends `auto` for undefined), temperature 0.7 -> 0.6 (both fixture models are reasoning models, the
param is dropped), and dropping the drain's `chunksThisStep++` (the counter is reset at every
`finish-step` and in prepareStep; only a mid-step stall after first bytes reads it).

## Global constraints

- Moves are verbatim except declared substitutions (closure locals -> `s.x` / `cx.x` fields, function
  wrappers, parameter destructuring, import/export lines). Prove with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`; record moved vs
  non-moved line counts per commit.
- Snapshot file and the other engine goldens unchanged every commit after 1
  (`git diff --exit-code <commit1> -- src/orchestrator/__tests__/__snapshots__ src/orchestrator/__tests__/engine-golden-*.test.ts`).
- One-shot predicates (`shouldInjectSoftWarn`, `shouldInjectCeilingCrossing`, `shouldInjectRepetitionReminder`)
  and `consumeProactiveCompact` keep their order and are never evaluated eagerly.
- `finalizeStep` runs exactly once per path; `assertRequestFitsContext` stays after the capture records
  the request (it can throw inside prepareStep).
- Step callbacks close over their own attempt's `providerSignal`, `_ceilingSessionId`, `providerOpts`.
  The abort guards (attempt:629, 672) stay exactly; the unguarded `experimental_onStepStart` stays.
  Both `chunksThisStep` resets stay (prepare-step:159, attempt:748). No try/catch around `yield*`.
- Source pins: compaction-consult.spec.ts:133-140 and compaction-focus.spec.ts:174-178 repoint to
  tool-engine-step-compaction.ts (commit 5); scope-adherence-tui.spec.ts:145-146 and 181-182 also read
  tool-engine-step-reminders.ts (commit 4). The pin at 176-188 matches only the comment at
  prepare-step:661-662, which moves verbatim.
- Silent-catch total never rises; drops by 1 at commit 0. hardcoded-ids clean.
- Do not edit orchestrator.ts, stream-runner.ts, worker-*.ts, delegation*.ts, src/product-loop/**.
- Per commit: `bunx tsc --noEmit`; `bunx vitest run src/orchestrator` (MUONROI_TEST_WORKERS=2) or the
  goldens + phase specs; `bun run lint:silent-catch`; `bun run lint:reachability --rev HEAD` after
  committing; `bun run lint:hardcoded-ids`. Harness subset (MUONROI_HARNESS_WORKERS=1,
  MUONROI_HARNESS_RETRY=0) at commits 6, 11, 12: cost-leak-b4, cost-leak-b4-tui, cost-leak-c1-tui,
  cost-leak-g1, cost-leak-g1-tui, cache-turnstart-prefix, steer-inject, scope-adherence-tui
  (+ watchdog-recovery, error-states at 11 and 12). Full `bunx vitest run` at 6 and the end;
  `bun run test:bun` at the end.

## Tasks

- [x] 0 fix: log the swallowed MCP close failure in the attempt finally (attempt:842) at debug;
  silent-catch baseline -1.
- [x] 1 test: engine-transcript payload records + engine-golden-prepare-step.test.ts; mutation checks.
- [ ] 2 state factories `newAttemptState()` / `newStreamCallState()` in tool-engine-state.ts.
- [ ] 3 seal: `withSteers` -> tool-engine-step-seal.ts (`injectSteers` / `annotateStep` / `sealRequest`,
  `finalizeStep`).
- [ ] 4 reminders -> tool-engine-step-reminders.ts (+ scope-adherence-tui pins).
- [ ] 5 compaction -> tool-engine-step-compaction.ts (+ compaction-consult / compaction-focus pins).
- [ ] 6 view -> tool-engine-step-view.ts + pipeline driver in tool-engine-prepare-step.ts.
- [ ] 7 prompt capture -> tool-engine-prompt-capture.ts (built after `historyReplay` / `_topCallId` exist).
- [ ] 8 setup -> tool-engine-attempt-setup.ts; tools -> `buildAttemptTools` in tool-engine-tools.ts.
- [ ] 9 stop policy -> tool-engine-stop-when.ts; tool choice -> tool-engine-request.ts.
- [ ] 10 stream call -> tool-engine-stream-call.ts.
- [ ] 11 drain -> tool-engine-drain.ts.
- [ ] 12 docs: this plan's Status, REPO_DEEP_MAP.md.

## Bugs found by the design (recorded, NOT fixed in this refactor)

1. Convergence mirror dropped on unchanged steps: identity arrays -> `withSteers({})` -> the mirror attaches
   only when `baseRes.messages` is set (prepare-step:235). Golden scenario 1 decides.
2. `persistArtifact` uses `process.cwd()` and `_sess = undefined` (prepare-step:318-319) though
   `deps.bash.getCwd()` / `deps.session` are in scope.
3. Soft warn fires only when `step === threshold` (scope-reminder.ts:84), so an earlier return on that step
   loses it for the session; the compaction note is dropped when a reminder fires on a compacting step
   (prepare-step:699 returns before :707).
4. `experimental_onStepStart` decrements `remainingMainSteps` without an abort guard (hypothesis: a stale
   stream decrements the live attempt's budget).
5. On abort, onFinish skips `setCurrentCallId("")` (:689) and `persistSessionExperience` (:695), and the
   usage of a step that finishes as the abort lands is dropped (:629; :654 is the only sink).
6. The recorded request (`scoped`, :254) differs from the bytes sent (fold + cache markers, :260).
7. The comment-only pin scope-adherence-tui.spec.ts:176-188 contradicts :147-153.
8. Sub-session flag: DB query at attempt:223 vs `deps.isSubSession` at prepare-step:160.
9. The phase-2 plan says the epilogue lives in -finalize, but attempt:55 imports tool-engine-epilogue.js.

## Status

Not started.
