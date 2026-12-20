/**
 * src/orchestrator/subagent-compactor-args.ts
 *
 * Elide large tool-call arguments in older assistant turns, and recognise the elided-args marker
 * wherever it appears (the compactor's own round-trip, the arg guard, the no-progress guard).
 *
 * Moved verbatim from subagent-compactor.ts (docs/superpowers/plans/2026-12-20-subagent-compactor-split.md),
 * which re-exports the public names for its existing importers.
 */

import type { ModelMessage } from "ai";

/** Marker text shared by the elided-args object and the legacy string form. */
const ELIDED_ARGS_PREFIX = "[earlier call args elided";

/**
 * The single key the marker object is written under — and the thing the model
 * actually copies. It reproduces the SHAPE, inventing the sentence: see
 * `carriesElidedArgsMarker`, which keys on this rather than on
 * `ELIDED_ARGS_PREFIX`. No tool schema in this CLI declares a parameter by this
 * name (the double underscore is what makes that safe to rely on), so its
 * presence in a tool-call input is never a legitimate argument.
 */
const ELIDED_NOTE_KEY = "__elided_note";

/**
 * F10 — minimum serialised `input` size for an args elision to be worth doing.
 *
 * The marker this compactor substitutes is itself 133-137 chars once serialised
 * (`buildElidedArgsInput` below; the spread is only the digit count of `sz`).
 * The previous gate was `sz < 80`, i.e. it elided everything from 80 chars up —
 * so every call in the 80..133 band was replaced by something LARGER. That band
 * is not an edge case, it is the dominant population: real tool-call arguments
 * are mostly short paths and one-line shell commands.
 *
 * Measured on 703 real tool calls recorded in `tool_calls` (~/.muonroi-cli/
 * muonroi.db), sizes computed with the identical `JSON.stringify(input)` this
 * function uses. Distribution: p25=88, p50=115, p75=166, p90=571, max=12704.
 *
 *   threshold  markers written  inflated  net chars saved
 *      80          593            342        146,168
 *     134          251              0        156,276
 *     256          111              0        150,713   <- chosen
 *     512           74              0        142,729
 *
 * At the old 80, 342 of 593 elisions (57.7%) made the prompt bigger, wasting
 * 10,108 chars. Restricted to the band a right-censored replay can see
 * (80 <= sz < 200, n=449, median 109) the marker was net **-7,430 chars
 * (-14.1%)** with 76.2% of calls inflated — a token tax, not a compaction.
 *
 * 256 is chosen over the 134 break-even because it is better on BOTH axes than
 * the status quo: it saves MORE chars than 80 did (+4,545) while writing 81.3%
 * fewer markers (593 -> 111). The marker count matters independently of chars —
 * the model imitates the shape it keeps seeing (267 imitated calls in one run,
 * 184 of them `read_file`, then 91 in the re-run after the executor guard
 * landed). `read_file` markers specifically collapse 235 -> 3 (-98.7%) at 256,
 * because short-path arguments stop qualifying at all. That makes a tool-name
 * allowlist unnecessary: the size gate already removes exactly the population
 * ("arguments that are just a path") such an allowlist would have targeted, and
 * it does so without a hardcoded tool list to keep in sync.
 *
 * Giving up 5,563 chars relative to the 134 optimum (-3.6%) to remove 140 more
 * imitation exemplars is the trade this constant encodes.
 */
export const MIN_ELIDE_ARGS_CHARS = 256;

/**
 * Build the elided-args replacement object for a call whose serialised input was
 * `sz` chars. Factored out of `stripAssistantToolCallArgs` so that the marker's
 * own serialised cost is measurable by the caller (and by tests) rather than
 * being an unstated constant the threshold has to be kept in sync with by hand.
 *
 * The shape must satisfy TWO constraints that pull in opposite directions.
 *
 * F3b — it must not read as a plausible tool schema. The original elision was
 * `{_elided:true,original_chars:N}`, and the LLM hallucinated that shape as its
 * NEXT tool input (session 101870b4d9bb: read_file called with
 * `{_elided:true,original_chars:75}` → "path must be string, got undefined").
 * For the same reason the marker must NOT preserve the real argument keys with
 * placeholder values: that is strictly more imitable, and a copied
 * `write_file({file_path:"[elided]",content:"[elided]"})` would pass the
 * executor's empty-args guard and overwrite a real source file. The single
 * `__elided_note` key is the least imitable object shape that still satisfies
 * the wire constraint below.
 *
 * It is NOT inert, and this comment used to claim it was. Falsified twice over:
 * 267 imitated calls in the 2026-09-08 run, then 29 more in `/ideal` run
 * muc2joffe506 (session bf39c59e4dd1) AFTER the executor guard landed. Inertness
 * is therefore not a property of the shape and cannot be one — any shape the
 * model sees in its own context is imitable. The two consequences are handled
 * elsewhere, on purpose:
 *
 *   - it must never RUN: `src/tools/arg-guard.ts` refuses every call carrying
 *     the marker, for every tool, before `execute`;
 *   - it must never look like PROGRESS: `carriesElidedArgsMarker` below is the
 *     one predicate `no-progress-guard.ts` uses to keep a refused call out of
 *     its novelty key, so `${sz}` (which differs per call) can no longer make a
 *     stuck loop look like it is learning something. See that module's header.
 *
 * `${sz}` stays in the sentence. It is the only per-call diagnostic the marker
 * carries, and removing it would narrow just one of the three things that varied
 * across the measured calls (the tool name and the guard's own strike counter
 * varied too) — so it cannot be the fix, only a cosmetic narrowing of it.
 *
 * Wire validity — it must still be an OBJECT. `input` is serialized into OpenAI
 * `tool_calls[].function.arguments`, which the spec defines as a JSON string
 * that parses to an object. F3b's fix (a bare string) parses to a JSON *string*,
 * which is malformed there: StepFun renders history through a Jinja chat
 * template that does `arguments | fromjson` and then iterates the result, so a
 * non-object 400s the whole request —
 * `{"stage":"prefill","error":{"message":"No filter named 'fromjson' found."}}`
 * (measured 2026-09-03 against step-3.7-flash; proved both directions: wrapping
 * this value in an object turned the failing request 200, and injecting a bare
 * string into a passing request turned it 400).
 */
export function buildElidedArgsInput(sz: number, toolCallId?: string): Record<string, unknown> {
  const recovery =
    toolCallId && toolCallId.length <= 256
      ? ` Recover captured args with retrieve_tool_result(${JSON.stringify({ tool_call_id: toolCallId, view: "arguments" })}); never execute this marker.`
      : "";
  return {
    [ELIDED_NOTE_KEY]: `${ELIDED_ARGS_PREFIX} by sub-agent compactor — ${sz} chars; consult the matching tool_result for what came back]${recovery}`,
  };
}

/**
 * A3 cache-stability / idempotency: never re-wrap an already-elided marker.
 * The marker is itself 133-137 chars serialised, so without this guard a second
 * pass re-wrapped it ("…— 400 chars…" → "…— 134 chars…"), changing the bytes and
 * churning the cached prefix every call. Once elided, leave it terminal.
 *
 * This guard is load-bearing INDEPENDENTLY of MIN_ELIDE_ARGS_CHARS. The marker
 * happens to serialise below that threshold today, so the size gate would also
 * decline to re-wrap it — but that is a coincidence of two numbers, not a
 * contract. Idempotency is asserted here, on the marker's identity.
 *
 * Both shapes are recognised: the current object form, and the legacy bare
 * string still present in histories persisted before the wire-validity fix.
 *
 * ## This is NOT the predicate the executor and the loop terminator ask
 *
 * Two different questions live in this file and must not be merged:
 *
 *   - THIS one — "did THIS compactor write this marker?" It is prefix-EXACT
 *     because its job is the compactor's own round-trip: recognising output it
 *     produced itself, so a second pass leaves the bytes alone. Widening it
 *     would make the compactor treat a sentence the MODEL invented as its own
 *     prior output and decline to elide a genuinely large argument object.
 *   - `carriesElidedArgsMarker` below — "does this call carry a compaction note
 *     at all, whoever wrote the sentence?" That one keys on `ELIDED_NOTE_KEY`,
 *     because the model reproduces the key and invents the text.
 *
 * Exported so the elision specs can ask the round-trip question directly.
 */
export function isCompactorElisionMarker(input: unknown): boolean {
  if (typeof input === "string") return input.startsWith(ELIDED_ARGS_PREFIX);
  if (input && typeof input === "object") {
    const note = (input as Record<string, unknown>)[ELIDED_NOTE_KEY];
    return typeof note === "string" && note.startsWith(ELIDED_ARGS_PREFIX);
  }
  return false;
}

/**
 * "Does this ONE value carry a compaction note?" — the per-slot half of
 * `carriesElidedArgsMarker`, applied identically at the top level and to each
 * argument value so the two cannot drift apart.
 *
 * An OBJECT is tested on the KEY, not on the sentence under it. A STRING is
 * tested on the prefix, because a bare string has no key to test: that branch
 * exists for the legacy string form and for a marker that landed in an argument
 * slot (`{"file_path":"[earlier call args elided …]"}`).
 */
function carriesElidedNote(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith(ELIDED_ARGS_PREFIX);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.hasOwn(value, ELIDED_NOTE_KEY);
  }
  return false;
}

/**
 * "Does this tool-call input carry a compaction note ANYWHERE the executor will
 * refuse it?" — at the top level, or landed in an argument slot
 * (`{"file_path":"[earlier call args elided …]"}`), which passes every presence
 * check and would otherwise reach the filesystem.
 *
 * This is the single named place the whole codebase asks. Two consumers, both of
 * which must agree exactly or the system is incoherent:
 *
 *   - `src/tools/arg-guard.ts` — refuses the call, so it never runs;
 *   - `src/orchestrator/no-progress-guard.ts` — keeps the refused call out of
 *     the novelty key, so N of them in a row end the loop.
 *
 * If the two ever disagreed, the loop terminator would be counting a population
 * different from the one the executor blocks — which is exactly the state that
 * let 29 blocked calls look like 29 fresh discoveries.
 *
 * ## Why the KEY and not `ELIDED_ARGS_PREFIX` (measured 2026-09-25)
 *
 * This predicate used to test the marker's TEXT. What the model imitates is its
 * SHAPE: it emits `__elided_note` with a sentence of its own. Over the whole
 * retained window of `~/.muonroi-cli/muonroi.db` (24,665 rows, 2026-09-11 ..
 * 2026-09-25, read-only) every one of the three `missing-required-args` blocks
 * was such a paraphrase, verbatim from the `tool_call` rows that produced them:
 *
 *   18776  read_file  {"__elided_note":"[earlier tool result elided — skip and re-read instead]"}
 *   23864  read_file  {"__elided_note":"[elided by compactor — see match for call #122]"}
 *   26896  read_file  {"__elided_note":"[earlier tool_call_result elided by compaction]"}
 *
 * None starts with `ELIDED_ARGS_PREFIX`, so none was recognised, so each fell
 * through to `missing-required-args` — the class measured as non-looping and
 * therefore deliberately left with no terminator (`f265ff23`). A paraphrase thus
 * escaped the bound `f6738bb5` built for precisely this pathology, and it could
 * not be bounded by keying on text at all: a freshly invented sentence is a
 * fresh `sha1(input)` every step.
 *
 * Keying on the key MOVES those three calls into `elision-marker-as-args`, in
 * both consumers at once: the arg guard now gives them the marker refusal
 * instead of the "without usable arguments" one (still BLOCKED either way — only
 * the diagnosis changes, to the true one), and the no-progress guard withholds
 * their key so a run of them ends at `DEFAULT_NO_PROGRESS_STEPS`. Pinned in
 * `src/orchestrator/no-progress-paraphrased-marker.test.ts`.
 *
 * Bounded on purpose: prose that merely MENTIONS elision under some other key is
 * not a match, and neither is an adjacent key like `__elided_note_v2`. A note
 * carried alongside genuine arguments IS a match — that was already true for the
 * verbatim marker, and an "only if it is the sole key" exception would let a
 * paraphrase become runnable by padding it with one real argument.
 *
 * The one call this widening could misjudge is an UNGUARDED tool (arg guard is
 * installed over the builtins only) that genuinely declares an `__elided_note`
 * parameter. None does, and the double underscore is why that is safe to rely
 * on; if one ever appeared the cost is the safe one already reasoned about in
 * `no-progress-guard.ts` — its step stops resetting the streak, while any real
 * work in the same step still does.
 */
export function carriesElidedArgsMarker(input: unknown): boolean {
  if (carriesElidedNote(input)) return true;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return Object.values(input as Record<string, unknown>).some((v) => carriesElidedNote(v));
  }
  return false;
}

export function stripAssistantToolCallArgs(msg: ModelMessage): ModelMessage {
  if (!Array.isArray(msg.content)) return msg;
  const parts = msg.content as ReadonlyArray<Record<string, unknown>>;
  let mutated = false;
  const next = parts.map((part) => {
    if (part.type !== "tool-call") return part;
    const input = part.input;
    // A3 cache-stability / idempotency: never re-wrap an already-elided marker.
    // The marker is itself 133-137 chars serialised, so without this guard a
    // second pass re-wrapped it ("…— 400 chars…" → "…— 134 chars…"), changing the
    // bytes and churning the cached prefix every call. Once elided, terminal.
    if (isCompactorElisionMarker(input)) return part;
    const sz = typeof input === "string" ? input.length : JSON.stringify(input ?? "").length;
    // F10 — below this the marker is not worth writing: it costs ~134 chars of
    // its own, and every marker written is one more exemplar of a shape the
    // model demonstrably imitates. See MIN_ELIDE_ARGS_CHARS for the measurement.
    if (sz < MIN_ELIDE_ARGS_CHARS) return part;
    // Recovery hints add bytes to the base marker measured above; the existing
    // no-inflation guard measures that actual size and keeps the input if cheaper.
    const elided = buildElidedArgsInput(sz, typeof part.toolCallId === "string" ? part.toolCallId : undefined);
    // F10 — structural no-inflation guard. MIN_ELIDE_ARGS_CHARS already sits far
    // above the marker's serialised length, so this never fires today. It exists
    // so that "an elision must never make a call bigger" is enforced by
    // construction rather than by a constant someone must remember to raise if
    // the marker sentence ever grows. Measure the real bytes, don't assume them.
    if (JSON.stringify(elided).length >= sz) return part;
    mutated = true;
    return { ...part, input: elided } as Record<string, unknown>;
  });
  if (!mutated) return msg;
  return { ...msg, content: next } as unknown as ModelMessage;
}
