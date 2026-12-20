#!/usr/bin/env bun
/**
 * scripts/bench/b4-budget-sim.ts — $-weighted simulation of the top-level B4
 * tool-result compactor against recorded sessions. Measurement tool only: no
 * production code changes, no network, no model calls, the database is opened
 * READ-ONLY.
 *
 * Question it answers: would a redesigned B4 (no 30-message slice, boundary that
 * stays put across turns) save enough orchestrator $ to justify its own plan?
 *
 * Method
 *   1. Per billed call, rebuild the message array the orchestrator sent from the
 *      `messages` table: everything up to the turn's user seq
 *      (`usage_events.message_seq`) plus 2 x `prompt_breakdown.stepNumber`
 *      non-system messages after it. Whatever `prompt_breakdown.messagesChars`
 *      has on top of that (task-context block, reminders, unpersisted tail) is
 *      carried as an opaque blob of the measured size (see ASSUMPTIONS).
 *   2. Each arm transforms that array (the slice arms call the REAL
 *      `compactSubAgentMessages` + `applyCompactionHysteresis`; the no-slice arm
 *      mirrors the same compactor minus the slice and is checked byte-for-byte
 *      against the real one on every compaction the slice arm performs).
 *   3. Prompt cache = longest common prefix with the previous request (M1, the
 *      brief's model). M2 additionally caps each call's cache at the position the
 *      provider actually reached on the recorded request (replay-anchored).
 *   4. Price fresh vs cached input from the catalog (incl. long-context pricing);
 *      output tokens are taken from `usage_events` unchanged in every arm.
 *   5. Calibration: M1 no-change arm vs real `usage_events.cost_micros`.
 *
 * Usage
 *   bun scripts/bench/b4-budget-sim.ts
 *   bun scripts/bench/b4-budget-sim.ts --sessions 63b5a05fece7,98472786f4b8 --db <path> --catalog-dir <dir>
 *   bun scripts/bench/b4-budget-sim.ts --json out.json
 */

import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMessage } from "ai";

// Isolate any accidental logger write from the imported production modules: they
// resolve their home through MUONROI_CLI_HOME, so point it at a throwaway dir
// BEFORE they are loaded. The database below is opened by explicit path, read-only.
const REAL_HOME = join(homedir(), ".muonroi-cli");
process.env.MUONROI_CLI_HOME = mkdtempSync(join(tmpdir(), "b4-budget-sim-home-"));

const compactor = await import("../../src/orchestrator/subagent-compactor.js");
const { foldMidConversationSystemMessages } = await import("../../src/orchestrator/system-message-fold.js");
const { readEEContextReceipt } = await import("../../src/ee/native-context.js");
const {
  applyCompactionHysteresis,
  buildElidedArgsInput,
  compactSubAgentMessages,
  cumulativeMessageChars,
  hasReasoningReplayMetadata,
  initCompactionHysteresisState,
  isCompactorElisionMarker,
  isHighValueToolResult,
  MIN_ELIDE_ARGS_CHARS,
  sliceMessageHistory,
  CHARS_PER_TOKEN,
  G2_FIRST_ESCALATION_FILL,
} = compactor;

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const DB_PATH = arg("db") ?? join(REAL_HOME, "muonroi.db");
const CATALOG_DIR = arg("catalog-dir") ?? join(REAL_HOME, "catalog");
const SESSIONS = (arg("sessions") ?? "63b5a05fece7,98472786f4b8").split(",").filter(Boolean);
const JSON_OUT = arg("json");

// ---------------------------------------------------------------------------
// Production constants the arms reproduce (cited, not invented)
// ---------------------------------------------------------------------------
/** getTopLevelCompactKeepLast(window >= 100K) — src/utils/settings-compaction.ts (getTopLevelCompactKeepLast). */
const KEEP_LAST = 5;
/** getTopLevelCompactTailBudgetChars(1.05M) = min(50_000, window*4*0.2) — settings.ts:1571-1598 (non-/ideal). */
const TAIL_BUDGET_CHARS = 50_000;
/** getTopLevelCompactHysteresis() default — settings.ts:1532-1540. */
const HYSTERESIS = 1.15;
/** Reasoning model, window >= 100K → fill ratio 0.3 — tool-engine.ts:2581-2586. */
const REASONING_FILL_RATIO = 0.3;
/** Default stub preview — subagent-compactor.ts:238. */
const OUTPUT_PREVIEW_CHARS = 200;
/** Codex-style record-time cap reference: ~10K tokens per tool output, head+tail. */
const RECORD_CAP_TOKENS = [10_000, 2_500];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type Msg = ModelMessage & { __seq: number };

interface PromptBreakdown {
  callId: string;
  stepNumber: number;
  messagesCount: number;
  systemChars: number;
  toolsChars: number;
  messagesChars: number;
  taskContextChars?: number;
  contextWindowTokens: number;
  requestHistoryReusedChars?: number;
}

interface Call {
  idx: number;
  callId: string;
  step: number;
  userSeq: number;
  pb: PromptBreakdown;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costMicros: number;
  /** canonical (DB) message array for this call, system messages in place */
  messages: Msg[];
  envelopeChars: number;
  /** pb.messagesChars - chars(messages): opaque per-call content */
  residualChars: number;
  userBlobChars: number;
  userBlobKey: string;
  tailBlobChars: number;
  /** real input tokens per prompt char for this call */
  tokPerChar: number;
}

interface Pricing {
  source: string;
  input: number;
  output: number;
  cached: number;
  longContext?: { threshold: number; inputMult: number; outputMult: number };
}

// ---------------------------------------------------------------------------
// Data loading (read-only)
// ---------------------------------------------------------------------------
const db = new Database(DB_PATH, { readonly: true });

function resolveSessionId(prefix: string): { id: string; model: string } {
  const rows = db.query(`SELECT id, model FROM sessions WHERE id LIKE ?`).all(`${prefix}%`) as {
    id: string;
    model: string;
  }[];
  if (rows.length !== 1) throw new Error(`session prefix ${prefix} matched ${rows.length} sessions`);
  return rows[0]!;
}

function loadPricing(modelId: string): Pricing {
  const hits: Pricing[] = [];
  for (const f of readdirSync(CATALOG_DIR).filter((x) => x.endsWith(".json"))) {
    const doc = JSON.parse(readFileSync(join(CATALOG_DIR, f), "utf8")) as { models?: Record<string, unknown>[] };
    for (const m of doc.models ?? []) {
      if (m.id !== modelId) continue;
      const lc = m.long_context_pricing as
        | { input_token_threshold: number; input_multiplier: number; output_multiplier: number }
        | undefined;
      hits.push({
        source: f,
        input: Number(m.input_price_per_million),
        output: Number(m.output_price_per_million),
        cached: Number(m.cached_input_price_per_million),
        longContext: lc
          ? { threshold: lc.input_token_threshold, inputMult: lc.input_multiplier, outputMult: lc.output_multiplier }
          : undefined,
      });
    }
  }
  if (hits.length === 0) throw new Error(`model ${modelId} not found in any catalog under ${CATALOG_DIR}`);
  const key = (p: Pricing) => JSON.stringify([p.input, p.output, p.cached, p.longContext]);
  const distinct = new Set(hits.map(key));
  if (distinct.size !== 1)
    throw new Error(`catalog files disagree on ${modelId} pricing: ${[...distinct].join(" vs ")}`);
  for (const v of [hits[0]!.input, hits[0]!.output, hits[0]!.cached]) {
    if (!Number.isFinite(v)) throw new Error(`catalog pricing for ${modelId} is incomplete`);
  }
  return { ...hits[0]!, source: `${hits.length} catalog file(s), identical; first: ${hits[0]!.source}` };
}

type CountCheck =
  | "match"
  | "step0-trailing-reminder"
  | "rows-not-persisted"
  | "fixed-to-count"
  | "count-contradicted-by-chars";
const countChecks: {
  sessionId: string;
  call: number;
  step: number;
  d: number;
  rule: CountCheck;
  resStep: number;
  resCount: number;
}[] = [];

function loadCalls(sessionId: string): Call[] {
  const rows = db
    .query(`SELECT seq, role, message_json FROM messages WHERE session_id = ? ORDER BY seq`)
    .all(sessionId) as { seq: number; role: string; message_json: string }[];
  const msgs: Msg[] = rows.map((r) => ({ ...(JSON.parse(r.message_json) as ModelMessage), __seq: r.seq }) as Msg);
  const pbs = (
    db
      .query(
        `SELECT created_at, metadata_json FROM interaction_logs WHERE session_id = ? AND event_type = 'prompt_breakdown' ORDER BY id`,
      )
      .all(sessionId) as { created_at: string; metadata_json: string }[]
  ).map((r) => ({ at: r.created_at, pb: JSON.parse(r.metadata_json) as PromptBreakdown }));
  const ues = db
    .query(
      `SELECT message_seq, created_at, input_tokens, cache_read_tokens, output_tokens, cost_micros FROM usage_events WHERE session_id = ? AND source = 'message' ORDER BY id`,
    )
    .all(sessionId) as {
    message_seq: number;
    created_at: string;
    input_tokens: number;
    cache_read_tokens: number;
    output_tokens: number;
    cost_micros: number;
  }[];

  // Pair each request with the usage row recorded after it and before the next
  // request. A request with no usage row was never billed (aborted) and is skipped.
  const calls: Call[] = [];
  let u = 0;
  const firstTurnBlob = new Map<string, number>();
  for (let i = 0; i < pbs.length; i++) {
    const { at, pb } = pbs[i]!;
    const nextAt = pbs[i + 1]?.at ?? "9999";
    while (u < ues.length && ues[u]!.created_at < at) u++;
    const ue = ues[u];
    if (!ue || ue.created_at >= nextAt) continue;
    u++;
    const uIdx = msgs.findIndex((m) => m.__seq === ue.message_seq);
    if (uIdx < 0) throw new Error(`${sessionId}: usage message_seq ${ue.message_seq} not in messages`);
    // Step rule: rows up to the turn's user seq + 2 x stepNumber non-system rows.
    let end = uIdx + 1;
    for (let added = 0; end < msgs.length && added < 2 * pb.stepNumber; end++) {
      if (msgs[end]!.role !== "system") added++;
    }
    // Count rule: the shortest/longest row prefix whose non-system count equals
    // prompt_breakdown.messagesCount (stored system rows are folded, not counted).
    const nonSys = (n: number) => msgs.slice(0, n).filter((m) => m.role !== "system").length;
    let countEnd = end;
    while (countEnd > 0 && nonSys(countEnd) > pb.messagesCount) countEnd--;
    while (countEnd < msgs.length && nonSys(countEnd) < pb.messagesCount) countEnd++;
    const resStep = pb.messagesChars - cumulativeMessageChars(msgs.slice(0, end));
    const resCount = pb.messagesChars - cumulativeMessageChars(msgs.slice(0, countEnd));
    const d = pb.messagesCount - nonSys(end);
    // Decide by char continuity with the previous call's residual: the residual
    // (task block + reminders) moves by ~0-2K between calls, while a wrongly
    // included/omitted row moves it by that row's chars. Adopt the count rule
    // only when it is clearly (>512 chars) more continuous.
    let rule: CountCheck = "match";
    if (d !== 0) {
      const prevRes = calls.at(-1)?.residualChars;
      const fewerRowsThanCount = nonSys(countEnd) < pb.messagesCount;
      if (pb.stepNumber === 0 && d === 1 && msgs[end - 1]?.role === "user") rule = "step0-trailing-reminder";
      else if (fewerRowsThanCount && countEnd === msgs.length) rule = "rows-not-persisted";
      else if (
        prevRes !== undefined &&
        Math.abs(resCount - prevRes) + 512 < Math.abs(resStep - prevRes) &&
        Math.abs(resCount) < Math.abs(resStep) + 512
      ) {
        rule = "fixed-to-count";
        end = countEnd;
      } else rule = "count-contradicted-by-chars";
    }
    countChecks.push({ sessionId, call: calls.length, step: pb.stepNumber, d, rule, resStep, resCount });
    const set = msgs.slice(0, end);
    const residual = pb.messagesChars - cumulativeMessageChars(set);
    if (!firstTurnBlob.has(pb.callId)) firstTurnBlob.set(pb.callId, Math.max(0, residual));
    const userBlob = Math.max(0, Math.min(residual, firstTurnBlob.get(pb.callId)!));
    const promptChars = pb.systemChars + pb.toolsChars + pb.messagesChars;
    calls.push({
      idx: calls.length,
      callId: pb.callId,
      step: pb.stepNumber,
      userSeq: ue.message_seq,
      pb,
      inputTokens: ue.input_tokens,
      cachedTokens: ue.cache_read_tokens,
      outputTokens: ue.output_tokens,
      costMicros: ue.cost_micros,
      messages: set,
      envelopeChars: pb.systemChars + pb.toolsChars,
      residualChars: residual,
      userBlobChars: userBlob,
      userBlobKey: `${pb.callId}|task=${pb.taskContextChars ?? 0}|${userBlob}`,
      tailBlobChars: Math.max(0, residual - userBlob),
      tokPerChar: ue.input_tokens / promptChars,
    });
  }
  return calls;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const charsOf = (m: ModelMessage) => cumulativeMessageChars([m]);
const ser = (m: ModelMessage) => `${m.role}\u0001${JSON.stringify(m.content)}`;

function currentTurnToolIds(messages: readonly ModelMessage[]): string[] {
  // Mirrors tool-engine.ts:2510-2518.
  const ids: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user") break;
    if (m.role !== "tool" || !Array.isArray(m.content)) continue;
    for (const p of m.content) if (p.type === "tool-result") ids.push(p.toolCallId);
  }
  return ids;
}

function compactOpts(call: Call, M: readonly ModelMessage[], thresholdChars: number) {
  // Mirrors compactOptsBase() in tool-engine.ts:2602-2617 (persistArtifact is
  // passed as a no-op so the delegation_read receipt text matches production's
  // "retained" branch; focusNote/keepToolIds from reasoning are not recoverable).
  return {
    thresholdChars,
    keepLastTurns: KEEP_LAST,
    outputPreviewChars: OUTPUT_PREVIEW_CHARS,
    label: "top-level",
    envelopeChars: call.envelopeChars,
    contextWindowTokens: call.pb.contextWindowTokens,
    contextFillRatio: REASONING_FILL_RATIO,
    keepToolIds: currentTurnToolIds(M),
    stripOldReasoning: true,
    tailBudgetChars: TAIL_BUDGET_CHARS,
    persistArtifact: () => {},
  };
}

// ---------------------------------------------------------------------------
// No-slice compactor: lines 795-876 of subagent-compactor.ts WITHOUT the
// sliceMessageHistory step. Verified byte-identical to the real function on the
// sliced input every time the slice arm compacts (selfCheck below).
// ---------------------------------------------------------------------------
function findKeepFromIndex(messages: readonly ModelMessage[], keepLastTurns: number): number {
  if (keepLastTurns <= 0) return messages.length;
  const t: number[] = [];
  for (let i = 0; i < messages.length; i++) if (messages[i]?.role === "tool") t.push(i);
  if (t.length <= keepLastTurns) return messages.length;
  return Math.max(0, t[t.length - keepLastTurns]! - 1);
}
function shrinkKeepLast(messages: readonly ModelMessage[], keepLast: number, budget: number): number {
  if (budget <= 0 || keepLast <= 2) return keepLast;
  let k = keepLast;
  while (k > 2) {
    const from = findKeepFromIndex(messages, k);
    let tail = 0;
    for (let i = from; i < messages.length; i++) tail += charsOf(messages[i]!);
    if (tail <= budget) return k;
    k -= 1;
  }
  return 2;
}
const STUB_RE = /elided by (sub-agent|top-level) compactor|\[dup of /;
function outputText(output: unknown): string {
  if (output === null || output === undefined) return "";
  if (typeof output === "string") return output;
  if (typeof output !== "object") return String(output);
  const o = output as Record<string, unknown>;
  if (typeof o.value === "string") return o.value;
  return JSON.stringify(o.value ?? o);
}
function rewriteToolMessage(msg: ModelMessage, keepIds: Set<string>, label: string): ModelMessage {
  if (msg.role !== "tool" || !Array.isArray(msg.content)) return msg;
  if (!msg.content.some((p) => p.type === "tool-result")) return msg;
  const content = (msg.content as unknown as Record<string, unknown>[]).map((part) => {
    if (part.type !== "tool-result") return part;
    const toolName = part.toolName as string;
    const id = part.toolCallId as string;
    const raw = outputText(part.output);
    if (toolName === "ee_query" && readEEContextReceipt(raw)) {
      if (raw.length <= 3000) return part;
      const header = raw.split("\n", 1)[0]!;
      return {
        ...part,
        output: {
          type: "text",
          value: `${header}\n[Earlier EE lessons omitted; retrieve_tool_result(tool_call_id=${JSON.stringify(id)}) for the full result.]`,
        },
      };
    }
    if (toolName === "context_load" && raw.length <= 3000 && raw.includes('"kind":"task-context/v1"')) return part;
    if (toolName === "context_load" && raw.length <= 10000 && raw.includes('"kind":"working-context/v1"')) return part;
    if (isHighValueToolResult(toolName, raw, keepIds, id)) return part;
    if (toolName === "delegation_read") {
      const receipt =
        `[Delegation handoff receipt; long log retained outside context]\n${raw.slice(0, 3_000)}\n` +
        `[Full evidence: retrieve_tool_result(tool_call_id="${id}"); preserve jobId/resultVersion when acknowledging.]\n` +
        raw.slice(-800);
      return { ...part, output: { type: "text", value: receipt } };
    }
    const preview = raw.slice(0, OUTPUT_PREVIEW_CHARS).replace(/\s+/g, " ").trim();
    const stub = `[earlier tool_result for tool=${toolName} (id=${id}) — ${raw.length} chars elided by ${label} compactor; output: ${preview}]`;
    return { type: "tool-result", toolCallId: id, toolName, output: { type: "text", value: stub } };
  });
  return { ...msg, content } as unknown as ModelMessage;
}
function stripReasoning(msg: ModelMessage): ModelMessage {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
  const content = msg.content.filter((p) => p.type !== "reasoning" || hasReasoningReplayMetadata(p.providerOptions));
  return content.length === msg.content.length ? msg : ({ ...msg, content } as ModelMessage);
}
function stripArgs(msg: ModelMessage): ModelMessage {
  if (!Array.isArray(msg.content)) return msg;
  let mutated = false;
  const next = (msg.content as unknown as Record<string, unknown>[]).map((part) => {
    if (part.type !== "tool-call") return part;
    const input = part.input;
    if (isCompactorElisionMarker(input)) return part;
    const sz = typeof input === "string" ? input.length : JSON.stringify(input ?? "").length;
    if (sz < MIN_ELIDE_ARGS_CHARS) return part;
    const elided = buildElidedArgsInput(sz, typeof part.toolCallId === "string" ? part.toolCallId : undefined);
    if (JSON.stringify(elided).length >= sz) return part;
    mutated = true;
    return { ...part, input: elided };
  });
  return mutated ? ({ ...msg, content: next } as unknown as ModelMessage) : msg;
}
/** Returns the compacted array and the index of the first verbatim (kept) message. */
function compactNoSlice(
  messages: readonly Msg[],
  opts: ReturnType<typeof compactOpts>,
  totalCharsForParams: number,
): { out: Msg[]; keepFrom: number } {
  const promptTokens = totalCharsForParams / CHARS_PER_TOKEN;
  const fill = promptTokens / opts.contextWindowTokens;
  let keepLast = opts.keepLastTurns;
  if (fill >= 0.8) keepLast = 1;
  else if (fill >= G2_FIRST_ESCALATION_FILL) keepLast = Math.max(2, Math.floor(keepLast / 2));
  keepLast = shrinkKeepLast(messages, keepLast, opts.tailBudgetChars);
  const keepFrom = findKeepFromIndex(messages, keepLast);
  if (keepFrom <= 0) return { out: messages as Msg[], keepFrom: 0 };
  const keepIds = new Set(opts.keepToolIds);
  let firstUserSeen = false;
  const out: Msg[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (i >= keepFrom || m.role === "system") {
      out.push(m);
      continue;
    }
    if (m.role === "user" && !firstUserSeen) {
      firstUserSeen = true;
      out.push(m);
      continue;
    }
    if (m.role === "tool" && Array.isArray(m.content) && m.content.some((p) => p.type === "tool-result")) {
      const stubbed = (m.content as unknown as Record<string, unknown>[]).some(
        (p) =>
          p.type === "tool-result" && STUB_RE.test(String((p.output as Record<string, unknown>)?.value ?? p.output)),
      );
      out.push(stubbed ? m : (rewriteToolMessage(m, keepIds, opts.label) as Msg));
      continue;
    }
    if (m.role === "assistant" && Array.isArray(m.content)) {
      out.push(stripArgs(opts.stripOldReasoning ? stripReasoning(m) : m) as Msg);
      continue;
    }
    out.push(m);
  }
  return { out, keepFrom };
}

let selfChecks = 0;
function selfCheck(call: Call, M: Msg[], opts: ReturnType<typeof compactOpts>, real: ModelMessage[]): void {
  const sliced = M.length > 30 ? (sliceMessageHistory(M, 30) as Msg[]) : M;
  const mine = compactNoSlice(sliced, opts, cumulativeMessageChars(M) + call.envelopeChars).out;
  const a = JSON.stringify(real);
  const b = JSON.stringify(mine);
  if (a !== b) {
    throw new Error(
      `self-check failed at call ${call.idx}: no-slice mirror differs from compactSubAgentMessages on the sliced input (${a.length} vs ${b.length} chars)`,
    );
  }
  selfChecks++;
}

// ---------------------------------------------------------------------------
// Arms
// ---------------------------------------------------------------------------
interface ArmStep {
  messages: Msg[];
  compacted: boolean;
}
interface Arm {
  name: string;
  reset(): void;
  step(call: Call): ArmStep;
}

const noChange = (): Arm => ({
  name: "A0 no-change (recorded)",
  reset() {},
  step: (call) => ({ messages: call.messages, compacted: false }),
});

/** Production B4 semantics with the slice: per-turn hysteresis reset (tool-engine.ts:1848). */
function prodSlice(threshold: number): Arm {
  let state = initCompactionHysteresisState();
  let turn = "";
  return {
    name: `B4 ${threshold / 1000}K + slice (prod semantics)`,
    reset() {
      state = initCompactionHysteresisState();
      turn = "";
    },
    step(call) {
      if (call.callId !== turn) {
        turn = call.callId;
        state = initCompactionHysteresisState(); // per-turn reset, tool-engine.ts:1848
      }
      const M = call.messages;
      const opts = compactOpts(call, M, threshold);
      const res = applyCompactionHysteresis({
        stripped: M,
        currChars: cumulativeMessageChars(M) + call.envelopeChars,
        hysteresis: HYSTERESIS,
        state,
        runCompaction: () => {
          const real = compactSubAgentMessages(M, opts);
          if (real !== M) selfCheck(call, M, opts, real);
          return real;
        },
      });
      state = res.state;
      return { messages: res.compacted as Msg[], compacted: res.didRecompact };
    },
  };
}

/**
 * Redesign candidate: same stubbing, NO slice, and a cross-turn-stable boundary —
 * hysteresis state is never reset per turn and every stubbed/stripped message is
 * frozen by seq (terminal), so earlier bytes never change between compactions.
 */
function stableNoSlice(threshold: number): Arm {
  let frozen = new Map<number, Msg>();
  let lastTrigger = 0;
  return {
    name: `B4 ${threshold / 1000}K no-slice, stable boundary`,
    reset() {
      frozen = new Map();
      lastTrigger = 0;
    },
    step(call) {
      const M = call.messages;
      const raw = cumulativeMessageChars(M) + call.envelopeChars;
      let compacted = false;
      if (raw >= threshold && (lastTrigger === 0 || raw > lastTrigger * HYSTERESIS)) {
        const { out, keepFrom } = compactNoSlice(M, compactOpts(call, M, threshold), raw);
        for (let i = 0; i < keepFrom; i++) {
          const seq = out[i]!.__seq;
          if (!frozen.has(seq) && out[i] !== M[i]) frozen.set(seq, out[i]!);
        }
        lastTrigger = raw;
        compacted = keepFrom > 0;
      }
      return { messages: M.map((m) => frozen.get(m.__seq) ?? m), compacted };
    },
  };
}

/** Alternative to B4: each tool result truncated ONCE when recorded (head+tail), never rewritten. */
function recordTimeCap(capTokens: number): Arm {
  const capChars = capTokens * CHARS_PER_TOKEN;
  const memo = new Map<number, Msg>();
  const capMsg = (m: Msg): Msg => {
    if (m.role !== "tool" || !Array.isArray(m.content)) return m;
    const hit = memo.get(m.__seq);
    if (hit) return hit;
    let changed = false;
    const content = (m.content as unknown as Record<string, unknown>[]).map((p) => {
      if (p.type !== "tool-result") return p;
      const text = outputText(p.output);
      if (text.length <= capChars) return p;
      changed = true;
      const half = Math.floor(capChars / 2);
      const value = `${text.slice(0, half)}\n[… ${text.length - 2 * half} chars truncated at record time …]\n${text.slice(-half)}`;
      return { ...p, output: { type: "text", value } };
    });
    const out = changed ? ({ ...m, content } as unknown as Msg) : m;
    memo.set(m.__seq, out);
    return out;
  };
  return {
    name: `record-time cap ${capTokens / 1000}K tok (head+tail)`,
    reset() {
      memo.clear();
    },
    step: (call) => ({ messages: call.messages.map(capMsg), compacted: false }),
  };
}

// ---------------------------------------------------------------------------
// Wire request, LCP cache model, pricing
// ---------------------------------------------------------------------------
interface Wire {
  env: number;
  msgs: Msg[];
  sers: string[];
  chars: number[];
  tail: number;
  total: number;
  stablePrefixEnd: number; // total minus the per-call unique tail
}

function buildWire(call: Call, armMsgs: Msg[]): Wire {
  // Task-context block / per-turn residual folds into the LAST user message
  // (projectTaskContext, task-context.ts:205-221), then mid-conversation system
  // messages fold into user messages (system-message-fold.ts) — same order as
  // tool-engine.ts:2471-2495.
  let lastUser = -1;
  for (let i = armMsgs.length - 1; i >= 0; i--)
    if (armMsgs[i]!.role === "user") {
      lastUser = i;
      break;
    }
  let msgs = armMsgs;
  if (lastUser >= 0 && call.userBlobChars > 0) {
    const tag = `«blob ${call.userBlobKey}»`;
    const blob = tag + "·".repeat(Math.max(0, call.userBlobChars - tag.length));
    const u = armMsgs[lastUser]!;
    const content =
      typeof u.content === "string"
        ? [
            { type: "text", text: u.content },
            { type: "text", text: blob },
          ]
        : [...(u.content as unknown[]), { type: "text", text: blob }];
    msgs = [...armMsgs];
    msgs[lastUser] = { ...u, content } as Msg;
  }
  const folded = foldMidConversationSystemMessages(msgs) as Msg[];
  const sers = folded.map(ser);
  const chars = folded.map(charsOf);
  const msgChars = chars.reduce((a, b) => a + b, 0);
  const total = call.envelopeChars + msgChars + call.tailBlobChars;
  return {
    env: call.envelopeChars,
    msgs: folded,
    sers,
    chars,
    tail: call.tailBlobChars,
    total,
    stablePrefixEnd: call.envelopeChars + msgChars,
  };
}

function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/** LCP in prompt chars. Envelope assumed byte-identical across calls (ASSUMPTION A3). */
function lcpChars(cur: Wire, prev: Wire | undefined): number {
  if (!prev) return 0;
  let l = Math.min(cur.env, prev.env);
  if (cur.env !== prev.env) return l;
  for (let j = 0; j < cur.msgs.length && j < prev.msgs.length; j++) {
    if (cur.sers[j] === prev.sers[j]) {
      l += cur.chars[j]!;
      continue;
    }
    const cp = commonPrefix(cur.sers[j]!, prev.sers[j]!);
    l += Math.min(cur.chars[j]!, Math.floor((cp * cur.chars[j]!) / Math.max(1, cur.sers[j]!.length)));
    return l;
  }
  return l;
}

/** M2: map the cache position the provider REALLY reached on the recorded request into this arm's request. */
function replayCapChars(call: Call, a0: Wire, arm: Wire): number {
  const reached = call.cachedTokens / call.tokPerChar;
  if (reached <= a0.env) return reached;
  let acc = a0.env;
  for (let j = 0; j < a0.msgs.length; j++) {
    const c = a0.chars[j]!;
    if (acc + c > reached) {
      const capSeq = a0.msgs[j]!.__seq;
      const frac = reached - acc;
      let armAcc = arm.env;
      for (let k = 0; k < arm.msgs.length; k++) {
        const m = arm.msgs[k]!;
        if (m.__seq >= capSeq) {
          if (m.__seq === capSeq && arm.sers[k] === a0.sers[j]) armAcc += Math.min(frac, arm.chars[k]!);
          return armAcc;
        }
        armAcc += arm.chars[k]!;
      }
      return armAcc;
    }
    acc += c;
  }
  return Number.POSITIVE_INFINITY; // provider reached into the per-call tail: no cap
}

function priceCall(p: Pricing, input: number, cached: number, output: number): number {
  const lc = p.longContext;
  const premium = lc && input > lc.threshold;
  const im = premium ? lc.inputMult : 1;
  const om = premium ? lc.outputMult : 1;
  const fresh = Math.max(0, input - cached);
  return (fresh * p.input * im + cached * p.cached * im + output * p.output * om) / 1e6;
}

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------
interface ArmResult {
  name: string;
  costM1: number;
  costM2: number;
  inputTokens: number;
  cachedM1: number;
  cachedM2: number;
  compactions: number;
  armBreaks: number;
  armRebilledChars: number;
  callsMissingFirstUser: number;
  maxDropped: number;
  totalDroppedMsgCalls: number;
  stubbedByTool: Record<string, { results: number; origChars: number; newChars: number }>;
  billedCharsRemoved: number;
  cachedM1PerCall: number[];
}

function simulate(calls: Call[], arms: Arm[], pricing: Pricing) {
  const firstUserSeq = calls[0]?.messages.find((m) => m.role === "user")?.__seq;
  const a0Wires = calls.map((c) => buildWire(c, c.messages));
  const results: ArmResult[] = [];
  for (const arm of arms) {
    arm.reset();
    const r: ArmResult = {
      name: arm.name,
      costM1: 0,
      costM2: 0,
      inputTokens: 0,
      cachedM1: 0,
      cachedM2: 0,
      compactions: 0,
      armBreaks: 0,
      armRebilledChars: 0,
      callsMissingFirstUser: 0,
      maxDropped: 0,
      totalDroppedMsgCalls: 0,
      stubbedByTool: {},
      billedCharsRemoved: 0,
      cachedM1PerCall: [],
    };
    const seenStub = new Set<string>();
    let prev: Wire | undefined;
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]!;
      const st = arm.step(call);
      if (st.compacted) r.compactions++;
      const wire = buildWire(call, st.messages);
      const inputTok = Math.round(wire.total * call.tokPerChar);
      const lcp = lcpChars(wire, prev);
      const cachedM1 = Math.min(inputTok, Math.round(lcp * call.tokPerChar));
      const cap = replayCapChars(call, a0Wires[i]!, wire);
      const cachedM2 = Math.min(inputTok, Math.round(Math.min(lcp, cap) * call.tokPerChar));
      r.inputTokens += inputTok;
      r.cachedM1 += cachedM1;
      r.cachedM1PerCall.push(cachedM1);
      r.cachedM2 += cachedM2;
      r.costM1 += priceCall(pricing, inputTok, cachedM1, call.outputTokens);
      r.costM2 += priceCall(pricing, inputTok, cachedM2, call.outputTokens);
      // Arm-induced cache break: the arm re-bills >512 more previously-sent chars than no-change does.
      if (i > 0 && prev) {
        const armLoss = prev.stablePrefixEnd - lcp;
        const a0Loss = a0Wires[i - 1]!.stablePrefixEnd - lcpChars(a0Wires[i]!, a0Wires[i - 1]);
        if (armLoss - a0Loss > 512) {
          r.armBreaks++;
          r.armRebilledChars += armLoss - a0Loss;
        }
      }
      // Slice accounting.
      const present = new Set(st.messages.map((m) => m.__seq));
      const dropped = call.messages.filter((m) => !present.has(m.__seq)).length;
      if (dropped > 0) r.totalDroppedMsgCalls++;
      r.maxDropped = Math.max(r.maxDropped, dropped);
      if (firstUserSeq !== undefined && !present.has(firstUserSeq)) r.callsMissingFirstUser++;
      r.billedCharsRemoved += cumulativeMessageChars(call.messages) - cumulativeMessageChars(st.messages);
      // Stubbed bytes by tool (unique tool results, first time they change).
      const bySeq = new Map(st.messages.map((m) => [m.__seq, m] as const));
      for (const orig of call.messages) {
        if (orig.role !== "tool" || !Array.isArray(orig.content)) continue;
        const now = bySeq.get(orig.__seq);
        if (!now || now === orig || !Array.isArray(now.content)) continue;
        for (let p = 0; p < orig.content.length; p++) {
          const a = orig.content[p] as { type: string; toolCallId?: string; toolName?: string; output?: unknown };
          const b = (now.content as unknown[])[p] as { output?: unknown } | undefined;
          if (a.type !== "tool-result" || !a.toolCallId || seenStub.has(a.toolCallId)) continue;
          const o = JSON.stringify(a.output ?? "").length;
          const n = JSON.stringify(b?.output ?? "").length;
          if (o === n && JSON.stringify(a.output) === JSON.stringify(b?.output)) continue;
          seenStub.add(a.toolCallId);
          const t = (r.stubbedByTool[a.toolName ?? "?"] ??= { results: 0, origChars: 0, newChars: 0 });
          t.results++;
          t.origChars += o;
          t.newChars += n;
        }
      }
      prev = wire;
    }
    results.push(r);
  }
  return { results, a0Wires };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const fmt$ = (n: number) => `$${n.toFixed(2)}`;
const pct = (n: number) => `${n >= 0 ? "+" : ""}${(n * 100).toFixed(1)}%`;
const lines: string[] = [];
const out = (s = "") => lines.push(s);

const THRESHOLDS = [200_000, 320_000];
const PROD_EFFECTIVE_THRESHOLD = (w: number) =>
  // getTopLevelCompactThresholdChars(w>200K) = w*4*0.35; computeDynamicParams min() with w*fill*4.
  Math.min(Math.floor(w * 4 * 0.35), w * REASONING_FILL_RATIO * CHARS_PER_TOKEN);

const summary: Record<string, unknown> = {};
const verdictRows: { session: string; calErr: number; m1: Record<string, number>; m2: Record<string, number> }[] = [];

for (const prefix of SESSIONS) {
  const { id, model } = resolveSessionId(prefix);
  const pricing = loadPricing(model);
  const calls = loadCalls(id);
  const realCost = calls.reduce((a, c) => a + c.costMicros, 0) / 1e6;
  const pricedReal = calls.reduce((a, c) => a + priceCall(pricing, c.inputTokens, c.cachedTokens, c.outputTokens), 0);
  const realIn = calls.reduce((a, c) => a + c.inputTokens, 0);
  const realCached = calls.reduce((a, c) => a + c.cachedTokens, 0);
  const turns = new Set(calls.map((c) => c.callId)).size;
  const maxTotal = Math.max(...calls.map((c) => c.envelopeChars + c.pb.messagesChars));
  const window = calls[0]!.pb.contextWindowTokens;
  const prodThr = PROD_EFFECTIVE_THRESHOLD(window);
  const replayReuse = calls.filter((c) => (c.pb.requestHistoryReusedChars ?? 0) > 0).length;
  const resid = calls.map((c) => c.residualChars);

  const arms: Arm[] = [
    noChange(),
    ...THRESHOLDS.map(prodSlice),
    ...THRESHOLDS.map(stableNoSlice),
    ...RECORD_CAP_TOKENS.map(recordTimeCap),
  ];
  const { results } = simulate(calls, arms, pricing);
  const a0 = results[0]!;
  const calErr = (a0.costM1 - realCost) / realCost;

  out(`## Session ${id} (${model})`);
  out();
  out(`- Billed orchestrator calls: ${calls.length} in ${turns} turns (source='message'); real cost ${fmt$(realCost)}`);
  out(
    `- Pricing check (real tokens x catalog prices): ${fmt$(pricedReal)} vs recorded ${fmt$(realCost)} (${pct((pricedReal - realCost) / realCost)}); prices from ${pricing.source}: in $${pricing.input}/M, cached $${pricing.cached}/M, out $${pricing.output}/M, long-context x${pricing.longContext?.inputMult ?? 1} above ${pricing.longContext?.threshold ?? "-"} tok`,
  );
  out(
    `- Real input ${realIn.toLocaleString()} tok, cached ${realCached.toLocaleString()} (${((100 * realCached) / realIn).toFixed(1)}%)`,
  );
  out(
    `- Largest request ${maxTotal.toLocaleString()} chars vs current production B4 threshold ${prodThr.toLocaleString()} chars (window ${window.toLocaleString()} tok x ${REASONING_FILL_RATIO} x ${CHARS_PER_TOKEN}) → production B4 ${maxTotal >= prodThr ? "FIRES" : "never fires"} in this session`,
  );
  out(`- Calls with cross-turn replay reuse (requestHistoryReusedChars>0): ${replayReuse}/${calls.length}`);
  out(
    `- Reconstruction residual (prompt_breakdown.messagesChars − rebuilt history chars): min ${Math.min(...resid)}, median ${resid.slice().sort((a, b) => a - b)[Math.floor(resid.length / 2)]}, max ${Math.max(...resid)} chars`,
  );
  // I1 — rebuilt history vs prompt_breakdown.messagesCount.
  const checks = countChecks.filter((c) => c.sessionId === id);
  const byRule = new Map<string, number>();
  for (const c of checks) byRule.set(c.rule, (byRule.get(c.rule) ?? 0) + 1);
  const ds = (rule: CountCheck) =>
    [...new Set(checks.filter((c) => c.rule === rule).map((c) => c.d))].sort((a, b) => a - b).join(",");
  out(
    `- Step rebuild vs prompt_breakdown.messagesCount (non-system rows): ${checks.length} calls — ` +
      [...byRule.entries()]
        .map(([k, v]) => `${k} ${v}${k === "match" ? "" : ` (count−rebuilt ∈ {${ds(k as CountCheck)}})`}`)
        .join("; "),
  );
  const contradicted = checks.filter((c) => c.rule === "count-contradicted-by-chars");
  if (contradicted.length > 0) {
    const worst = contradicted.reduce((a, c) => Math.max(a, Math.abs(c.resCount - c.resStep)), 0);
    out(
      `  - count-contradicted-by-chars: rebuilding to messagesCount would move the residual by up to ${worst.toLocaleString()} chars (the omitted/added rows' content), the step rule keeps it continuous with the previous call → the step rule is kept for these calls`,
    );
  }
  // I2 — is the recorded cache reach just the system+tools envelope?
  const sumTok = calls.reduce((a, c) => a + c.inputTokens, 0);
  const sumChars = calls.reduce((a, c) => a + c.envelopeChars + c.pb.messagesChars, 0);
  const sessTpc = sumTok / sumChars;
  const env = calls[0]!.envelopeChars;
  const modeCached = (() => {
    const m = new Map<number, number>();
    for (const c of calls) m.set(c.cachedTokens, (m.get(c.cachedTokens) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1])[0]!;
  })();
  out(
    `- Envelope test: system+tools ${env.toLocaleString()} chars × session tokens/char ${sessTpc.toFixed(4)} = ${Math.round(env * sessTpc).toLocaleString()} tok (per-call range ${Math.round(Math.min(...calls.map((c) => c.envelopeChars * c.tokPerChar))).toLocaleString()}–${Math.round(Math.max(...calls.map((c) => c.envelopeChars * c.tokPerChar))).toLocaleString()}); most frequent cached value ${modeCached[0].toLocaleString()} tok on ${modeCached[1]}/${calls.length} calls`,
  );
  out();
  out(
    `**Calibration (M1, no-change arm vs real usage_events): modelled ${fmt$(a0.costM1)} vs real ${fmt$(realCost)} → error ${pct(calErr)}**` +
      (Math.abs(calErr) > 0.15 ? " — **EXCEEDS 15%: go/no-go for this session is INCONCLUSIVE under M1**" : ""),
  );
  const overM1 = calls.filter((c, i) => c.cachedTokens > a0.cachedM1PerCall[i]! * 1.01).length;
  const turnStartGap = calls.reduce((a, c, i) => a + (c.step === 0 ? a0.cachedM1PerCall[i]! - c.cachedTokens : 0), 0);
  const inTurnGap = calls.reduce((a, c, i) => a + (c.step > 0 ? a0.cachedM1PerCall[i]! - c.cachedTokens : 0), 0);
  out(
    `M1 over-predicts the cache: real cached > M1 cached on ${overM1}/${calls.length} calls; M1 − real cached tokens = ${turnStartGap.toLocaleString()} on turn-start calls (step 0) + ${inTurnGap.toLocaleString()} on in-turn calls (step ≥1).`,
  );
  out(
    `M1 cached tokens ${a0.cachedM1.toLocaleString()} (${((100 * a0.cachedM1) / a0.inputTokens).toFixed(1)}%) vs real ${realCached.toLocaleString()} (${((100 * realCached) / realIn).toFixed(1)}%). M2 no-change ${fmt$(a0.costM2)} (${pct((a0.costM2 - realCost) / realCost)}; anchored to the real cache, so not an independent calibration).`,
  );
  out();
  out(
    "| Arm | M1 $ | M1 Δ vs A0 | M2 $ | M2 Δ vs A0 | input tok | compactions | arm-induced cache breaks (per turn) | re-billed chars | calls w/ slice drops (max msgs dropped) | calls missing 1st user msg | billed chars removed |",
  );
  out("|---|---|---|---|---|---|---|---|---|---|---|---|");
  const m1: Record<string, number> = {};
  const m2: Record<string, number> = {};
  for (const r of results) {
    const d1 = (r.costM1 - a0.costM1) / a0.costM1;
    const d2 = (r.costM2 - a0.costM2) / a0.costM2;
    m1[r.name] = -d1;
    m2[r.name] = -d2;
    out(
      `| ${r.name} | ${fmt$(r.costM1)} | ${pct(d1)} | ${fmt$(r.costM2)} | ${pct(d2)} | ${r.inputTokens.toLocaleString()} | ${r.compactions} | ${r.armBreaks} (${(r.armBreaks / turns).toFixed(2)}) | ${r.armRebilledChars.toLocaleString()} | ${r.totalDroppedMsgCalls} (${r.maxDropped}) | ${r.callsMissingFirstUser} | ${r.billedCharsRemoved.toLocaleString()} |`,
    );
  }
  out();
  out("Stubbed/truncated bytes by tool (unique tool results; original → replacement chars):");
  out();
  for (const r of results.slice(1)) {
    const entries = Object.entries(r.stubbedByTool).sort((a, b) => b[1].origChars - a[1].origChars);
    if (entries.length === 0) {
      out(`- ${r.name}: none`);
      continue;
    }
    const tot = entries.reduce((a, [, v]) => a + v.origChars - v.newChars, 0);
    out(
      `- ${r.name} (net −${tot.toLocaleString()} chars): ` +
        entries
          .slice(0, 8)
          .map(([k, v]) => `${k} ×${v.results} ${v.origChars.toLocaleString()}→${v.newChars.toLocaleString()}`)
          .join("; "),
    );
  }
  out();
  summary[id] = { realCost, pricedReal, calErr, results, calls: calls.length, turns, maxTotal, prodThr };
  verdictRows.push({ session: id, calErr, m1, m2 });
}

// Go/no-go
out("## Go/no-go (brief Step 4)");
out();
out(
  "Rule: GO only if the no-slice stable-boundary arm saves ≥15% of orchestrator $ on 63b5a05fece7 AND ≥10% on 98472786f4b8. A session whose M1 calibration error exceeds 15% is INCONCLUSIVE, not tuned.",
);
out();
const need: Record<string, number> = { "63b5a05fece7": 0.15, "98472786f4b8": 0.1 };
const stableNames = THRESHOLDS.map((t) => `B4 ${t / 1000}K no-slice, stable boundary`);
let anyFail = false;
let allPass = true;
for (const name of stableNames) {
  const cells: string[] = [];
  let armAllPass = true;
  let armFail = false;
  for (const v of verdictRows) {
    const req = need[v.session] ?? 0.15;
    const s1 = v.m1[name]!;
    const calibrated = Math.abs(v.calErr) <= 0.15;
    const status = !calibrated ? "INCONCLUSIVE" : s1 >= req ? "PASS" : "FAIL";
    if (status !== "PASS") armAllPass = false;
    if (status === "FAIL") armFail = true;
    cells.push(
      `${v.session}: M1 saves ${(s1 * 100).toFixed(1)}% (need ${req * 100}%, cal err ${pct(v.calErr)}) → ${status}; M2 saves ${(v.m2[name]! * 100).toFixed(1)}%`,
    );
  }
  out(`- **${name}**: ${cells.join(" | ")}`);
  if (armFail) anyFail = true;
  if (!armAllPass) allPass = false;
}
out();
const verdict = allPass ? "GO" : anyFail ? "NO-GO" : "INCONCLUSIVE";
out(`**Verdict: ${verdict}**`);
out();
out(`Self-checks (no-slice mirror == real compactSubAgentMessages on sliced input): ${selfChecks} passed.`);

console.log(lines.join("\n"));
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ summary, verdict, selfChecks }, null, 2));
db.close();
