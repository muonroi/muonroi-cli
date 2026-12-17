# ConversationState Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `Agent`'s parallel `messages` and `messageSeqs` arrays with one `ConversationState` that keeps every message aligned with its SQLite seq by construction. Each suspected misalignment is proven by a test before it is fixed.

**Architecture:**
- A pure class, `src/orchestrator/conversation-state.ts`, owns `{message, seq}` entries.
- `Agent` holds one instance.
- Every write site calls its methods.
- Readers outside the orchestrator core get read-only views or copies.
- Characterization tests written first protect each behaviour we keep.

**Tech Stack:** Bun, TypeScript, AI SDK v6 `ModelMessage`, SQLite (`bun:sqlite`; better-sqlite3 under vitest), vitest.

**Spec:** `docs/superpowers/specs/2026-12-17-conversation-state-design.md` (read it first).

## Global Constraints

- **Do not clone message objects.**
  - `append` and `insertAt` store the same object reference.
  - `indexOf` uses identity (`===`).
  - The existing lookups `lastIndexOf(userMessage)` (orchestrator.ts:1651, 5375), `indexOf(m)` (:3440, :3670) and `includes(userModelMessage)` (tool-engine.ts:1895) must keep working.
- **No behaviour change**, except where a Task 1 proof test shows a real misalignment. Each such fix needs a ledger ruling.
- **Unchanged:** persisted history, compaction output, and the model-facing message order and content.
- **The full unit suite stays green after every commit:** `bunx vitest run --maxWorkers=4`.
- **Project rules:**
  - No Silent Catch.
  - No hardcoded model/provider ids.
  - Core dirs never import `src/ui`.
- **Commits:**
  - Conventional Commits.
  - Lowercase subject, at most 72 chars.
  - End with:
    ```
    Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
    Claude-Session: https://claude.ai/code/session_01DtoU2rm3jWBj4wRhBzfRAE
    ```
- **Worktree:** `C:/Users/phila/AppData/Local/Temp/muonroi-stability`, branch `refactor/conversation-state`. `node_modules` is a real directory; never junction or symlink it.

## Review Focus

1. **A message pushed mid-turn and then persisted by `appendCompletedTurn`.** Example: a tool-engine continuation or a re-steer message. The persisted seq of every message must belong to that message. (Task 1 D-list proofs)
2. **Abort during a tool call.** The `[Interrupted]` stub sits right after its user message with seq `null`, and the following turn persists contiguously. (Task 1 `abort-stub`)
3. **Compaction while a delegation is running.** The kept messages keep their own seqs, and `getContextProtection` protects the same messages it protected before. (Task 1 `compaction-alignment`)
4. **Sub-session fork throws mid-seed.** The parent's messages and seqs return exactly to their pre-fork state. (Task 1 `fork-rollback`)
5. **UI `/compact` and the council read a snapshot while a turn mutates the state.** No read sees a half-updated pair. (Task 5 test `escaped-views`)

---

### Task 1: Characterization and proof tests (no product code)

**Files:**
- Create: `src/orchestrator/__tests__/conversation-alignment.test.ts`. Split it into several files if it grows past about 600 lines.

**Interfaces:**
- Consumes: the current `Agent`, plus real SQLite through the existing test DB isolation. See `src/orchestrator/__tests__/user-write-ahead-failure.test.ts` for driving a real `processMessage` turn with a mock model.
- Produces:
  - a test helper `expectAligned(agent)`, which asserts:
    - `messages.length === messageSeqs.length`;
    - every non-null seq maps to a persisted row whose `message_json` equals that message;
  - the list of tests that FAIL on the current code (the proven bugs), recorded in the report.

- [ ] **Step 1: Write characterization tests that must PASS on current code:**
  - `abort-stub`: `discardAbortedTurn` inserts `[Interrupted]` after the user message, with seq `null`. The next turn persists contiguously.
  - `steer-append`: `appendMidTurnMessages` pushes both arrays. With no session it pushes `null`s.
  - `guidance-refresh` and `recall-nag-refresh`: a refresh replaces in place and keeps the arrays aligned.
  - `compaction-alignment`: after compaction, `expectAligned`. The kept tail keeps its original seqs.
  - `budget-sourceIndices`: the budget pass maps seqs through `sourceIndices`.
  - `fork-rollback`: a seed that throws restores the parent exactly.
  - `resume`: `loadSessionChainTranscriptState` gives aligned arrays.
- [ ] **Step 2: Write proof tests for each suspected misalignment, then run them:**
  - One test per D-list site in tool-engine.ts: 2143, 4096/4267, 4526/4563/4590, 5354, 5398. Drive the condition that triggers the push, let the turn complete, then `expectAligned`.
  - `deps-setMessages`: `stripImagesFromMessages` / the vision-proxy path through `deps.setMessages` (orchestrator.ts:6477), then `expectAligned`.
  - Mark a test with `it.fails` only after it has really been observed failing, and put the observed failure output in the report.
  - A test that passes means that site is harmless today. Keep it as a guard.
  - If a trigger condition cannot be driven through a real turn, stop. Report that site as UNVERIFIABLE with the reason, and do not fake it with a mock that restates the assumption.
- [ ] **Step 3:** Run `bunx vitest run src/orchestrator/__tests__/conversation-alignment.test.ts`. Expected: every characterization test passes; proof tests come out as either passing guards or `it.fails` with recorded evidence.
- [ ] **Step 4:** Commit: `test(orchestrator): characterize message/seq alignment paths`.

### Task 2: `ConversationState` class

**Files:**
- Create: `src/orchestrator/conversation-state.ts`
- Test: `src/orchestrator/__tests__/conversation-state.test.ts`

**Interfaces:**
- Produces (exact API):
  ```ts
  export interface ConversationSnapshot { messages: ModelMessage[]; seqs: Array<number | null> }
  export class ConversationState {
    get length(): number;
    view(): ReadonlyArray<ModelMessage>;
    seqs(): ReadonlyArray<number | null>;
    seqAt(i: number): number | null;
    indexOf(m: ModelMessage): number;            // identity
    lastIndexOf(m: ModelMessage): number;        // identity
    indexOfSeq(seq: number): number;
    append(m: ModelMessage, seq?: number | null): void;
    appendMany(ms: ModelMessage[], seqs?: Array<number | null>): void;
    insertAt(i: number, m: ModelMessage, seq?: number | null): void;
    removeAt(i: number): void;
    replaceAt(i: number, m: ModelMessage, seq?: number | null): void; // undefined seq keeps the old one
    setSeqAt(i: number, seq: number | null): void;
    restore(messages: ModelMessage[], seqs: Array<number | null>): void; // throws on length mismatch
    replaceAll(messages: ModelMessage[], seqs?: Array<number | null>): void; // default: all null
    rebuild(messages: ModelMessage[], sourceIndices: number[]): void;      // seqs mapped from the current state
    clear(): void;
    snapshot(): ConversationSnapshot;           // copies the arrays, NOT the message objects
    restoreSnapshot(s: ConversationSnapshot): void;
  }
  ```
- An omitted `seq` means `null`.

- [ ] **Step 1: Write failing tests:**
  - append/appendMany alignment;
  - `appendMany` with mismatched seqs length throws;
  - identity: the stored object is `===` the input, and `indexOf` finds it;
  - `replaceAt` keeps the old seq when `seq` is `undefined`;
  - `restore` throws on a length mismatch;
  - `rebuild` maps seqs through `sourceIndices`, and an out-of-range index gives `null`;
  - `snapshot` is a copy (mutating the state afterwards does not change it) and keeps the same message objects;
  - `restoreSnapshot` round-trips;
  - `view()` is read-only by type, and at runtime returns a fresh frozen array or the internal array behind `ReadonlyArray`. Pick one and test it.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with ONE internal `Array<{ message: ModelMessage; seq: number | null }>`.
- [ ] **Step 4:** Run → PASS. Commit: `feat(orchestrator): add ConversationState for aligned messages and seqs`.

### Task 3: `Agent` owns `ConversationState` (orchestrator.ts write sites)

**Files:**
- Modify: `src/orchestrator/orchestrator.ts`. It has the A and B write sites listed in the spec inventory: 933, 1218, 1494-1518, 1549-1560, 1651-1658, 1690/1714, 1901-1910, 3170-3172, 3221-3258, 3440, 3670, 3730-3799, 5361-5412, 5644, 5721-5906, 5953-6185, 6991.
- Test: Task 1 tests plus the existing orchestrator tests.

**Interfaces:**
- Consumes: `ConversationState` (Task 2).
- Produces:
  - `Agent` holds `private conversation: ConversationState`. The `messages` and `messageSeqs` fields are removed.
  - Public `getMessages()` returns `this.conversation.view()`, so its return type becomes `ReadonlyArray<ModelMessage>`. Callers that pass it on must accept a ReadonlyArray; adjust their types.
  - Public `setMessages(m)` → `conversation.replaceAll(m)`.
  - Test-only accessor `getConversationForTest(): ConversationState`, marked `/** @testonly */`.

- [ ] **Step 1:** Migrate each orchestrator.ts write site to the matching method. Use `restore` for loads, `rebuild` for the budget pass, `markInterrupted` logic via `lastIndexOf` + `insertAt`, and `snapshot`/`restoreSnapshot` for fork/seed/rollback and retry. Use `insertAt` and `removeAt` where the code uses `splice`.
- [ ] **Step 2:** Migrate tests that poke `(agent as any).messages` / `.messageSeqs` (about 30 in `sub-session-delegation.test.ts`, plus the ones in `completion-scope-runtime.test.ts`, `ideal-run-persistence.test.ts` and `sub-session-realdb.test.ts`) to `getConversationForTest()`.
- [ ] **Step 3:** Run Task 1 tests, `bunx vitest run src/orchestrator` and `bunx tsc --noEmit`. All must pass, except for Task 1's `it.fails` proofs, which still fail.
- [ ] **Step 4:** Commit: `refactor(orchestrator): agent owns a ConversationState`.

### Task 4: Deps write sites and proven fixes (message-processor, session-guidance, tool-engine)

**Files:**
- Modify: `src/orchestrator/message-processor.ts` (1111-1118, 1604/1626/1655 `deps.setMessages`, 1673/1702, 1715, 1750), `src/orchestrator/session-guidance.ts`, `src/orchestrator/tool-engine.ts` (455-456 deps, 1895, the D-list sites, 5130-5140, 5306-5307), and the deps wiring at `orchestrator.ts:6309-6311` and `:6477`.
- Test: Task 1 tests.

**Interfaces:**
- Consumes: `ConversationState`.
- Produces:
  - The deps expose `conversation: ConversationState` instead of the two raw arrays.
  - `deps.setMessages(m)` becomes a call that keeps seqs when the length and identity are preserved (vision strip returns new objects), and otherwise nulls them. Base this on the Task 1 `deps-setMessages` result.
  - `refreshSessionGuidance` and `refreshRecallNag` take the state.

- [ ] **Step 1:** Migrate every C-list and D-list site. For each D-list site, apply the ledger ruling made from its Task 1 proof:
  - proven misaligned → fix it (either `append(m, null)`, or remove the transient message before `appendCompletedTurn`, whichever preserves the model-facing behaviour);
  - harmless → plain `append(m, null)` with identical behaviour.
- [ ] **Step 2:** Flip each Task 1 `it.fails` proof to `it`. They must pass now.
- [ ] **Step 3:** Run Task 1 tests, `bunx vitest run src/orchestrator src/workflow` and `bunx tsc --noEmit`.
- [ ] **Step 4:** Commit: `fix(orchestrator): keep seqs aligned for mid-turn messages`. If no site was misaligned, use `refactor(orchestrator): route mid-turn writes through ConversationState`.

### Task 5: Escaped references, invariant, P0-1 minors

**Files:**
- Modify: `orchestrator.ts:844`, `:4158` (council), `:2106`, `:2139`, `:3292` (WorkingContext); `src/ui/use-app-logic.tsx` (`getMessages()` → `deliberateCompact`, ~4929/5527/6451); `src/storage/transcript.ts` (`persistMessageWriteAhead`); `src/orchestrator/__tests__/user-write-ahead-failure.test.ts`.
- Test: `src/orchestrator/__tests__/conversation-escaped-views.test.ts`; additions in `message-write-ahead.test.ts`.

**Interfaces:**
- Produces:
  - The council and `WorkingContext` receive `conversation.view()`, or `snapshot().messages` where they keep it across `await`s.
  - The UI `/compact` path passes `getMessages()`, which is now a read-only view, and sets the result through `setMessages`.
  - A dev-mode invariant `assertAligned()` runs after each `ConversationState` mutation when `process.env.NODE_ENV !== "production"`. It is a cheap length check.
  - `persistMessageWriteAhead` returns `false` when `changes === 0`.

- [ ] **Step 1: Write failing tests:**
  - `escaped-views`: a snapshot taken before a mutation does not change after it;
  - `persistMessageWriteAhead` returns `false` on an ignored insert (a pre-existing row at that seq);
  - the steer-before-user ordering after a write-ahead failure is pinned by a test, with a comment that documents it.
- [ ] **Step 2:** Implement. Move the `try` in `user-write-ahead-failure.test.ts` so setup failures still restore cwd and env.
- [ ] **Step 3:** Run the tests, `bunx vitest run src/orchestrator src/storage src/ui` and `bunx tsc --noEmit`.
- [ ] **Step 4:** Commit: `fix(orchestrator): read-only conversation views and seq-ownership guard`.

### Task 6: Full gate

- [ ] **Step 1:** Run all of these:
  - `bunx tsc --noEmit`
  - `bunx vitest run --maxWorkers=4`
  - `bunx vitest -c vitest.harness.config.ts run tests/harness/ --maxWorkers=4`
  - `bun run lint:silent-catch`
  - `bun run lint:hardcoded-ids`
  - `bun run lint:harness-skips`
  - `bun run lint:semantic`
  - `bun run build`

  Expected: everything exits 0 with 0 failed.
- [ ] **Step 2:** `grep -n "messageSeqs\|private messages" src/orchestrator/orchestrator.ts` → no field declarations remain.
