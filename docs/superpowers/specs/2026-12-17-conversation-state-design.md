# ConversationState — design (P0-2, Stability & Reliability)

Date: 2026-12-17 · Base: develop `0bb103fd`

## Why

`Agent` (`src/orchestrator/orchestrator.ts:536-537`) keeps two parallel arrays:

- `messages: ModelMessage[]`
- `messageSeqs: Array<number | null>` (the SQLite seq of each message, or `null`)

Nothing enforces that the two arrays stay index-aligned.

A read-only inventory (2026-12-17) found about 40 write sites across `orchestrator.ts`, `message-processor.ts`, `tool-engine.ts` and `session-guidance.ts`. These are the risky ones:

- **D-list — single-array pushes.** Eight `tool-engine.ts` sites push to `messages` without pushing to `messageSeqs`: `:2143` (pattern-loop warning), `:4096`/`:4267` (error continuation), `:4526`/`:4563`/`:4590` (convene graft), `:5354` (text-tool re-steer), `:5398` (DSML intent).
- **`deps.setMessages`** (`orchestrator.ts:6477`) replaces `messages` only. The public `setMessages` (`:1218`) nulls every seq instead.
- **Identity-keyed seq lookups** in compaction (`:3440`, `:3670`) quietly give `null` when a message object was cloned.
- **Live array references escape** to the council (`:844`, `:4158`), the UI `/compact` path (`getMessages()` → `deliberateCompact` across an `await`), `WorkingContext` and the message-processor/tool-engine deps.

A misaligned pair attaches the wrong seq to a message. That can wrongly drive pinning (`pinMessageBySeq`), `lastPersistedSeq`, compaction protection (`getContextProtection` reads both arrays by index) and persistence. P0-1 has already fixed one history-loss path of this kind.

## Goals

1. **Alignment by construction.** One owner (`ConversationState`) holds `{message, seq}` entries. No code outside it can change one side without the other.
2. **Proof before a behaviour change.** Each suspected misalignment (D-list, `deps.setMessages`) gets a failing test first. A site that turns out harmless is migrated with its behaviour unchanged.
3. **No change to persisted history, compaction output or the model-facing message list.** The exception is a misalignment that a test proves.
4. **Escaped references become read-only views or snapshots.** Code that must mutate calls the state's methods.

## Non-goals

- Splitting `Agent` into `TurnExecutor` and the other pieces. That is P1, and this task makes it easier.
- Changing compaction policy or the persistence schema.

## Approach (one sensible way)

Use incremental encapsulation, protected by characterization tests. Do it in this order.

1. **Characterization and proof tests** for: abort (the `[Interrupted]` splice), resume, compact (rebuild and budget `sourceIndices`), fork/seed/rollback, steer (`appendMidTurnMessages` has no test today), the session-guidance and recall-nag refresh, and each D-list site. Each D-list test asserts `messages.length === messageSeqs.length` after the turn, and that the persisted seqs match. These tests run on the current code. A test that fails proves a live bug, and its fix is decided per site: either `append(m, null)`, or a transient message that is rolled back before `appendCompletedTurn`.
2. **Introduce `ConversationState`** (`src/orchestrator/conversation-state.ts`) with the inventory's API. That API covers `view()`, `seqAt`, `indexOf` (identity), `append`/`appendMany`, `insertAt`, `replaceAt` (keeps the old seq when none is given), `setSeqAt`, `refreshSystemSnapshot`, `restore` (asserts equal lengths), `replaceAll`, `rebuild(messages, sourceIndices)`, `markInterrupted`, `clear`, `snapshot` and `restoreSnapshot`. It must never clone a message, because the identity lookups depend on the same objects.
3. **Migrate the write sites in risk order:**
   1. the D-list (with its proven fixes);
   2. `deps.setMessages`;
   3. the compaction rebuild and budget;
   4. fork/seed/rollback;
   5. `appendCompletedTurn`;
   6. the in-place refreshes.

   One commit per group, and the full unit suite stays green at each commit.
4. **Escaped references:**
   - the council and UI `/compact` get a `snapshot()` or a `ReadonlyArray` view;
   - the deps getters return the state;
   - tests that poke `(agent as any).messages` (about 30 sites, mostly `sub-session-delegation.test.ts`) move to a test accessor.
5. **Dev-mode invariant:** an assertion that the entries stay aligned on every mutation. It is a cheap length check.

## Folded-in P0-1 review minors

- `persistMessageWriteAhead` should return `false` when `INSERT OR IGNORE` changed nothing (`changes === 0`), so a seq never points at someone else's row.
- `user-write-ahead-failure.test.ts`: move the `try` so a setup failure still restores cwd and env.
- Steer-before-user ordering when the write-ahead fails: add a comment and a test.

## Success

- Every characterization test passes on the migrated code.
- The proof tests for any real misalignment fail before the change and pass after it.
- The full unit and harness suites are green.
- `orchestrator.ts` no longer declares `messages` or `messageSeqs` fields.
