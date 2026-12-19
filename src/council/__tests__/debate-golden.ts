/**
 * Golden-record helper for `runDebate` (src/council/debate.ts).
 *
 * Drives the REAL `runDebate` generator with a scripted CouncilLLM and reduces
 * everything the debate produced to a stable, comparable record:
 *   - `transcript`: one line per yielded StreamChunk, with the timing fields
 *     (`durationMs`, `elapsedMs`, `startedAt`), the random status/question ids
 *     and the heartbeat ticks removed;
 *   - `result`: the returned DebateState (`exchangeLogs` as an object,
 *     `elapsedMs` reduced to its type);
 *   - `calls`: every LLM / isolated-task / responder call in order, with a short
 *     hash of the exact system + prompt text it received;
 *   - `writes`: checkpoint writes/deletes, interaction rows, spend rows,
 *     degraded reports, budget skips and logger lines.
 *
 * The phase-2 split of runDebate (docs/superpowers/plans/2026-12-20-council-debate-split.md)
 * moves this code between modules; these records must stay identical across every move.
 *
 * The test files install the module mocks (vi.mock is hoisted per test file) from
 * debate-golden-mocks.ts, which imports no product module.
 */
import { createHash } from "node:crypto";
import { vi } from "vitest";
import type { StreamChunk } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { COUNCIL_SYSTEM_BOUNDARY } from "../council-brief.js";
import { runDebate } from "../debate.js";
import type { ClarifiedSpec, CouncilConfig, CouncilLLM, CouncilParticipant, DebateState } from "../types.js";
import { golden } from "./debate-golden-mocks.js";

export { golden };

const stable = (s: string) => s.split(COUNCIL_SYSTEM_BOUNDARY).join("<BOUNDARY>");
const hash = (...parts: string[]) =>
  createHash("sha256").update(parts.map(stable).join("\u0000")).digest("hex").slice(0, 10);

// ── Scripted LLM ────────────────────────────────────────────────────────────

export type EvalReply = Record<string, unknown> | { raw: string } | Error;

export interface DebateScript {
  /** Opening text per model; default `<model> opening position`. */
  opening?: (model: string) => string;
  /** Turn text; `n` counts this model's debate calls (1-based). Default `<model> turn <n>`. */
  turn?: (model: string, n: number) => string | Error;
  /** Leader evaluations, consumed in call order (fallback attempts included). */
  evals?: EvalReply[];
  /** Summary text; `n` counts summary calls (1-based). Default `Summary <n>.` */
  summary?: (n: number) => string | Error;
  /** Research text; may emit tool traces. Default `Findings for <topic>`. */
  research?: (model: string, topic: string, trace: (t: string) => void) => string;
  /** Models `isModelBlocked` reports as blocked. */
  blocked?: string[];
  /** Report usage on every call (spend rows + panel ledger). */
  usage?: boolean;
  /** Each debate turn emits one tool trace. */
  turnTraces?: boolean;
  /** Runs inside the n-th evaluation call, before it returns. */
  onEval?: (n: number) => void;
  /** Runs inside the n-th summary call, before it returns. */
  onSummary?: (n: number) => void;
  /** `llm.councilStats` (cost wrapper + budget guard source). */
  councilStats?: unknown;
}

const USAGE = { inputTokens: 100, outputTokens: 40, cachedInputTokens: 0 };

export function scriptedLlm(script: DebateScript = {}): CouncilLLM {
  const turnCount = new Map<string, number>();
  let evalN = 0;
  let summaryN = 0;
  const llm = {
    generate: async (
      model: string,
      system: string,
      prompt: string,
      _maxTokens?: number,
      onUsage?: (u: typeof USAGE) => void,
    ) => {
      if (script.usage) onUsage?.(USAGE);
      if (system.includes("evaluating whether")) {
        evalN++;
        golden.calls.push(`generate:eval#${evalN}:${model}:${hash(system, prompt)}`);
        script.onEval?.(evalN);
        const reply = script.evals?.[evalN - 1];
        if (reply instanceof Error) throw reply;
        if (reply === undefined) return JSON.stringify({ shouldContinue: false, reason: "script exhausted" });
        if ("raw" in reply && typeof reply.raw === "string") return reply.raw;
        return JSON.stringify(reply);
      }
      if (prompt.includes("Summarize this discussion") || system.includes("Summarize this discussion")) {
        summaryN++;
        golden.calls.push(`generate:summary#${summaryN}:${model}:${hash(system, prompt)}`);
        script.onSummary?.(summaryN);
        const out = script.summary ? script.summary(summaryN) : `Summary ${summaryN}.`;
        if (out instanceof Error) throw out;
        return out;
      }
      golden.calls.push(`generate:opening:${model}:${hash(system, prompt)}`);
      return script.opening ? script.opening(model) : `${model} opening position`;
    },
    debate: async (
      model: string,
      system: string,
      prompt: string,
      _signal?: AbortSignal,
      trace?: (t: string) => void,
      options?: { enableVerificationTools?: boolean },
      onUsage?: (u: typeof USAGE) => void,
    ) => {
      const n = (turnCount.get(model) ?? 0) + 1;
      turnCount.set(model, n);
      golden.calls.push(`debate:${model}#${n}:tools=${options?.enableVerificationTools}:${hash(system, prompt)}`);
      if (script.turnTraces) trace?.(`[verify] ${model} read src/cache.ts (turn ${n})`);
      if (script.usage) onUsage?.(USAGE);
      const out = script.turn ? script.turn(model, n) : `${model} turn ${n}`;
      if (out instanceof Error) throw out;
      return { text: out, toolCalls: [] };
    },
    research: async (
      model: string,
      topic: string,
      context: string,
      _signal?: AbortSignal,
      trace?: (t: string) => void,
      options?: { internetFirst?: boolean },
      onUsage?: (u: typeof USAGE) => void,
    ) => {
      golden.calls.push(`research:${model}:internetFirst=${options?.internetFirst}:${hash(topic, context)}`);
      if (script.usage) onUsage?.(USAGE);
      return script.research ? script.research(model, topic, (t) => trace?.(t)) : `Findings for ${topic}`;
    },
    isModelBlocked: (model: string) => script.blocked?.includes(model) === true,
    councilStats: script.councilStats,
  };
  return llm as unknown as CouncilLLM;
}

// ── Fixtures ────────────────────────────────────────────────────────────────

export function makeSpec(successCriteria: string[] = []): ClarifiedSpec {
  return {
    problemStatement: "Decide how the cache layer invalidates entries.",
    constraints: [],
    successCriteria,
    scope: "",
    rawQA: [],
  } as unknown as ClarifiedSpec;
}

export function makeConfig(overrides: Partial<CouncilConfig> & { plannedRounds?: number; kind?: string } = {}) {
  const { plannedRounds = 2, kind = "decision", ...rest } = overrides;
  return {
    topic: "cache invalidation",
    conversationContext: "Context: the cache is write-through.",
    leaderModelId: "lead",
    participants: [
      { role: "architect", model: "m1", position: "", stance: { name: "Architect", lens: "design" } },
      { role: "verify", model: "m2", position: "", stance: { name: "Skeptic", lens: "risk" } },
    ] as unknown as CouncilParticipant[],
    debatePlan: {
      intentSummary: "Pick an invalidation policy.",
      stances: [
        { name: "Architect", lens: "design" },
        { name: "Skeptic", lens: "risk" },
      ],
      outputShape: { kind, sections: [{ key: "rec", heading: "Rec", shape: "list" }], guardrails: [] },
      plannedRounds,
    },
    researchSkipOverride: true,
    runId: "golden-run",
    ...rest,
  } as unknown as CouncilConfig;
}

/** A leader evaluation reply over the two-criterion fixture specs. */
export function evalReply(opts: {
  met: boolean[];
  criteria: string[];
  shouldContinue: boolean;
  reason?: string;
  allCriteriaMet?: boolean;
  deferred?: boolean[];
  silent?: boolean[];
  extendRounds?: number;
  nextRoundFocus?: string;
  needsResearch?: boolean;
  researchQuery?: string;
  unresolvedPoints?: string[];
}): Record<string, unknown> {
  return {
    allCriteriaMet: opts.allCriteriaMet ?? opts.met.every(Boolean),
    criteriaStatus: opts.criteria.map((criterion, i) => ({
      criterion,
      met: opts.met[i],
      ...(opts.deferred?.[i] ? { deferred: true } : {}),
      evidence: `evidence ${i + 1}`,
      stances: opts.silent?.[i] ? { Architect: null, Skeptic: null } : { Architect: "+", Skeptic: "-" },
    })),
    unresolvedPoints: opts.unresolvedPoints ?? ["open point"],
    needsResearch: opts.needsResearch ?? false,
    ...(opts.researchQuery ? { researchQuery: opts.researchQuery } : {}),
    shouldContinue: opts.shouldContinue,
    reason: opts.reason ?? (opts.shouldContinue ? "keep going" : "enough"),
    ...(opts.extendRounds !== undefined ? { extendRounds: opts.extendRounds } : {}),
    ...(opts.nextRoundFocus ? { nextRoundFocus: opts.nextRoundFocus } : {}),
  };
}

// ── Normalization ───────────────────────────────────────────────────────────

function chunkLine(c: StreamChunk): string | null {
  // biome-ignore lint/suspicious/noExplicitAny: a chunk is read field by field across every StreamChunk variant.
  const any = c as unknown as Record<string, any>;
  switch (c.type) {
    case "content":
      return `content:${JSON.stringify(stable(String(any.content ?? "")))}`;
    case "council_status": {
      const s = any.councilStatus;
      if (!s) return `status-text:${JSON.stringify(stable(String(any.content ?? "")))}`;
      if (s.state === "tick") return null;
      const err = s.errorMessage ? `|err=${s.errorMessage}` : "";
      return `status:${s.state}:${s.phase}:${s.label}|${s.detail ?? ""}|${s.role ?? ""}${err}`;
    }
    case "council_phase": {
      const p = any.councilPhase;
      return `phase:${p.state}:${p.phaseId}:${p.kind}:${p.label}|${p.detail ?? ""}`;
    }
    case "council_message": {
      const { durationMs, ...rest } = any.councilMessage;
      return `message:${typeof durationMs === "number" ? "timed:" : ""}${stable(JSON.stringify(rest))}`;
    }
    case "council_round":
      return `round:${JSON.stringify(any.councilRound)}`;
    case "council_meta":
      return `meta:${JSON.stringify(any.councilMeta)}`;
    case "council_question": {
      const q = { ...any.councilQuestion, questionId: "<id>" };
      return `question:${JSON.stringify({ content: any.content, ...q })}`;
    }
    default:
      return `${c.type}:${JSON.stringify(any.content ?? "")}`;
  }
}

function normalizeState(s: DebateState): unknown {
  const { elapsedMs, exchangeLogs, ...rest } = s;
  return JSON.parse(
    stable(JSON.stringify({ ...rest, exchangeLogs: Object.fromEntries(exchangeLogs), elapsedMs: typeof elapsedMs })),
  );
}

export interface DebateGolden {
  transcript: string[];
  result: unknown;
  calls: string[];
  writes: string[];
}

/** Logger levels pinned in `writes` (the message, not the structured fields). */
const LOGGED = ["info", "warn", "error"] as const;

export async function runDebateGolden(spec: ClarifiedSpec, config: CouncilConfig, llm: CouncilLLM) {
  golden.writes.length = 0;
  golden.calls.length = 0;
  const spies = LOGGED.map((level) =>
    vi.spyOn(logger, level).mockImplementation(((_cat: string, msg: string) => {
      golden.writes.push(`log:${level}:${msg}`);
    }) as never),
  );
  const transcript: string[] = [];
  try {
    const gen = runDebate(spec, config, llm);
    let r = await gen.next();
    while (!r.done) {
      const line = chunkLine(r.value);
      if (line !== null) transcript.push(line);
      r = await gen.next();
    }
    const out: DebateGolden = {
      transcript,
      result: normalizeState(r.value),
      calls: [...golden.calls],
      writes: [...golden.writes],
    };
    return out;
  } finally {
    for (const s of spies) s.mockRestore();
    golden.evidenceBundleThrows = undefined;
  }
}

/** Records every degraded report a run makes (CouncilConfig.onDegraded). */
export function degradedSink() {
  return (e: { phase: string; reason: string; severity?: string }) => {
    golden.writes.push(`degraded:${e.phase}:${e.severity}:${e.reason}`);
  };
}

/** A responder that answers each escalation with the next scripted value. */
export function scriptedResponder(answers: string[]) {
  let i = 0;
  return async (questionId: string) => {
    const a = answers[i++] ?? "";
    golden.calls.push(`respond:${questionId ? "<id>" : ""}:${a}`);
    return a;
  };
}

/** A budget guard whose `exceeded()` is driven by the test. */
export function scriptedBudget(isExceeded: () => boolean) {
  const skipped: string[] = [];
  return {
    exceeded: () => isExceeded(),
    skip: (what: string) => {
      skipped.push(what);
      golden.writes.push(`budget:skip:${what}`);
    },
    stop: () => (skipped.length > 0 ? { budgetUsd: 1, atUsd: 1.25, skipped: [...skipped] } : undefined),
  };
}
