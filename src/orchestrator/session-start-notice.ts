// One job: sanitize, bound and tag a SessionStart hook's output, and find the
// tagged system message across a compaction (compaction-runner.ts carries it).
// Moved unchanged from message-processor.ts, which re-exports every export.

import type { ModelMessage } from "ai";

/**
 * Stable marker prefix for the SessionStart-hook system message (round 2,
 * G1 HIGH). `--resume` rehydrates `deps.messages` from the session's
 * persisted transcript BEFORE this function ever runs, but
 * `getSessionStartHookFired()` is a per-PROCESS flag — it resets on every
 * new process, including a resumed one. Firing the hook again on resume is
 * correct (the `SessionStartHookInput.source: "resume"` already reflects
 * this), but appending ANOTHER copy of this system message on top of the
 * one already sitting in the rehydrated history is not — the model would
 * see the same briefing twice. Tagged so the injection site can find and
 * REPLACE a prior copy instead of appending a second one.
 *
 * Exported (round 3, MEDIUM) so orchestrator.ts's compaction step can carry
 * this ONE message verbatim across a summarization pass — see its own
 * comment at the compaction call site: compaction's kept-tail window has no
 * reason to know about this tag, so a tagged message that fell outside the
 * kept window used to be summarized away like any other old message,
 * leaving nothing for a later --resume to find and replace.
 */
export const SESSION_START_SYSTEM_TAG = "[SessionStart hook output]";

/**
 * Round 12c — hard cap on the RAW input scanned by `sanitizeHookOutput`,
 * applied BEFORE the single linear pass below runs. Independent of, and
 * ahead of, `formatSessionStartHookNotice`'s OWN 16 KB bound on the
 * SANITIZED result: a huge amount of raw escape-sequence noise can
 * sanitize down to well under 16 KB, so that later bound alone cannot cap
 * the scanning cost here. 256 KB keeps even an adversarial multi-MB hook
 * output a sub-millisecond scan.
 */
const HOOK_OUTPUT_RAW_CAP = 256 * 1024;

/**
 * Round 12d — backs a slice-end index off by one when the code unit AT
 * `end - 1` is a HIGH surrogate (0xD800-0xDBFF): cutting there would leave
 * that lone high surrogate as the last kept code unit, which renders as
 * U+FFFD instead of whatever emoji/astral character it was one half of.
 * Used at BOTH truncation points that can slice hook-output text mid-pair
 * — `sanitizeHookOutput`'s raw-input cap below, and
 * `formatSessionStartHookNotice`'s post-sanitize 16 KB bound — so an emoji
 * straddling either boundary is dropped whole rather than split in half.
 */
function unicodeSafeSliceEnd(str: string, end: number): number {
  if (end > 0 && end <= str.length) {
    const last = str.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) return end - 1;
  }
  return end;
}

function isCsiParamOrIntermediate(c: number): boolean {
  return c >= 0x20 && c <= 0x3f;
}

function isCsiFinalByte(c: number): boolean {
  return c >= 0x40 && c <= 0x7e;
}

/**
 * Consumes a CSI body (parameter/intermediate bytes 0x20-0x3F, up to and
 * including a final byte 0x40-0x7E) starting at `start` — the index right
 * AFTER the CSI introducer (`ESC [` or the single 8-bit byte `0x9B`) has
 * already been dropped. Returns the index to resume the main scan at.
 *
 * On ABORT (a byte outside both ranges, or running off the end before a
 * final byte), that byte is NOT consumed here — the caller resumes its own
 * dispatch at the returned index, so an aborted CSI attempt only ever
 * costs the (already-dropped) introducer; the byte that caused the abort
 * gets ordinary treatment (kept if plain text, dropped if a control byte,
 * or the start of a fresh escape attempt if it is itself ESC/a C1 byte).
 */
function consumeCsiBody(src: string, start: number): number {
  const len = src.length;
  let j = start;
  while (j < len) {
    const c = src.charCodeAt(j);
    if (isCsiFinalByte(c)) return j + 1;
    if (isCsiParamOrIntermediate(c)) {
      j++;
      continue;
    }
    return j; // abort — resync here, byte left untouched
  }
  return j; // ran off the end mid-CSI
}

/**
 * Consumes a control-string body (OSC/DCS/SOS/PM/APC) starting at `start`
 * — the index right after the introducer has already been dropped.
 * `bellTerminates` is true only for OSC (a bare BEL also ends it, in
 * addition to ST); DCS/SOS/PM/APC end ONLY at ST.
 *
 * Reaching `\r` or `\n` BEFORE any terminator ends the string right
 * there, WITHOUT consuming the newline — the caller's own `\r`/`\n`
 * handling then applies to it on the next iteration, so damage from an
 * unterminated (or malformed, terminator-free) control string is capped
 * to the ONE line it started on, never anything past it.
 */
function consumeControlStringBody(src: string, start: number, bellTerminates: boolean): number {
  const len = src.length;
  let j = start;
  while (j < len) {
    const c = src.charCodeAt(j);
    if (c === 0x9c) return j + 1; // 8-bit ST
    if (c === 0x1b && src.charCodeAt(j + 1) === 0x5c) return j + 2; // 7-bit ST (ESC \)
    if (bellTerminates && c === 0x07) return j + 1; // BEL — OSC only
    if (c === 0x0a || c === 0x0d) return j; // newline first — resync here, undropped
    j++;
  }
  return j; // ran off the end mid-string
}

/**
 * Round 12b (F2 residual, MED) / Round 12c (rewrite) — strips ANSI escape
 * sequences (CSI, the OSC/DCS/SOS/PM/APC control strings, and other
 * Fe/Fs/Fp/charset-designation forms — both the 7-bit `ESC`-prefixed and
 * 8-bit C1 encodings of each) and C0/C1 control characters (except `\n`
 * and `\t`) from a SessionStart hook's raw stdout before it is ever
 * bounded or rendered. The TUI log is not a terminal emulator: an
 * unsanitized colour code, a cursor-move/clear-screen sequence, an OSC
 * window-title/hyperlink sequence, or a bare `\r` "progress bar" overwrite
 * would corrupt the log's own rendering or hide/replace text already
 * printed above it, and a NUL byte can break assumptions elsewhere in
 * string handling entirely.
 *
 * Rewritten (round 12c) as a SINGLE linear pass over UTF-16 code units —
 * no regex, no backtracking — after the refuter found the original
 * regex-based version's OSC pattern (`\x1B\][\s\S]*?(?:\x07|\x1B\\)`) was
 * O(n²) (a lazy `[\s\S]*?` inside a `.replace` re-scans from every
 * possible OSC-introducer position), hanging for minutes on ~1 MB of
 * repeated introducers in a call this codebase makes SYNCHRONOUSLY in
 * pre-stream — directly blocking the event loop. The state machine below
 * visits each input position a small constant number of times regardless
 * of content (an "abort" always resumes strictly past where the failed
 * attempt's own scan stopped), so it is O(n) even on adversarial input;
 * `HOOK_OUTPUT_RAW_CAP` bounds `n` itself as a second, independent belt.
 *
 * The regex rewrite also closed three smaller gaps the original missed:
 * an unterminated (or BEL-typo'd) OSC no longer eats legitimate text past
 * its own line (`consumeControlStringBody`'s newline-first rule); DCS/PM/
 * APC bodies are now actually stripped, not just their introducer; and
 * the 8-bit C1 CSI introducer (`0x9B`) no longer leaks its own params and
 * final byte once the introducer itself is gone.
 *
 * Because this scans by UTF-16 CODE UNIT, not byte, Unicode text round-
 * trips unchanged: every control/escape byte class checked below sits at
 * or below `0x9F`, while surrogate pairs (emoji, most CJK-supplementary
 * text) start at `0xD800` and precomposed Vietnamese/Latin-Extended text
 * sits at `0xA0` and up — neither can ever be mistaken for a control byte
 * or an escape introducer.
 *
 * `\r\n` is normalised to `\n`; a bare `\r` is dropped (not emulated —
 * this is plain text being rendered into a log, not a terminal).
 */
export function sanitizeHookOutput(raw: string): string {
  const src = raw.length > HOOK_OUTPUT_RAW_CAP ? raw.slice(0, unicodeSafeSliceEnd(raw, HOOK_OUTPUT_RAW_CAP)) : raw;
  const len = src.length;
  let out = "";
  let i = 0;

  while (i < len) {
    const c = src.charCodeAt(i);

    // --- \r / \r\n normalisation ---
    if (c === 0x0d) {
      if (src.charCodeAt(i + 1) === 0x0a) {
        out += "\n";
        i += 2;
      } else {
        i += 1; // bare \r dropped
      }
      continue;
    }
    if (c === 0x0a || c === 0x09) {
      out += src[i];
      i += 1;
      continue;
    }

    // --- 7-bit ESC-prefixed sequences ---
    if (c === 0x1b) {
      const b1 = src.charCodeAt(i + 1);
      if (b1 === 0x5b) {
        // CSI: ESC [
        i = consumeCsiBody(src, i + 2);
        continue;
      }
      if (b1 === 0x5d) {
        // OSC: ESC ]
        i = consumeControlStringBody(src, i + 2, true);
        continue;
      }
      if (b1 === 0x50 || b1 === 0x58 || b1 === 0x5e || b1 === 0x5f) {
        // DCS (ESC P) / SOS (ESC X) / PM (ESC ^) / APC (ESC _)
        i = consumeControlStringBody(src, i + 2, false);
        continue;
      }
      if (b1 >= 0x28 && b1 <= 0x2f) {
        // Charset designation: ESC + intermediate(0x28-0x2F) + one final byte.
        i = i + 2 < len ? i + 3 : i + 2;
        continue;
      }
      if (b1 >= 0x30 && b1 <= 0x7e) {
        // Other 2-byte Fe/Fs/Fp escape sequence (reset, save/restore cursor, etc.).
        i += 2;
        continue;
      }
      // Abort: nothing recognizable follows (end of input, or another
      // control byte) — drop just the lone ESC, resync at b1 untouched.
      i += 1;
      continue;
    }

    // --- 8-bit C1 control codes (single code unit each) ---
    if (c === 0x9b) {
      i = consumeCsiBody(src, i + 1);
      continue;
    }
    if (c === 0x9d) {
      i = consumeControlStringBody(src, i + 1, true);
      continue;
    }
    if (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
      i = consumeControlStringBody(src, i + 1, false);
      continue;
    }
    if (c >= 0x80 && c <= 0x9f) {
      // Any other C1 control code, including a lone/out-of-context ST (0x9C).
      i += 1;
      continue;
    }

    // --- remaining C0 (ESC already handled above) — dropped ---
    if (c <= 0x1f) {
      i += 1;
      continue;
    }

    // --- ordinary text: ASCII/Latin/Vietnamese/surrogate pairs/etc. ---
    // Round 12d — a HIGH surrogate is only kept paired with a valid
    // following LOW surrogate; either half showing up alone (a genuinely
    // malformed input, or exposed by `unicodeSafeSliceEnd` backing a cut
    // off by one and leaving the OTHER half dangling) renders as U+FFFD,
    // so a lone surrogate of either kind is dropped rather than emitted.
    if (c >= 0xd800 && c <= 0xdbff) {
      const c2 = src.charCodeAt(i + 1);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        out += src[i] + src[i + 1];
        i += 2;
      } else {
        i += 1; // lone high surrogate — dropped
      }
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) {
      i += 1; // lone low surrogate — dropped
      continue;
    }

    out += src[i];
    i += 1;
  }

  return out;
}

/**
 * Round 12 (F2/G14) — bound (default 16 KB) on how much of a SessionStart
 * hook's stdout/additionalContext gets rendered into the TUI's content
 * stream, per the FRAMEWORK's own "ON SESSION START" contract ("run the
 * briefing script and print its output as is"). Without a bound, a
 * misbehaving or verbose hook script could flood the very first turn's
 * output with an unbounded amount of text before the model's own answer
 * even starts. Prefixed with `SESSION_START_SYSTEM_TAG` (the SAME marker
 * used for the model-facing tagged system message, message-processor.ts's
 * round-2 G1 fix) so it reads as a distinct notice item in the log, not
 * indistinguishable assistant prose.
 *
 * Round 12b (F2 residual, MED): each context is run through
 * `sanitizeHookOutput` BEFORE trimming/joining/bounding — see that
 * function's doc comment for why the ordering (sanitize, then truncate)
 * is what makes "no dangling ESC survives truncation" true unconditionally.
 *
 * Returns `null` when there is nothing to show (every context was blank).
 * Pure — exported for direct testing without needing to drive a whole turn.
 */
export function formatSessionStartHookNotice(contexts: readonly string[], maxChars = 16_384): string | null {
  const joined = contexts
    .map((ctx) => sanitizeHookOutput(ctx).trim())
    .filter((ctx) => ctx.length > 0)
    .join("\n");
  if (!joined) return null;
  const body =
    joined.length > maxChars
      ? // Round 12d: `unicodeSafeSliceEnd` keeps this cut from landing
        // between the two halves of a surrogate pair (an emoji straddling
        // the boundary) — see its doc comment.
        `${joined.slice(0, unicodeSafeSliceEnd(joined, maxChars))}\n[... truncated: showed ${maxChars} of ${joined.length} chars ...]`
      : joined;
  return `${SESSION_START_SYSTEM_TAG}\n${body}`;
}

function isTaggedSessionStartMessage(m: ModelMessage): boolean {
  return m.role === "system" && typeof m.content === "string" && m.content.startsWith(SESSION_START_SYSTEM_TAG);
}

/**
 * Round 3 (MEDIUM, G1-adjacent): whether orchestrator.ts's compaction
 * rebuild needs to explicitly carry the tagged SessionStart system message
 * across a summarization pass, and the exact message to carry if so.
 *
 * Extracted as a pure function — exported for the test — because the real
 * compaction path (`Agent.compactForContext`) is a private method on a
 * large class that makes real LLM calls, not directly unit-testable.
 *
 * Returns `null` when the kept tail already has one (a short/fresh
 * session's compaction can legitimately keep it naturally — re-adding it
 * would duplicate it), otherwise the tagged message found anywhere in the
 * PRE-compaction history (`null` if there never was one).
 */
export function reinjectTaggedSessionStartAcrossCompaction(
  allMessagesBeforeCompaction: readonly ModelMessage[],
  keptMessages: readonly ModelMessage[],
): ModelMessage | null {
  if (keptMessages.some(isTaggedSessionStartMessage)) return null;
  return allMessagesBeforeCompaction.find(isTaggedSessionStartMessage) ?? null;
}
