# Transcript store split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `src/storage/transcript.ts` (TS, 1828 lines at develop 78903ae3; largest function
`buildChatEntries`, TS:1115-1355, 241 lines) by responsibility. Today one file holds ten jobs: resume
row sanitizing, model-facing transcript assembly, session-tree resolution, turn-end message writes,
the write-ahead row lifecycle, FTS indexing, compaction rows, the chat-entry renderer, plan-state
read-back and the `/ideal` run record. Every new module gets ONE job; `transcript.ts` becomes a
re-export barrel so no caller changes.

**Architecture:** Plain module moves (no classes, no host objects: every function is a pure
function of the DB singleton and its arguments). Cross-module calls become direct named imports
between the new modules, exactly as the unsplit file's internal calls were direct local calls.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5 (better-sqlite3 under Node), bun:sqlite under
`bun test` (test:bun: export-transcripts, transcript-fts).

## Global constraints

- REFACTOR only: behaviour-preserving moves. Bugs below are recorded, not fixed.
- Golden first (commit 2), never edited afterwards. Every responsibility has mutation checks.
- Moves verbatim; the only non-moved lines are imports, `export` keywords on helpers a sibling
  module now needs, and the barrel's re-export lines. Proven per commit with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change HEAD~1 HEAD`.
- Public surface frozen: `transcript.ts` re-exports every name it exports today (values and types);
  `storage/index.ts` keeps importing from `./transcript` (not from the new modules), so the four
  `vi.mock(".../storage/transcript.js", factory)` tests (sub-session-delegation,
  user-turn-characterization, providers/custom cost-and-selection, ui/slash/export) and the
  `vi.spyOn(transcript, "getLastIdealRun")` in ideal-coordination-gaps-characterization keep
  intercepting every caller (callers import `transcript.js` or `index.js`, never a new module).
  No caller import is retargeted. No `readFileSync` source pin of transcript.ts exists (grep).
- No dynamic `import()` / `require()` in TS (grep): nothing to re-base.
- New modules: one-job header, functions ≤ 300 lines, no new silent catch. The three existing
  silent catches (TS:1505, 1531, 1750) move with their functions; the silent-catch baseline entry
  moves by hand (total unchanged).
- Per commit: `bunx tsc --noEmit`; gate tests (`MUONROI_TEST_WORKERS=2`); `bun run lint:silent-catch`;
  biome on touched files. End: full vitest, `bun run test:bun`, lint:silent-catch, lint:reachability.
- Gate tests: transcript-store-golden + every test that imports transcript/index storage for real:
  `src/storage` (all), sub-session-realdb, sub-session-delegation, user-turn-characterization,
  message-write-ahead, write-ahead, conversation-seq-ownership, compaction-shrink-reload,
  conversation-alignment-compaction, cross-turn-request-history, working-context-compaction,
  resume-delegation-ledger, session-cost-resume, settled-synthesis-gate, ideal-run-persistence,
  ideal-autopilot-agent, ideal-coordination-gaps-characterization, turn-runner-deps-closures,
  tool-engine-sticky-annotations, cost-and-selection, export.test, completion-scope,
  cost-forensics-*.

## Responsibilities and move map

| Module | Charter (one job) | From TS lines |
|---|---|---|
| `transcript-fts-index.ts` | Index one message row in `session_history_fts`. | 1757-1828 |
| `transcript-messages.ts` | Append a turn's finished messages with their tool_calls / tool_results rows (and allocate the next seq). | 21-26, 528-650, 1375-1385 |
| `transcript-write-ahead.ts` | Drive in-flight message and tool_call rows through pending → completed / errored / aborted. | 652-977 |
| `transcript-compactions.ts` | Persist and read a session's compaction rows (cut point, summary, shrink spec). | 33-40, 297-340, 979-1032 |
| `session-chain.ts` | Resolve a session's conversation tree (root + descendants) and describe its nodes. | 431-526, 1034-1113 |
| `transcript-rows.ts` | Read a session's message rows and make them safe to resume (base64 scrub, per-row parse, tool-call/result pairing). | 13-19, 48-67, 91-295 (not 69-89) |
| `transcript-load.ts` | Assemble the model-facing transcript of one session or of its whole chain. | 357-429 |
| `transcript-chat-entries.ts` | Render a session chain into the ChatEntry timeline the TUI and `/export` show. | 28-31, 42-46, 69-89, 342-355, 1115-1373, 1387-1452 |
| `session-plan-state.ts` | Read back the planning state a session family restores from tool_calls (FLOW use, last todo, approved plan). | 1454-1534, 1701-1755 |
| `ideal-run-record.ts` | Persist and read the session family's `/ideal` run record and its autopilot state. | 1536-1699 |
| `transcript.ts` | Barrel: the transcript store's public surface (re-exports only). | 1-11 |

Dependencies (all direct imports): messages → fts-index; write-ahead → fts-index; compactions →
messages (`appendSystemMessage`); load → rows, compactions, session-chain; chat-entries → rows,
compactions, session-chain; plan-state → session-chain; ideal-run → session-chain. No cycles.

Decisions:
- `buildEffectiveMessageRecords` (the display view, `applyShrink: false`) moves with the renderer,
  its only caller, not with the model-facing loaders.
- `getNextSequence` (private) moves with `appendMessages`; `getNextMessageSequence` wraps it there.
- `indexMessageInFts` gets its own module because both the turn-end writer and the write-ahead
  writer call it.
- `SessionChainNode` / `getSessionChainInfos` live with `getSessionChain`: both describe the tree.

## Confirmed coverage (78903ae3, before the golden)

Full suite at 78903ae3 (`MUONROI_TEST_WORKERS=2 bunx vitest run --coverage.enabled
--coverage.include=src/storage/transcript.ts`): 1313 files passed / 7 skipped, 12923 tests passed,
0 failed. TS statements 517/584 (88.5%), branches 304/400 (76%).

Uncovered by the existing suite (TS statement lines): 247, 369, 458, 480, 484, 533, 619-625, 942,
1055, 1060, 1080, 1107-1109, 1141, 1160-1162, 1182, 1196, 1221, 1266-1267, 1276-1278, 1322-1328,
1345, 1372, 1389-1396, 1405, 1444, 1479, 1522, 1635, 1659, 1673-1677, 1718-1746, 1770-1775,
1821-1826. Notable: the absorbed-answer dedupe (1266), the errored respond_* recovery (1322-1328),
the child prompt re-timing (1345), the approved-plan fallback (1718-1746), every chain-walk
failure log (1055-1109), the FTS parse failure (1770), `loadTranscript` (369).

The golden alone covers 566/584 statements, 345/400 branches. Still uncovered: 247 / 619 / 1276
(non-tool-result parts inside a `tool` message), 625 (tool_calls row missing right after its
insert), 1141 (chain metadata query failing — bug 7), 1180/1182 (chain member without a parent in
the chain), 1326 (unreachable — bug 3), 1372, 1389, 1396, 1404-1405 (render fallbacks for
non-string/non-array content), 1444 (`toFallbackToolCall`: an orphan result is already dropped by
`sanitizeToolCallPairing`), 1742 (unreachable: an object plan returns at 1738), 1821-1826 (FTS
insert failing after its DELETE succeeded).

## Golden (commit 2)

`src/storage/__tests__/transcript-store-golden.test.ts` + `.snap`: six scenarios on a real temp DB
with a pinned clock (`vi.useFakeTimers({ toFake: ["Date"] })`). Each step records its return
value or thrown message plus the ordered log trace (logger.debug/info/warn/error, console.error);
each scenario ends with every row of sessions / messages / tool_calls / tool_results / compactions /
session_history_fts. Session ids and random tool_call ids are scrubbed, strings > 400 chars are
cut to 80 chars + length. Scenarios: message persistence + write-ahead lifecycle; compaction rows +
model-facing loaders (malformed row, orphan result, missing result, base64 scrub, shrink spec
valid / malformed / unparseable, revert); session chain (same-millisecond tie), chain infos, chain
transcript; buildChatEntries over a 4-session chain (absorbed answer, reviewed helper, child prompt
re-timing, council markers, compaction summaries, response tools incl. the errored-call recovery,
stored vs inline tool results); plan state + `/ideal` run (valid / invalid autopilot, closed,
unparseable, missing goal); fail-open / failure paths with dropped tables.

Mutation checks (scratch `mut/mutate.ts`, one mutation at a time on the unsplit file): 27/28 killed.
The survivor (`redactSecrets` removed from `markToolCallErrored`) is an equivalent mutant — see bug 1.

## Tasks

- [ ] 1. docs: this plan.
- [ ] 2. test: transcript-store golden + mutation checks.
- [ ] 3. transcript-fts-index.ts.
- [ ] 4. transcript-messages.ts.
- [ ] 5. transcript-write-ahead.ts.
- [ ] 6. transcript-compactions.ts.
- [ ] 7. session-chain.ts.
- [ ] 8. transcript-rows.ts.
- [ ] 9. transcript-load.ts.
- [ ] 10. transcript-chat-entries.ts.
- [ ] 11. session-plan-state.ts (+ silent-catch baseline entry moved).
- [ ] 12. ideal-run-record.ts; transcript.ts is the barrel.
- [ ] 13. docs: REPO_DEEP_MAP, plan outcome. Full suites.

## Bugs (recorded, not fixed)

1. `markToolCallErrored` (TS:949-977): `args_json = COALESCE(args_json, ?)` can never take the
   error breadcrumb because `tool_calls.args_json` is `NOT NULL` (migrations.ts `CREATE TABLE
   tool_calls`), so the redacted error text is computed and discarded on every call. Golden
   evidence: the mutation dropping `redactSecrets` survives; the row keeps `{"cmd":"x"}`.
2. Dead doc comment: TS:698-704 documents a "mark a write-ahead tool_call row as errored" function
   but sits directly above `persistMessageWriteAhead`'s comment (the function it describes is
   `markToolCallErrored`, TS:949).
3. `buildChatEntries`' errored-response recovery `catch` (TS:1324) is unreachable:
   `function.arguments` is always `JSON.stringify(part.input ?? {})` (TS:1420), which parses.
4. `getLastTodoWriteArgs` / `getLastApprovedPlan` swallow query errors silently (TS:1505, 1750) and
   `persistApprovedPlan` too (TS:1531) — golden failure scenario: no log line at all, null returned.
5. `appendMessages` with a broken FTS table throws out of the whole transaction (golden: rolled
   back), while `persistMessageWriteAhead` logs and returns `true` for the same failure — the
   write-ahead row stays but is not indexed (by design per its comment; inconsistent with the
   turn-end path).
6. `sweepStalePendingRows` logs through `console.error`, not `logger` (TS:891).
7. `buildChatEntries`' session-metadata `catch` (TS:1140) is not reachable from a chain longer
   than one session whose sessions table fails (the chain walk itself needs that table); uncovered.

## Review focus

- Every non-moved line in each move commit is an import / export keyword / barrel line.
- `transcript.ts` still exports exactly the 29 runtime names it exports at 78903ae3 (diffed by
  `Object.keys(await import(...))` before/after) and the types `SessionChainNode`,
  `PersistedIdealRun`, `AutopilotStopReason`, `AutopilotSignals`, `PersistedAutopilot`.

## Status

In progress.
