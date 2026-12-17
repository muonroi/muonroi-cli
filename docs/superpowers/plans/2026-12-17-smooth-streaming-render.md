# Smooth Streaming Render (Codex-style) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Streamed assistant text is released the way Codex CLI releases it,
and the user can scroll freely while the agent streams.

- Lines are committed at newlines and released one per tick, with Codex's
  catch-up policy.
- The unfinished line is a live preview.
- Finished blocks are never re-rendered.

**Architecture:** The design has three layers.

- **Engine** (`src/ui/streaming/`, no React): a pure state machine. It holds
  a collector (committed source vs. pending line), a queue of committed
  lines and the Codex catch-up policy, and is driven by an injected clock.
- **Renderer:** `<Markdown>` splits its source into block sources and renders
  each through a `React.memo` chunk. A block that did not change is never
  re-rendered. This works because the custom parser is line-based: every line
  outside a code fence is its own block.
- **Glue:** `use-app-logic.tsx` feeds deltas into an engine and runs a tick
  timer only while the engine is busy. The scroll path stops forcing the view
  to the bottom.

**Tech Stack:** Bun, TypeScript, React 19, `@opentui/core`/`@opentui/react`
0.1.107, vitest, and the agent harness (`tests/harness`).

**Spec:** `docs/superpowers/specs/2026-12-17-smooth-streaming-render-design.md`
(read it first). Codex reference: `codex-rs/tui/src/streaming/` @ `ad154261`,
cloned read-only at
`C:/Users/phila/AppData/Local/Temp/codex-src-render/codex`.

## Global Constraints

- Codex catch-up constants, verbatim:
  - `ENTER_QUEUE_DEPTH_LINES = 8`
  - `ENTER_OLDEST_AGE_MS = 120`
  - `EXIT_QUEUE_DEPTH_LINES = 2`
  - `EXIT_OLDEST_AGE_MS = 40`
  - `EXIT_HOLD_MS = 250`
  - `REENTER_CATCH_UP_HOLD_MS = 250`
  - `SEVERE_QUEUE_DEPTH_LINES = 64`
  - `SEVERE_OLDEST_AGE_MS = 300`
- Preview of the unfinished line is ON by default (user choice "2").
  - `MUONROI_STREAM_PREVIEW=0` hides it.
  - The preview is bounded to the last `MAX_PREVIEW_BYTES = 8192` chars of the
    pending line.
- `MUONROI_STREAM_SMOOTH=0` turns off only the engine path (queue, tick,
  preview gating). It does not undo the scroll fix, the PageUp/PageDown
  change or `targetFps: 60`.
- Commit tick interval = renderer frame interval = `16` ms (`targetFps: 60`).
  The timer runs only while the engine is not idle.
- Display transforms in the stream equal the saved-message transforms:
  `sanitizeContent`, then `delegationNotificationForDisplay`, then
  `hideLegacyCompletionReceipts`, then `stripStrayModelMacros`, then
  `stripInvisibleChars`.
  - A stream whose transformed text starts with `{` renders nothing until
    final (the `StructuredResponseView` case).
- No table holdback. No math/mermaid. Telegram path unchanged. Reasoning
  display unchanged.
- Project rules:
  - core dirs never import `src/ui`;
  - no silent catch (every catch logs module + operation + message);
  - no hardcoded model/provider ids;
  - new user-visible element gets `<Semantic id role>` + a harness spec;
  - run `bun run lint:semantic` and `lint:harness-skips`;
  - commits are Conventional Commits and end with:
    ```
    Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
    Claude-Session: https://claude.ai/code/session_01DtoU2rm3jWBj4wRhBzfRAE
    ```
- Worktree: `C:/Users/phila/AppData/Local/Temp/muonroi-smooth-streaming`,
  branch `feat/smooth-streaming`.
  - Run `bun install --frozen-lockfile` once.
  - Never junction/symlink `node_modules`.

## Review Focus

1. **A `\r\n` split across two deltas** (`"...a\r"` + `"\nb"`). It must
   commit exactly one line `"...a"`, with no stray `\r` and no blank line.
   (Task 1 test `crlf split across deltas`)
2. **A stream that ends without a trailing newline**, or is interrupted with
   Esc mid-line. `finish()` must release the pending tail so the saved text
   equals everything received. (Task 3 test `finish releases pending tail`)
3. **A tool call mid-answer** (`flushPendingAssistantMessage` runs while the
   queue still holds lines). The saved entry must contain all received text
   exactly once, and the stream area must clear. (Task 5 test
   `flush during backlog saves everything once`)
4. **One huge line without newline** (20 000 chars). The preview shows at most
   8192 chars, and per-tick cost does not grow quadratically (push of 20 000
   single-char deltas < 500 ms). (Task 3 test `long single line is bounded`)
5. **The user scrolls up 1 row while streaming.** The viewport must not move
   on the next updates, and the pill must count new output. (Task 7 harness
   test `one-row scroll-up is respected`)

---

### Task 1: Stream collector

**Files:**
- Create: `src/ui/streaming/collector.ts`
- Test: `src/ui/streaming/__tests__/collector.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export class StreamCollector {
    push(delta: string): string[];
    pending(): string;
    takePending(): string;
    reset(): void;
  }
  ```
  - `push` returns newly completed lines without `\n`, with a trailing `\r`
    removed.
  - `takePending` returns the pending text and clears it.

- [ ] **Step 1: Write failing tests** `collector.test.ts`:
  - `push("ab")` → `[]`, `pending()==="ab"`.
  - `push("c\nd")` → `["abc"]`, `pending()==="d"`.
  - `push("x\n\ny\n")` → `["x","","y"]`.
  - `crlf split across deltas`: `push("a\r")` → `[]`, then `push("\nb")` →
    `["a"]`, `pending()==="b"`.
  - `takePending()` returns `"b"` then `pending()===""`.
- [ ] **Step 2:** `bunx vitest run src/ui/streaming/__tests__/collector.test.ts`
  → FAIL (module not found).
- [ ] **Step 3:** Implement `StreamCollector`. Keep a `pendingBuf` string and
  split only the newly appended text plus the old pending text, so the cost
  is O(delta).
- [ ] **Step 4:** Re-run → PASS.
- [ ] **Step 5:** Commit:
  `feat(ui): stream collector for newline-gated commits`.

### Task 2: Codex catch-up policy

**Files:**
- Create: `src/ui/streaming/commit-policy.ts`
- Test: `src/ui/streaming/__tests__/commit-policy.test.ts`

**Interfaces:**
- Produces:
  - The constants in Global Constraints, exported with the same names.
  - ```ts
    export type DrainPlan = { kind: "single" } | { kind: "batch" };
    export class CommitPolicy {
      decide(s: { depth: number; oldestAgeMs: number }, nowMs: number): DrainPlan;
      get mode(): "smooth" | "catchup";
    }
    ```
  - `batch` means drain the whole queue.

- [ ] **Step 1: Write failing tests.** These mirror Codex `chunking.rs`
  semantics; read it.
  - depth 1, age 0 → `single`, mode smooth.
  - depth 8 → `batch`, mode catchup.
  - age 120 with depth 1 → `batch`.
  - In catchup:
    - depth 2 / age 40 held for < 250 ms → still catchup.
    - Held ≥ 250 ms → smooth.
  - After exiting:
    - depth 8 again within 250 ms → stays `single` (re-entry hold).
    - depth 64 (or age 300) within 250 ms → `batch` (severe bypass).
  - Empty queue (depth 0) → `single`, with no mode change except the exit-hold
    bookkeeping as in Codex.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement as a direct port of the Codex state machine
  (`ChunkingPolicy`), with all time from the `nowMs` argument (no
  `Date.now()` inside).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit:
  `feat(ui): port Codex adaptive catch-up commit policy`.

### Task 3: Stream engine

**Files:**
- Create: `src/ui/streaming/stream-engine.ts`
- Test: `src/ui/streaming/__tests__/stream-engine.test.ts`

**Interfaces:**
- Consumes: `StreamCollector` (Task 1), `CommitPolicy`, `DrainPlan` (Task 2).
- Produces:
  ```ts
  export interface StreamView { released: string; preview: string }
  export const MAX_PREVIEW_BYTES = 8192;
  export class StreamEngine {
    constructor(opts: { now: () => number; preview: boolean });
    push(delta: string): void;
    tick(): boolean;
    finish(): void;
    view(): StreamView;
    isIdle(): boolean;
    fullText(): string;
    reset(): void;
  }
  export function streamPreviewEnabled(): boolean;
  export function streamSmoothEnabled(): boolean;
  ```
  - `push`: committed lines are enqueued with `now()`.
  - `tick`: drains per the policy decision and returns true when the view
    changed.
  - `finish`: releases the whole queue and the pending text into `released`.
  - `view()`:
    - `released` is the released lines joined with `\n`, plus a trailing `\n`
      when at least one line was released and more may follow.
    - `preview` is non-empty only when `opts.preview`, the queue is empty and
      the pending line is non-empty. It holds the last 8192 chars of the
      pending line.
  - `isIdle`: queue empty and the preview is already shown, or preview off.
  - `fullText`: released plus queued plus pending, in arrival order.
  - `streamPreviewEnabled` is false only for `MUONROI_STREAM_PREVIEW=0`.
  - `streamSmoothEnabled` is false only for `MUONROI_STREAM_SMOOTH=0`.

- [ ] **Step 1: Write failing tests** (fake clock `let t=0; now=()=>t`):
  - push `"a\nb\nc\n"` → after 1 tick released `"a\n"`, after 3 ticks
    `"a\nb\nc\n"`.
  - Backlog of 10 lines in one push → the first tick releases all 10
    (catch-up).
  - Preview:
    - push `"hello"` → `view().preview==="hello"` and `released===""`.
    - With `preview:false` the preview stays `""`.
    - The preview is hidden while lines are queued.
  - `finish releases pending tail`: push `"x\ny"`, call `finish()` →
    `released==="x\ny"` and `fullText()==="x\ny"`.
  - `long single line is bounded`: 20 000 pushes of `"z"` complete in < 500 ms
    and `view().preview.length===8192`.
  - `fullText()` always equals the concatenation of every pushed delta with
    CRLF normalised to LF.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Keep `released` as an array plus a cached joined
  string, appending only.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit:
  `feat(ui): Codex-style stream engine (queue, tick, preview)`.

### Task 4: Memoized block rendering in `<Markdown>`

**Files:**
- Modify: `src/ui/markdown-render.tsx` (export the block splitter; keep
  `renderMarkdown` output identical)
- Modify: `src/ui/markdown.tsx`
- Test: `src/ui/__tests__/markdown-chunks.test.tsx`

**Interfaces:**
- Produces:
  - `export function splitBlockSources(content: string): string[]` in
    `markdown-render.tsx`.
    - Each element is the source of one block in the order `parseBlocks`
      sees them: one line, or a whole fenced code block from its opener to
      its closer.
    - An unclosed fence runs to the end.
    - `\r\n` is normalised.
  - `<Markdown content t>` renders `splitBlockSources(content)` as a column of
    `React.memo` chunks.
    - Props: `{ src: string; first: boolean; t: Theme }`.
    - Key: block index.
    - Each chunk renders `renderMarkdown(src, t)` with the heading top margin
      applied only when `!first`.
  - Exported for tests: `export const MarkdownChunk` plus a render counter
    hook, `__markdownChunkRenders` (a test-only counter object, incremented
    in the chunk body).

- [ ] **Step 1: Write failing tests:**
  - `splitBlockSources("a\n\n```ts\nx\n```\nb")` →
    `["a", "", "```ts\nx\n```", "b"]`.
  - An unclosed fence `"p\n```\nq"` → `["p", "```\nq"]`.
  - Output equality: for a corpus (headings, bullets, ordered, quote, hr,
    fenced code, a Vietnamese paragraph, CRLF), the `@opentui/react`
    `testRender` text of `<Markdown content={c}>` equals that of the old
    `renderMarkdown(c)`. Use the existing test-render pattern in
    `src/ui/__tests__/markdown-render.test.ts`.
  - Memo: render `<Markdown content="a\nb">`, then re-render with
    `"a\nb\nc"` → `__markdownChunkRenders` grew by exactly 1 (only `c`).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. The splitter must use the same `FENCE` regex and
  closing rule as `parseBlocks`.
- [ ] **Step 4:** Run the new test file and
  `bunx vitest run src/ui/__tests__/markdown-render.test.ts` → PASS.
- [ ] **Step 5:** Commit:
  `perf(ui): render markdown as memoized blocks so finished blocks never re-render`.

### Task 5: Wire the engine into the main stream path

**Files:**
- Create: `src/ui/streaming/display-transform.ts`
- Create: `src/ui/streaming/use-smooth-stream.ts`
- Modify: `src/ui/use-app-logic.tsx`
  - `flushContent` / `applyLocalAssistantDelta` (around `:3147-3177`)
  - `flushPendingAssistantMessage` (`:3091-3124`)
  - the Esc interrupt path (`:4337-4354`)
- Modify: `src/ui/app.tsx:1755-1759` (the stream area)
- Test: `src/ui/streaming/__tests__/use-smooth-stream.test.ts`,
  `src/ui/streaming/__tests__/display-transform.test.ts`

**Interfaces:**
- Consumes: `StreamEngine`, `streamSmoothEnabled`, `streamPreviewEnabled`
  (Task 3); `<Markdown>` (Task 4).
- Produces:
  - `export function streamDisplayText(raw: string): string`. It applies the
    Global Constraints transform chain in order.
  - `export function isStructuredStream(text: string): boolean`. True when
    the trimmed text starts with `{`.
  - `export function useSmoothStream(opts: { onView: (v: StreamView) => void }): { push(delta: string): void; finish(): string; reset(): void }`.
    - `finish()` returns `fullText()` and stops the timer.
    - The tick timer is a `setInterval(16)`, created on the first non-idle
      push and cleared when `isIdle()` (and on unmount).
- Behaviour:
  - With `streamSmoothEnabled()`:
    - `applyLocalAssistantDelta` calls `push`.
    - `onView` sets `streamContent` to
      `streamDisplayText(view.released + view.preview)`. It sets `""` while
      `isStructuredStream`.
    - `flushPendingAssistantMessage` uses `finish()` as the saved text
      (instead of `contentAccRef`). `contentAccRef` stays updated in parallel
      for the Telegram path and the kill switch.
  - With the switch off: today's 32 ms `flushContent` path is unchanged,
    except the scroll call (Task 7).

- [ ] **Step 1: Write failing tests:**
  - `streamDisplayText` strips a trailing `\confidence{85}` and the legacy
    receipt suffix.
  - `isStructuredStream("  {\"steps\":")` is true.
  - Hook, driven with fake timers (`vi.useFakeTimers`):
    - pushes produce `onView` calls in line order;
    - `flush during backlog saves everything once`: push 10 lines then
      `finish()` → it returns all 10 lines exactly once, and the timer is
      cleared;
    - `reset()` mid-stream leaves no timer running.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the hook and the wiring. In `app.tsx`, wrap the
  stream area in `<Semantic id="stream-live" role="log" name="Streaming reply">`.
- [ ] **Step 4:** Run the new tests and
  `bunx vitest run src/ui` → PASS. Then `bunx tsc --noEmit` → 0 errors.
- [ ] **Step 5:** Commit:
  `feat(ui): release streamed text through the Codex-style engine`.

### Task 6: Detached `/ideal` and `/council` loops

**Files:**
- Modify: `src/ui/use-app-logic.tsx` (the `chunk.type === "content"` branches
  at about `:5662-5671` and `:5974-5982`, and each loop's end and cancel
  points)
- Test: `src/ui/streaming/__tests__/detached-append.test.ts`

**Interfaces:**
- Consumes: `useSmoothStream` (Task 5), or a second `StreamEngine` per loop
  through a small helper.
- Produces:
  ```ts
  export function makeDetachedAppender(opts: { setLast: (text: string) => void; now?: () => number }): { push(d: string): void; finish(): void; dispose(): void }
  ```
  - `setLast` writes the last assistant message content. It creates the
    entry when absent, the same logic as today's updater.
  - It ticks every 16 ms while busy.
  - `finish()` writes the full text.
  - `dispose()` clears the timer.

- [ ] **Step 1: Write failing tests:**
  - pushes are written to `setLast` in order;
  - `finish()` writes exactly the concatenation;
  - `dispose()` stops further writes;
  - with `MUONROI_STREAM_SMOOTH=0`, every push writes immediately (old
    behaviour).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement and wire.
  - Call `finish()` at each loop's done or cancel point.
  - Call `dispose()` in the loop's `finally`.
- [ ] **Step 4:** Run tests → PASS, and `bunx tsc --noEmit`.
- [ ] **Step 5:** Commit:
  `feat(ui): smooth streaming for detached /ideal and /council output`.

### Task 7: Scroll, keys and frame rate

**Files:**
- Modify: `src/ui/use-app-logic.tsx`
  - `flushContent` (`:3150-3159`)
  - `scrollToBottom` / `isPinnedToBottom` (`:1655-1685`)
  - the PageUp/PageDown block (`:6878-6912`)
- Modify: `src/index.ts:423` (`createCliRenderer`)
- Create: `tests/harness/smooth-streaming.spec.ts` plus a mock-llm fixture
  dir `tests/harness/fixtures/smooth-streaming/`
  - many lines, `chunkDelayMs` ≈ 40;
  - see `src/agent-harness/mock-model.ts:79,314-325`.

**Interfaces:**
- Produces: `noteStreamGrowth()` in `use-app-logic.tsx`. It replaces every
  `setTimeout(scrollToBottom, 10)` on the text-streaming path (the engine
  `onView` and the old `flushContent`).
  - It never scrolls.
  - When the user is away from the bottom (the scrollbox `_hasManualScroll`
    is true or not pinned), it engages the lock and updates the pill count.
  - Otherwise it does nothing, because the native `stickyScroll` follows.

- Behaviour:
  - PageUp/PageDown run regardless of composer content. End still requires
    an empty composer.
  - `createCliRenderer` adds `targetFps: 60`.
  - The other soft `scrollToBottom` callers (tool events, structured
    response, askcard) are unchanged.

- [ ] **Step 1: Write the failing harness spec** `smooth-streaming.spec.ts`.
  Use `MUONROI_HARNESS_SCROLL_GEOM=1`. Follow the patterns in
  `tests/harness/scroll-lock.spec.ts`.
  - `lines appear in order`: during the stream, `#stream-live` text is
    always a prefix of the fixture text.
  - `one-row scroll-up is respected`: once content overflows, scroll up 1
    row. The `log` geometry `scrollTop` is unchanged after 5 more chunks and
    the pill is visible.
  - `End resumes following`: End → pinned at bottom on the next chunk.
  - `PageUp works with text in composer`: type `"abc"`, then PageUp →
    `scrollTop` decreased and composer value still `"abc"`.
- [ ] **Step 2:**
  `bunx vitest -c vitest.harness.config.ts run tests/harness/smooth-streaming.spec.ts`
  → FAIL.
- [ ] **Step 3:** Implement `noteStreamGrowth`, the key change and
  `targetFps`.
- [ ] **Step 4:** Re-run the spec, `scroll-lock.spec.ts` and `scroll.spec.ts`
  → PASS.
- [ ] **Step 5:** Commit:
  `fix(ui): let the user scroll while streaming (no forced bottom), PageUp/Down with composer text, 60 fps`.

### Task 8: Full gate and live check

**Files:** none new. Fix whatever the gate finds, in the task that owns the
code.

- [ ] **Step 1:** In the worktree, run:
  - `bunx tsc --noEmit`
  - `bunx vitest run --maxWorkers=4`
  - `bunx vitest -c vitest.harness.config.ts run tests/harness/ --maxWorkers=4`
  - `bun run lint:silent-catch`
  - `bun run lint:hardcoded-ids`
  - `bun run lint:harness-skips`
  - `bun run lint:semantic`
  - `bun run build`

  Expect: all exit 0 and 0 failed tests.
- [ ] **Step 2:** Self-verify the watched UI surfaces:
  `bun run src/index.ts self-verify --since origin/develop --max 4` → no
  failures.
- [ ] **Step 3 (controller, live, OpenAI subscription):** Run one real reply
  of about 60 lines through the MCP harness. Record React commits per
  released line and confirm visually: lines appear in order, finished lines
  never change, and PageUp mid-stream holds position.
