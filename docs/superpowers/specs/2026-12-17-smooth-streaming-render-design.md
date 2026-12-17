# Smooth streaming render (Codex-style) — design

Date: 2026-12-17 · Branch: `feat/smooth-streaming` (from develop `85e17262`)

## Intent and why

While the agent streams an answer, the TUI repaints the reply character by
character. The user finds it jittery and hard on the eyes. They want the reply
to appear the way Codex CLI shows it, and they want to scroll up and read
while the agent is still writing. The user's instruction: "cứ làm như codex"
(do it the way Codex does).

## What happens today (read from code, 2026-12-17)

- `use-app-logic.tsx:3162-3175` appends each text delta to a ref. A 32 ms
  leading- and trailing-edge throttle then calls
  `setStreamContent(fullAccumulatedString)` and `setTimeout(scrollToBottom, 10)`.
- `app.tsx:1755` renders `<Markdown content={streamContent}>`.
  `markdown-render.tsx:253` re-parses the whole string on every flush. Blocks
  are keyed by index and rebuilt wholesale, so lines already on screen can
  change style or height when a fence, `**` or list closes.
- The OpenTUI renderer runs at the default `targetFps = 30`. Nothing overrides
  it (`src/index.ts:423`). The 32 ms flush beats against the 33 ms frame.
- Scrolling: `<scrollbox stickyScroll stickyStart="bottom">`
  (`app.tsx:1437`).
  - OpenTUI already stops following once the user scrolls up
    (`_hasManualScroll`).
  - However, every flush calls our soft `scrollToBottom`. It snaps back
    whenever the view is within 2 rows of the bottom
    (`isPinnedToBottom`, `use-app-logic.tsx:1655`).
  - PageUp/PageDown work only when the composer is empty
    (`:6878-6912`).

## How Codex does it (codex-rs/tui @ ad154261)

**Two regions per stream** (`streaming/controller.rs:1-43`):

- **Stable region.** Lines committed only once a `\n` arrives
  (`markdown_stream.rs`, `push_delta` :150-180).
- **Tail.** The last unfinished top-level block plus a bounded preview of the
  unterminated line (`prose_preview.rs`, `MAX_PREVIEW_BYTES = 8192`). The tail
  is redrawn on each change. Stable lines are never redrawn.

**Line queue drained by a commit tick** (`streaming/chunking.rs`,
`commit_tick.rs`):

- Smooth mode releases one line per tick. The tick equals the frame interval
  (8.33 ms at 120 fps).
- Catch-up mode releases the whole queue at once:
  - Enter when queue depth is `>= 8` lines or the oldest line is `>= 120 ms`
    old.
  - Exit when depth `<= 2` and age `<= 40 ms`, held for `250 ms`.
  - Re-entry cooldown is `250 ms`. It is bypassed when severe (`>= 64` lines
    or `>= 300 ms`).

**Holdback.** A pipe table, from its header onward, stays in the tail until
its block closes (`table_holdback.rs`), because a later row can change column
widths. An open code fence is tracked incrementally.

**Finalize.** Re-render from the full raw source and emit only lines not yet
emitted (`controller.rs:218-231`). Nothing is lost.

**Owned transcript mode** (alt-screen, which is what we have):

- Follow state is `Latest` or `Reading(anchor)`. Scrolling up enters
  `Reading`. Scrolling to the bottom row, `Esc`, or "jump to latest" resumes
  following.
- New output while reading sets `unseen_activity`, which drives a "jump to
  latest" control (`transcript_view.rs:785, 833-912`).

**Frames** are coalesced to at most 120 fps (`frame_requester.rs`,
`frame_rate_limiter.rs`).

Other CLIs were read for comparison: opencode (OpenTUI, same as us), crush,
and gemini-cli. None of them gate on lines. All three avoid re-rendering
finished blocks and do not force scroll-to-bottom per update. Notes are in
the session scratchpad `render-research/`.

## Goals

1. Streamed assistant text follows Codex's model:
   - Committed lines enter a queue and are released one per tick, with
     Codex's catch-up policy and constants.
   - The unfinished line is shown as a disposable preview (as in Codex).
   - Committed lines are never re-rendered or reflowed.
2. The user can scroll up at any time while streaming. The view stays still
   while new output arrives.
   - A "jump to latest" control shows unseen output (reuse the existing
     scroll-lock pill).
   - End, the pill, or scrolling back to the bottom resumes following.
3. PageUp/PageDown scroll the transcript even when the composer holds text.
4. The final rendered message is identical to rendering the full text once.
   No text is dropped, duplicated or reordered.
5. Less work per frame: no whole-string re-parse per flush.

## Non-goals

- Codex's Terminal mode, which writes history into the terminal's native
  scrollback. We stay in the alt-screen scrollbox.
- Switching to OpenTUI's built-in `<markdown streaming>`. It was replaced
  earlier by our renderer because conceal and tree-sitter were unreliable, so
  we keep the custom renderer.
- Math or mermaid holdback (we do not render them).
- The Telegram bridge path.
- Reasoning/thinking display. It keeps its current 150 ms throttle. The
  builder may route it through the same pipeline only if that is trivial.

## Anti-goals (failure even if it "works")

- Visible lag. Text must not sit in the queue longer than Codex's catch-up
  bounds allow (about 120 ms for the oldest line before catch-up drains
  everything).
- Lines already shown jump, re-style or change height while streaming
  (except the tail block, as in Codex).
- The final message differs from the full-text render.
- The user is pulled back to the bottom after scrolling up.
- CPU per streamed line rises compared with today.

## Constraints

- React 19, OpenTUI `@opentui/core` 0.1.107, custom markdown renderer
  (`src/ui/markdown-render.tsx`).
- `src/ui` must not be imported by core directories.
- Every new user-visible element gets a `<Semantic id role …>` wrapper and a
  `tests/harness/*.spec.ts`.
- Run self-verify on watched surfaces. No silent catch. No hardcoded
  model/provider ids.
- Kill switches:
  - `MUONROI_STREAM_SMOOTH=0` restores today's behaviour.
  - `MUONROI_STREAM_PREVIEW=0` hides the unfinished-line preview, for users
    who prefer whole lines only.

## Design (decided)

1. **Pure stream engine (no React)** in a new `src/ui/streaming/` module:
   - `collector`: appends deltas and splits committed source (up to the last
     `\n`) from the pending tail.
   - `stable/tail split` over our markdown block parser:
     - Completed top-level blocks form the stable region.
     - The last block, the pending line and any open pipe table form the
       tail.
     - An open code fence commits its completed lines but keeps the fence
       open.
   - `queue + policy`: the Codex catch-up state machine with the constants
     above, driven by an injected clock.
   - `finalize`: on stream end, flush all remaining source, and assert that
     the emitted output equals a single full render.
2. **Tick.**
   - A commit timer runs only while the queue is non-empty or a stream is
     active. It ticks at the renderer frame interval.
   - Raise `targetFps` to 60 (`createCliRenderer`, `src/index.ts:423`), the
     same as opencode.
   - Stop the timer when idle, as Codex does.
3. **Render.**
   - The streaming message becomes a list of memoized stable blocks
     (`React.memo`, keyed by stable block index plus source hash) plus one
     tail element.
   - React state receives only newly released stable blocks and the current
     tail, never the full string per tick.
4. **Scroll.**
   - Remove the per-flush `setTimeout(scrollToBottom, 10)` from the text
     path. Following is left to the scrollbox's `stickyScroll` /
     `_hasManualScroll` (as opencode does).
   - The pill shows unseen output while reading.
   - End, the pill, or reaching the bottom resumes following.
   - Fix the 2-row tolerance so a small upward scroll is respected.
5. **Keys.** PageUp/PageDown scroll the transcript regardless of composer
   content. Other bindings are unchanged.

## Testing

- **Unit (fake clock):**
  - collector splits;
  - catch-up enter/exit/hold/severe transitions with Codex's numbers;
  - the finalize invariant ("emitted == full render") over a corpus
    (paragraphs, lists, code fences, tables, CRLF, Vietnamese text, a long
    line without newline);
  - stable blocks are not re-rendered (render counter).
- **Harness** (mock-llm with slow chunked deltas):
  - committed lines appear in order;
  - a PageUp mid-stream keeps `scrollTop` unchanged across later updates and
    shows the pill;
  - End resumes following;
  - PageUp works with text in the composer.
  - Use the existing `MUONROI_HARNESS_SCROLL_GEOM=1` geometry.
- **Measure** before and after: React commits per streamed line and frame
  time, on one live reply (OpenAI subscription).

## Decisions after the builder check (2026-12-17)

- **Unfinished-line preview stays ON by default, exactly as in Codex.** This
  is the user's choice ("2"). Codex refreshes the preview on every delta
  (`controller.rs:142-181`, `prose_preview.rs` advances `safe_len` to
  `source.len()`), so the current line still grows, paced by the frame
  rate. The user accepted this knowing that long single-line paragraphs
  will keep growing in place.
  - `MUONROI_STREAM_PREVIEW=0` hides the preview. Its commit unit is a
    newline only.
  - No sentence-boundary unit is added (it is not in Codex).
- **`/ideal` and `/council` detached loops are in scope** (my call). They
  append every chunk straight into the last message via `setMessages`, with
  no throttle (`use-app-logic.tsx:5662-5671`, `5974-5982`). The engine
  therefore drives a message entry that grows in place as well as the
  main stream area.
- **No table holdback** (my call). Our renderer has no pipe-table support:
  `|a|b|` rows render as paragraph lines, so they never reflow. Holding them
  back would only add lag. Rendering tables as tables is out of scope.
- **The stream view applies the same display steps as the saved message**
  (my call), so nothing visibly changes when the stream is saved by
  `flushPendingAssistantMessage`. Those steps are `sanitizeContent`,
  `stripStrayModelMacros` and `delegationNotificationForDisplay`.
  - A reply whose source starts as structured JSON (the
    `StructuredResponseView` case) is not streamed line by line. It shows
    when final, as today.
  - The legacy-receipt suffix hider runs at finalize only.
  - The "emitted == full render" invariant compares against the same
    transformed source.
- **Kill switch scope** (my call). `MUONROI_STREAM_SMOOTH=0` turns off only
  the commit engine (queue, tick, stable/tail split). The scroll fix,
  PageUp/PageDown and `targetFps` 60 always ship, because they are bug
  fixes.

## Left to the builder

- Exact module/file split inside `src/ui/streaming/`, and hook naming.
- How the tail element renders the preview inside the custom renderer.
- Whether reasoning reuses the pipeline (only if trivial).
- Mid-stream width change: follow Codex `set_width` (re-render once from raw
  source, keep the emitted count).
