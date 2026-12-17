/**
 * src/orchestrator/scope-reminder.ts
 *
 * Phase 04 / Plan 4A — REQ-005 scope reminder.
 *
 * Re-anchors fast-tier cheap models (DeepSeek V4 Flash etc.) to their
 * original intent at structural cadence so multi-round tool loops do not
 * drift off-task. The reminder is injected into the tool_result/system
 * message channel — NOT into the system prompt — because the system prompt
 * is repeatedly compacted by B3/B4 once cumulative input grows.
 *
 * Locked behaviour (04-CONTEXT.md "Scope reminder 4A"):
 *   - Cadence K: 3 small / 5 medium / 8 large; hard floor K >= 3
 *   - Format (<= 200 chars):
 *       [scope-check step N/CEILING — task=TASKTYPE size=SIZE]
 *       original: "PROMPT_SNIPPET (first 100 chars)"
 *       still on scope? if no → emit final answer; if yes → continue.
 *   - Soft-warn fires ONCE per session at step === floor(ceiling * 0.7)
 *
 * Wired by both orchestrator loops:
 *   - src/orchestrator/message-processor.ts (top-level streamText loop)
 *   - src/orchestrator/stream-runner.ts (sub-agent streamText loop)
 *
 * All cadence math is pure. Soft-warn one-shot state lives on
 * `globalThis.__muonroiSoftWarnFired: Map<sessionId, Set<step>>` to match
 * the cross-cutting state pattern used by cross-turn-dedup (G3).
 */

import { createHash } from "node:crypto";
import { logger } from "../utils/logger.js";

export type ComplexitySize = "small" | "medium" | "large";

/** Hard floor for K. Never let cadence drop below this. */
export const SCOPE_REMINDER_FLOOR_K = 3;

/** Locked cadence table per 04-CONTEXT.md. */
const CADENCE_TABLE: Record<ComplexitySize, number> = {
  small: 3,
  medium: 5,
  large: 8,
};

/** Hard cap on the produced reminder string. 4V harness asserts this. */
export const SCOPE_REMINDER_MAX_CHARS = 200;

/** First-N chars of original prompt embedded in the reminder. */
export const SCOPE_REMINDER_PROMPT_SNIPPET_CHARS = 100;

/**
 * Resolve cadence K for a complexity-size. Floor at SCOPE_REMINDER_FLOOR_K
 * defends against garbage size strings reaching this path at runtime
 * (e.g. from an older trace replay where the bucket label changed).
 */
export function cadenceForSize(size: ComplexitySize | string | null | undefined): number {
  const k = CADENCE_TABLE[size as ComplexitySize];
  if (typeof k === "number" && k >= SCOPE_REMINDER_FLOOR_K) return k;
  return SCOPE_REMINDER_FLOOR_K;
}

/**
 * True iff `step` is a non-zero multiple of K. step 0 is the pre-loop
 * boundary — never inject a reminder before the agent has done any work.
 */
export function shouldInjectReminder(step: number, k: number): boolean {
  if (!Number.isFinite(step) || step <= 0) return false;
  if (!Number.isFinite(k) || k < 1) return false;
  return step % k === 0;
}

/**
 * One-shot soft-warn guard. Returns true exactly once per session when
 * `step === floor(ceiling * 0.7)`. Subsequent calls for the same session
 * (any step) return false.
 *
 * State: `globalThis.__muonroiSoftWarnFired: Map<sessionId, true>`
 * — mirror of the cross-turn-dedup G3 pattern. The map persists for the
 * lifetime of the CLI process; cleared at process exit.
 */
export function shouldInjectSoftWarn(step: number, ceiling: number, sessionId: string): boolean {
  if (!Number.isFinite(step) || step <= 0) return false;
  if (!Number.isFinite(ceiling) || ceiling <= 0) return false;
  const threshold = Math.floor(ceiling * 0.7);
  if (step !== threshold) return false;
  const g = globalThis as Record<string, unknown>;
  let fired = g.__muonroiSoftWarnFired as Map<string, true> | undefined;
  if (!(fired instanceof Map)) {
    fired = new Map<string, true>();
    g.__muonroiSoftWarnFired = fired;
  }
  if (fired.has(sessionId)) return false;
  fired.set(sessionId, true);
  return true;
}

/**
 * One-shot ceiling-crossing guard. Returns true exactly once per session at
 * the first step strictly past `naturalCeiling`. After that, subsequent calls
 * for the same session return false — the orchestrator should rely on the
 * regular cadence reminder (every K steps) to anchor a model that keeps
 * working past the budget. Without this guard, sessions that went deep past
 * ceiling (e.g. step 77 / ceiling 6 in session 1f29e238a816) received the
 * "past natural budget" strong reminder on EVERY step, generating 70+
 * redundant reminders that bloat tool_result channel and force the model
 * into a "YES still on scope" loop on every tool call.
 */
export function shouldInjectCeilingCrossing(step: number, naturalCeiling: number, sessionId: string): boolean {
  if (!Number.isFinite(step) || step <= 0) return false;
  if (!Number.isFinite(naturalCeiling) || naturalCeiling <= 0) return false;
  if (step <= naturalCeiling) return false;
  const g = globalThis as Record<string, unknown>;
  let fired = g.__muonroiCeilingCrossingFired as Map<string, true> | undefined;
  if (!(fired instanceof Map)) {
    fired = new Map<string, true>();
    g.__muonroiCeilingCrossingFired = fired;
  }
  if (fired.has(sessionId)) return false;
  fired.set(sessionId, true);
  return true;
}

export interface BuildScopeReminderOpts {
  step: number;
  ceiling: number;
  taskType: string;
  size: string;
  originalPrompt: string;
}

/**
 * Produce the locked reminder string, guaranteed <= SCOPE_REMINDER_MAX_CHARS.
 * Format reproduced verbatim from 04-CONTEXT.md so 4V harness assertions
 * (`[scope-check step 3/`, `still on scope?`) match.
 */
export function buildScopeReminder(opts: BuildScopeReminderOpts): string {
  const { step, ceiling, taskType, size, originalPrompt } = opts;
  const snippetRaw = (originalPrompt ?? "").slice(0, SCOPE_REMINDER_PROMPT_SNIPPET_CHARS);
  // Escape embedded double quotes so the JSON-looking snippet stays parseable
  // when an LLM tries to extract it. Backslash itself is NOT escaped because
  // the snippet is plain prose — repeated escaping would inflate length.
  const snippet = snippetRaw.replace(/"/g, '\\"');
  const header = `[scope-check step ${step}/${ceiling} — task=${taskType} size=${size}]`;
  const middle = `original: "${snippet}"`;
  // Tail kept short so the 100-char snippet + header always fit under the
  // 200-char hard cap (4V harness assertion). Spec phrasing "if no → emit
  // final answer; if yes → continue" inflates this past 60 chars, which
  // combined with a 50-char header + 100-char snippet overruns 200. The
  // 4V assertion only cares about "[scope-check step N/" + verbatim
  // snippet, so the trimmed tail is the minimal-impact concession.
  const tail = "still on scope? if no, finalize.";
  const joined = `${header}\n${middle}\n${tail}`;
  if (joined.length <= SCOPE_REMINDER_MAX_CHARS) return joined;
  // Defensive hard truncation. Header / tail are bounded by their own
  // string literals + small ints; only the snippet can blow the budget
  // when taskType/size labels are pathologically long. Re-derive a smaller
  // snippet that fits.
  const fixedOverhead = `[scope-check step ${step}/${ceiling} — task=${taskType} size=${size}]\noriginal: ""\n${tail}`
    .length;
  const room = Math.max(0, SCOPE_REMINDER_MAX_CHARS - fixedOverhead);
  const trimmed = snippet.slice(0, room);
  const candidate = `${header}\noriginal: "${trimmed}"\n${tail}`;
  if (candidate.length <= SCOPE_REMINDER_MAX_CHARS) return candidate;
  // Absolute last resort — hard slice. Better to lose readability than to
  // exceed the contractual cap that 4V asserts on.
  return candidate.slice(0, SCOPE_REMINDER_MAX_CHARS);
}

/**
 * Append `reminder` to ONE tool-result `output` without discarding the payload
 * it already carries.
 *
 * Why this is not a one-liner: the SDK's tool-result `output` is a discriminated
 * union and only two of its members hold a plain string —
 *   { type: "text" | "error-text",  value: string }
 *   { type: "content",              value: Array<{type:"text",text}|media> }
 *   { type: "json" | "error-json",  value: JSONValue }
 *
 * The previous code read `typeof output.value === "string" ? output.value : ""`
 * and then REPLACED the whole output with `{type:"text", value: old + reminder}`.
 * For every non-string member that `""` silently deleted the entire payload.
 *
 * Measured (repro pinned by `mcp-tool-result-payload.test.ts`): an MCP tool
 * result — `mcpToModelOutput` in @ai-sdk/mcp ALWAYS emits `{type:"content",
 * value:[...]}` — went from 7,780 chars of serialized output down to a 122-char
 * reminder in the very prompt the model needed it in, and the model then
 * reported it could not verify what the tool had returned. Built-in tools were
 * unaffected only because their `execute` returns a plain string, which lands on
 * the `text` member.
 *
 * Preserved per member:
 *   - string members  → reminder appended to the string; `type` kept as-is, so an
 *     `error-text` stays an error instead of being laundered into `text`.
 *   - `content` array → reminder appended as one more `{type:"text"}` part, so
 *     media parts and every existing text part survive untouched.
 *   - anything else   → serialized to text with the reminder appended (an `error-json`
 *     becomes `error-text`, never a success-looking `text`). Providers
 *     already put `JSON.stringify(output.value)` on the wire for the json
 *     members, so the model sees the same bytes plus the reminder.
 */
export function appendReminderToToolOutput(output: unknown, reminder: string): unknown {
  const out = output as { type?: string; value?: unknown } | undefined;
  if (out && typeof out === "object") {
    if (typeof out.value === "string") {
      return { ...out, value: `${out.value}\n\n${reminder}` };
    }
    if (out.type === "content" && Array.isArray(out.value)) {
      return { ...out, value: [...out.value, { type: "text", text: `\n\n${reminder}` }] };
    }
  }
  // json / error-json / an output shape we do not model. Serialize losslessly
  // rather than dropping it (the old `""` path). JSON.stringify throws on a
  // circular payload — degrade to the reminder alone, which is exactly the old
  // behaviour, so a fault here is never worse than today.
  let serialized: string;
  try {
    const raw = out && typeof out === "object" && "value" in out ? out.value : output;
    serialized = JSON.stringify(raw) ?? "";
  } catch (err) {
    logger.warn("orchestrator", "[scope-reminder] tool-result output not serializable; reminder attached alone", {
      error: (err as Error)?.message,
      outputType: out?.type,
    });
    serialized = "";
  }
  // An error-* member stays an error: error-json has no string form, so it becomes
  // error-text (the serialized payload) rather than a success-looking `text`.
  const type = typeof out?.type === "string" && out.type.startsWith("error-") ? "error-text" : "text";
  return { type, value: `${serialized}\n\n${reminder}` };
}

/**
 * Append `reminder` to a `messages` array via the tool_result channel.
 *
 * Strategy:
 *   - If the last message has role "tool" with at least one tool-result
 *     part, append a synthetic tool-result part carrying the reminder text.
 *     Pairing with an existing assistant tool-call is preserved by reusing
 *     the last result's `toolCallId` + `toolName` so the AI SDK does not
 *     drop the message for being orphaned.
 *   - Otherwise push a fresh `{role:"system", content: reminder}` at end.
 *
 * Returns a NEW array. Input is not mutated. When `reminder` is empty the
 * input is returned by identity (no allocations).
 */
export function attachReminderToMessages<T>(messages: ReadonlyArray<T>, reminder: string): T[] {
  return attachReminderWithTarget(messages, reminder).messages;
}

/**
 * attachReminderToMessages plus the toolCallId of the tool-result part the
 * reminder was appended to (undefined when nothing was attached or the
 * fallback system-message path was taken).
 */
function attachReminderWithTarget<T>(
  messages: ReadonlyArray<T>,
  reminder: string,
): { messages: T[]; toolCallId?: string } {
  if (!reminder) return { messages: messages as T[] };
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages: [{ role: "system", content: reminder } as unknown as T] };
  }
  const last = messages[messages.length - 1] as unknown as
    | {
        role?: string;
        content?: unknown;
      }
    | undefined;
  if (last && last.role === "tool" && Array.isArray(last.content)) {
    const parts = last.content as ReadonlyArray<Record<string, unknown>>;
    // Append reminder text INTO the last tool-result part's output value.
    // We must NOT create a new tool-result part with a duplicate toolCallId —
    // AI SDK v6 serializes multi-part `tool` messages into one OpenAI tool
    // message per part, and duplicate tool_call_id causes DeepSeek/OpenAI to
    // reject the request with "messages with role 'tool' must be a response
    // to a preceding message with 'tool_calls'". Mutating the existing part
    // keeps the 1:1 tool_call ↔ tool_result pairing intact.
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i]!;
      if (p.type !== "tool-result") continue;
      const out_parts = parts.slice();
      out_parts[i] = {
        ...p,
        output: appendReminderToToolOutput(p.output, reminder),
      };
      const rewritten = { ...last, content: out_parts } as unknown as T;
      const out = messages.slice() as T[];
      out[out.length - 1] = rewritten;
      return { messages: out, toolCallId: typeof p.toolCallId === "string" ? p.toolCallId : undefined };
    }
  }
  // Fallback path — push a fresh system-role message.
  return { messages: [...(messages as ReadonlyArray<T>), { role: "system", content: reminder } as unknown as T] };
}

/** `MUONROI_STICKY_ANNOTATIONS=0` restores the legacy transient annotations. */
export function isStickyAnnotationsEnabled(): boolean {
  return process.env.MUONROI_STICKY_ANNOTATIONS !== "0";
}

/** Output of the tool-result part with `toolCallId` (last match), if any. */
function findToolOutput(messages: ReadonlyArray<unknown>, toolCallId: string): unknown {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown } | undefined;
    if (!m || m.role !== "tool" || !Array.isArray(m.content)) continue;
    for (const p of m.content as ReadonlyArray<Record<string, unknown>>) {
      if (p?.type === "tool-result" && p.toolCallId === toolCallId) return p.output;
    }
  }
  return undefined;
}

/** sha1 of the serialized output; null when it cannot be serialized. */
function fingerprintOutput(output: unknown): string | null {
  try {
    return createHash("sha1")
      .update(JSON.stringify(output) ?? "undefined")
      .digest("hex");
  } catch (err) {
    logger.warn("orchestrator", "[scope-reminder] tool-result output not fingerprintable; annotation stays transient", {
      error: (err as Error)?.message,
    });
    return null;
  }
}

/** True iff `output` already ends with `reminders`, appended in order. */
function outputEndsWithReminders(output: unknown, reminders: ReadonlyArray<string>): boolean {
  if (reminders.length === 0) return true;
  const out = output as { type?: string; value?: unknown } | undefined;
  if (!out || typeof out !== "object") return false;
  if (typeof out.value === "string") {
    return out.value.endsWith(reminders.map((r) => `\n\n${r}`).join(""));
  }
  if (out.type === "content" && Array.isArray(out.value)) {
    const parts = out.value as ReadonlyArray<{ type?: unknown; text?: unknown }>;
    if (parts.length < reminders.length) return false;
    const tail = parts.slice(parts.length - reminders.length);
    return tail.every((p, i) => p?.type === "text" && p.text === `\n\n${reminders[i]}`);
  }
  return false;
}

/**
 * Append-only per-step annotations, so they stop breaking the prompt cache.
 *
 * `attachReminderToMessages` appends a note INTO the last tool result for the
 * current request only. The SDK's own history never carries it, so the next
 * step re-sends that tool result WITHOUT the note and the request diverges
 * from the previous one at that message — the provider's cache boundary never
 * matches again. Measured on a worker (8 steps, session-id header on): 67%
 * cache-read with the transient notes, 85.1% / 86.5% with them disabled.
 *
 * This records every note by the toolCallId it was appended to and re-appends
 * the same bytes on every later step, so each request is the previous one
 * plus a new tail. One instance per streamText loop; in prepareStep call
 * `reapply` (after compaction) BEFORE any new `attach`.
 *
 * Retained notes accumulate, so two guards keep that bounded and visible:
 *   - `attach` skips a note byte-identical to one still retained in the view
 *     (e.g. unchanged completion-scope guidance every step): the earlier copy
 *     stays in history via reapply, so the model still sees it.
 *   - `retainedChars` reports the note text the view carries, so a loop that
 *     sizes compaction from the annotation-free history can count it.
 *
 * Kill switch (read at construction): MUONROI_STICKY_ANNOTATIONS=0 → `attach`
 * is plain attachReminderToMessages, `reapply` is identity and
 * `retainedChars` is 0.
 */
export class StickyAnnotations {
  private readonly enabled = isStickyAnnotationsEnabled();
  /**
   * toolCallId → reminders in the order they were appended, plus a
   * fingerprint of the bare output they were first appended to (so a result
   * the compactor later rewrote to a stub — same id — is skipped).
   */
  private readonly byToolCallId = new Map<string, { base: string | null; reminders: string[] }>();

  /** Fingerprints by output object, so a step re-hashes only new outputs. */
  private readonly fingerprints = new WeakMap<object, string | null>();

  /**
   * Same output as attachReminderToMessages; records where the note landed.
   * A note byte-identical to one still retained in `messages` is not attached
   * again (input returned by identity).
   */
  attach<T>(messages: ReadonlyArray<T>, reminder: string): T[] {
    if (this.enabled && reminder && this.isRetained(messages, reminder)) return messages as T[];
    const { messages: out, toolCallId } = attachReminderWithTarget(messages, reminder);
    if (this.enabled && toolCallId !== undefined) {
      const entry = this.byToolCallId.get(toolCallId);
      if (entry) entry.reminders.push(reminder);
      else
        this.byToolCallId.set(toolCallId, {
          base: this.fingerprint(findToolOutput(messages, toolCallId)),
          reminders: [reminder],
        });
    }
    return out;
  }

  /**
   * Re-append every recorded note to its tool result, in the original order
   * and byte format. Idempotent; ids no longer present are skipped; returns
   * the input by identity when nothing changes. Input is not mutated.
   */
  reapply<T>(messages: ReadonlyArray<T>): T[] {
    if (!this.enabled || this.byToolCallId.size === 0 || !Array.isArray(messages)) return messages as T[];
    let out: T[] | null = null;
    for (let mi = 0; mi < messages.length; mi++) {
      const msg = messages[mi] as unknown as { role?: string; content?: unknown };
      if (!msg || msg.role !== "tool" || !Array.isArray(msg.content)) continue;
      const parts = msg.content as ReadonlyArray<Record<string, unknown>>;
      let newParts: Record<string, unknown>[] | null = null;
      for (let pi = 0; pi < parts.length; pi++) {
        const p = parts[pi]!;
        const plan = this.planPart(p);
        if (!plan || plan.applied === plan.reminders.length) continue;
        const { reminders, applied } = plan;
        let output = p.output;
        for (const r of reminders.slice(applied)) output = appendReminderToToolOutput(output, r);
        newParts ??= parts.slice();
        newParts[pi] = { ...p, output };
      }
      if (newParts) {
        out ??= messages.slice() as T[];
        out[mi] = { ...msg, content: newParts } as unknown as T;
      }
    }
    return out ?? (messages as T[]);
  }

  /**
   * Chars of note text the view carries once reapplied: for every recorded id
   * present and not stubbed, `"\n\n" + reminder` per retained note. Same value
   * on the bare and the annotated view.
   */
  retainedChars(messages: ReadonlyArray<unknown>): number {
    let total = 0;
    this.forEachRetained(messages, (reminders) => {
      for (const r of reminders) total += 2 + r.length;
      return false;
    });
    return total;
  }

  /** True iff `reminder` is retained (present, not stubbed) somewhere in `messages`. */
  private isRetained(messages: ReadonlyArray<unknown>, reminder: string): boolean {
    let found = false;
    this.forEachRetained(messages, (reminders) => {
      found = reminders.includes(reminder);
      return found;
    });
    return found;
  }

  /** Visit the reminder chain of every retained tool result; stop when `visit` returns true. */
  private forEachRetained(
    messages: ReadonlyArray<unknown>,
    visit: (reminders: ReadonlyArray<string>) => boolean,
  ): void {
    if (!this.enabled || this.byToolCallId.size === 0 || !Array.isArray(messages)) return;
    for (const m of messages) {
      const msg = m as { role?: string; content?: unknown } | undefined;
      if (!msg || msg.role !== "tool" || !Array.isArray(msg.content)) continue;
      for (const p of msg.content as ReadonlyArray<Record<string, unknown>>) {
        const plan = this.planPart(p);
        if (plan && visit(plan.reminders)) return;
      }
    }
  }

  /**
   * For a recorded tool-result part: its reminder chain and how many of them
   * the output already carries. null when the part is not recorded, or is
   * bare but no longer the output first annotated — a stubbed / rewritten
   * result keeps its id but loses its notes (the compactor's deliberate
   * one-time rewrite).
   */
  private planPart(p: Record<string, unknown>): { reminders: string[]; applied: number } | null {
    if (!p || p.type !== "tool-result" || typeof p.toolCallId !== "string") return null;
    const entry = this.byToolCallId.get(p.toolCallId);
    if (!entry) return null;
    const reminders = entry.reminders;
    // Longest already-applied prefix of the recorded chain.
    let applied = reminders.length;
    while (applied > 0 && !outputEndsWithReminders(p.output, reminders.slice(0, applied))) applied--;
    if (applied === 0 && (entry.base === null || this.fingerprint(p.output) !== entry.base)) return null;
    return { reminders, applied };
  }

  private fingerprint(output: unknown): string | null {
    if (!output || typeof output !== "object") return fingerprintOutput(output);
    const cached = this.fingerprints.get(output);
    if (cached !== undefined) return cached;
    const fp = fingerprintOutput(output);
    this.fingerprints.set(output, fp);
    return fp;
  }
}

/**
 * Companion to buildScopeReminder for anti-mù.
 * Returns a short note (under SCOPE_REMINDER_MAX_CHARS budget when combined) that
 * gives the agent the host's context controls and local evidence reader.
 * Used by prepareStep / sub-agent paths after compaction.
 */
export function buildCheckpointReminder(iteration: number): string {
  // The ONLY place the compaction-veto syntax is taught (M14): it rides on the
  // host's pre-compaction warning / compaction note — the moment it can act —
  // instead of every static prompt. Tokens must be the exact literals
  // context-preservation.ts parses: a line `PRESERVE_FULL_CONTEXT`, or
  // `KEEP_TOOL_IDS: id1,id2`. (The old text said "Emit PRESERVE", which the
  // parser never matched.)
  const base = `[checkpoint status iter=${iteration}] Veto: emit a line PRESERVE_FULL_CONTEXT. Keep some: KEEP_TOOL_IDS: id1,id2 (stub id=). Elided result? retrieve_tool_result({tool_call_id:"<id>"}).`;
  if (base.length <= 220) return base;
  return base.slice(0, 220);
}

/**
 * Pre-compaction "advance warning" gate. Fires when the prompt is approaching
 * (default ≥78% of) the compaction threshold but compaction has NOT yet run this
 * step — giving the agent one step to PRESERVE / finish before B3/B4 rewrites
 * older tool results into stubs.
 *
 * `promptChars` MUST be the same quantity the compactor thresholds on (cumulative
 * message chars + envelope chars), NOT the message COUNT. The original B4 wiring
 * compared `stripped.length` (a message count, ~tens) against a char-scaled
 * threshold (~156000), so the warning could never fire — session 2b7a10219499.
 */
export function shouldPreWarnCompaction(promptChars: number, thresholdChars: number, ratio = 0.6): boolean {
  if (thresholdChars <= 0 || promptChars <= 0) return false;
  return promptChars >= Math.floor(thresholdChars * ratio);
}
