import { summarizeApiErrorForLog } from "../orchestrator/error-utils.js";
import { detectProviderForModel } from "../providers/runtime.js";
import type { CouncilStatusPhase, StreamChunk } from "../types/index.js";
import { describeError } from "../utils/describe-error.js";
import { logger } from "../utils/logger.js";
import { beginCouncilCall, breadcrumb } from "./crash-breadcrumb.js";
import type { CouncilGenerateDiagnostics, CouncilLLM, GenerateDiagnosticsCallback, UsageCallback } from "./types.js";

interface TracedGenerateArgs {
  phase: CouncilStatusPhase;
  label: string;
  detail?: string;
  role?: string;
  modelId: string;
  system: string;
  prompt: string;
  maxTokens?: number;
  /** Tick interval in ms. Default 1000. Set 0 to disable ticks. */
  tickIntervalMs?: number;
  /**
   * Per-call usage sink. `llm.generate` has always accepted one; nothing passed
   * it here, so leader/synthesis spend never reached anything but the aggregate
   * `usage_events` row. Threading it is what lets the rail's panel ledger show a
   * real "leader" line instead of a fabricated zero.
   */
  onUsage?: UsageCallback;
  /**
   * Per-call forensics sink (see {@link CouncilGenerateDiagnostics}). Diagnostics
   * only: `tracedGenerateWithFallback` uses it to tell an empty completion that
   * came from the provider apart from one that never reached the network.
   */
  onDiagnostics?: GenerateDiagnosticsCallback;
}

/**
 * Wraps `llm.generate` with start/tick/done status chunks so the UI can show
 * a live spinner row (e.g. `● Researching codebase... (12s)`).
 *
 * Returns the generated text via the AsyncGenerator return value.
 */
export async function* tracedGenerate(
  llm: CouncilLLM,
  args: TracedGenerateArgs,
): AsyncGenerator<StreamChunk, string, unknown> {
  const statusId =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `status-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const start = Date.now();
  const tickInterval = args.tickIntervalMs ?? 1000;

  // G1 — the measured crash left a 7m11s hole in debug.log with no line at all.
  // The enter/exit pair plus the heartbeat armed below turn that hole into a
  // timestamped series carrying rss/heap at every sample.
  breadcrumb("council.phase.enter", {
    phase: args.phase,
    label: args.label,
    modelId: args.modelId,
    role: args.role,
    statusId,
    maxTokens: args.maxTokens,
    systemChars: args.system.length,
    promptChars: args.prompt.length,
  });
  const endHeartbeat = beginCouncilCall(`council.${args.phase}`, {
    label: args.label,
    modelId: args.modelId,
    statusId,
  });
  // finally: an abandoned generator (consumer stops iterating / calls .return())
  // must not leave this call registered as in flight — the heartbeat would keep
  // reporting a call that is over. The timer itself is unref'd and can never
  // hold the process open; this guards the noise, not the lifetime.
  try {
    yield {
      type: "council_status",
      councilStatus: {
        statusId,
        state: "start",
        phase: args.phase,
        label: args.label,
        detail: args.detail,
        role: args.role,
        elapsedMs: 0,
      },
    };

    // Race generate vs ticks: drain ticks between generate slices using Promise.race.
    let resolved = false;
    let resultText = "";
    let resultErr: unknown = null;
    // A flag, not `resultErr`'s truthiness: a rejection with a falsy reason
    // (`reject(undefined)`, `throw 0`) is still a failure.
    let failed = false;

    const generatePromise = (async () => {
      try {
        resultText = await llm.generate(
          args.modelId,
          args.system,
          args.prompt,
          args.maxTokens,
          args.onUsage,
          undefined,
          args.onDiagnostics,
        );
      } catch (err) {
        failed = true;
        resultErr = err;
      } finally {
        resolved = true;
      }
    })();

    while (!resolved) {
      if (tickInterval <= 0) {
        await generatePromise;
        break;
      }
      const tickPromise = new Promise<void>((resolve) => setTimeout(resolve, tickInterval));
      await Promise.race([generatePromise, tickPromise]);
      if (resolved) break;
      yield {
        type: "council_status",
        councilStatus: {
          statusId,
          state: "tick",
          phase: args.phase,
          label: args.label,
          detail: args.detail,
          role: args.role,
          elapsedMs: Date.now() - start,
        },
      };
    }

    await generatePromise;

    endHeartbeat();

    if (failed) {
      const errMsg = describeError(resultErr).message;
      breadcrumb("council.phase.exit", {
        phase: args.phase,
        label: args.label,
        modelId: args.modelId,
        statusId,
        elapsedMs: Date.now() - start,
        outcome: "error",
        errorMessage: errMsg,
      });
      yield {
        type: "council_status",
        councilStatus: {
          statusId,
          state: "error",
          phase: args.phase,
          label: args.label,
          detail: args.detail,
          role: args.role,
          elapsedMs: Date.now() - start,
          errorMessage: errMsg,
        },
      };
      throw resultErr;
    }

    breadcrumb("council.phase.exit", {
      phase: args.phase,
      label: args.label,
      modelId: args.modelId,
      statusId,
      elapsedMs: Date.now() - start,
      outcome: "done",
      textChars: resultText.length,
    });

    yield {
      type: "council_status",
      councilStatus: {
        statusId,
        state: "done",
        phase: args.phase,
        label: args.label,
        detail: args.detail,
        role: args.role,
        elapsedMs: Date.now() - start,
      },
    };

    return resultText;
  } finally {
    endHeartbeat();
  }
}

/**
 * One candidate's failure inside a council model-fallback chain.
 *
 * `reason` separates the three ways a chain advances, which a bare `catch {}`
 * had collapsed into "something happened, we moved on":
 *  - "error"            — the call threw; `statusCode` / `errorMessage` say why
 *  - "empty-completion" — the call SUCCEEDED and was billed but returned no
 *                         usable text (e.g. the whole output budget spent inside
 *                         <think>, stripped to "")
 *  - "blocked"          — skipped; the model was blocklisted earlier this session
 */
export interface CouncilCandidateFailure {
  fromModel: string;
  /** Next candidate to be tried, or null when the chain is exhausted. */
  toModel: string | null;
  reason: "error" | "empty-completion" | "blocked";
  /** 1-based index of this candidate. */
  attempt: number;
  totalCandidates: number;
  provider?: string;
  errorName?: string;
  errorMessage?: string;
  statusCode?: number;
  /** Truncated provider response body, for the log only — never the wire. */
  responseBodyTrunc?: string;
  /** True on the single terminal record emitted when every candidate failed. */
  exhausted?: boolean;
  /**
   * Wall-clock ms this candidate took, measured around the `tracedGenerate`
   * delegation. G2: the crash record showed three `empty-completion`s inside
   * 5ms, which no real network call can produce — but the record could not say
   * so, because it carried no duration at all. Now it does.
   */
  elapsedMs?: number;
  /**
   * `signal.aborted` sampled the instant this attempt began.
   *
   * Where it is meaningful (verified 2026-09-09): `tracedGenerate` itself passes
   * `undefined` for `CouncilLLM.generate`'s `signal`, so the value depends
   * entirely on the wrapper in front of the LLM. `withCouncilSignal`
   * (src/council/index.ts) substitutes the run's signal when the caller's is
   * undefined, so `/council` and the orchestrator product loop DO have one;
   * `createProductLlm` (src/product-loop/sprint-runner.ts) forwards no signal at
   * all, so it reads `false` there. Left absent rather than defaulted, so an
   * unknown is never dressed up as a `false`.
   */
  signalAbortedAtStart?: boolean;
  /**
   * Full per-call forensics from `CouncilLLM.generate` — in particular
   * `requestIssued`, which is what finally separates "the provider returned
   * nothing" from "we never called the provider". Absent when the candidate was
   * skipped (blocked) or when the LLM implementation does not report them.
   */
  diagnostics?: CouncilGenerateDiagnostics;
}

/**
 * Provider id for a model, or undefined when it cannot be derived.
 *
 * Deliberately returns `undefined` rather than defaulting to a provider string:
 * per the Zero Hardcode Rule a provider must come from `detectProviderForModel`
 * or not be claimed at all — a wrong-but-plausible provider on a failure record
 * is worse than an absent one, because it misdirects the next investigation.
 */
function safeDetectProvider(modelId: string): string | undefined {
  try {
    return detectProviderForModel(modelId);
  } catch (err) {
    logger.error("orchestrator", "[council.generateWithFallback] provider detection failed", {
      modelId,
      message: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * Emit the `model-fallback` LiveEvent for one candidate failure.
 *
 * Uses the SAME `globalThis.__muonroiAgentRuntime.emitEvent` channel the
 * orchestrator already uses for `stream-retry` / `toast` (tool-engine.ts:980-997)
 * — no parallel channel, and no dependency from council code onto the UI layer.
 * Telemetry must never break a council run, so the emit is guarded; per the
 * No-Silent-Catch rule the guard still logs.
 */
function emitModelFallbackEvent(failure: CouncilCandidateFailure, label?: string): void {
  try {
    const runtime = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent: (e: unknown) => void }
      | undefined;
    if (!runtime?.emitEvent) return;
    runtime.emitEvent({
      t: "event",
      kind: "model-fallback",
      fromModel: failure.fromModel,
      toModel: failure.toModel,
      reason: failure.reason,
      attempt: failure.attempt,
      totalCandidates: failure.totalCandidates,
      ...(failure.exhausted ? { exhausted: true } : {}),
      ...(label ? { label } : {}),
      ...(failure.provider ? { provider: failure.provider } : {}),
      ...(typeof failure.statusCode === "number" ? { statusCode: failure.statusCode } : {}),
      ...(failure.errorName ? { errorName: failure.errorName } : {}),
      ...(failure.errorMessage ? { errorMessage: failure.errorMessage } : {}),
      ts: Date.now(),
    });
  } catch (emitErr) {
    logger.error("orchestrator", "[council.generateWithFallback] model-fallback telemetry failed", {
      modelId: failure.fromModel,
      message: emitErr instanceof Error ? emitErr.message : String(emitErr),
    });
  }
}

/**
 * Run {@link tracedGenerate} across a list of models, returning the first
 * non-empty completion. A model that throws (e.g. a flaky proxy returning
 * "Upstream request failed") or yields only whitespace advances to the next
 * candidate; fallback attempts are labelled so the timeline shows the retry.
 * Returns null when every candidate fails — the caller decides the degraded
 * fallback (e.g. a single-criterion spec). Dedupes the model list in order.
 */
export async function* tracedGenerateWithFallback(
  llm: CouncilLLM,
  args: Omit<TracedGenerateArgs, "modelId"> & {
    models: string[];
    /**
     * Called once per candidate that fails, and once more with `toModel: null`
     * when the chain is exhausted. This is how the reason SURVIVES to the caller:
     * the generator's `null` return says only "no text", so a terminal
     * `run-finished` / `sprint-halt` reason built from it could say nothing better
     * than "check provider reachability and API keys" — which reads identically
     * for a 429 (rate/credit limit → back off) and a 401 (bad key → stop), two
     * failures that call for opposite responses.
     */
    onCandidateFailure?: (failure: CouncilCandidateFailure) => void;
  },
): AsyncGenerator<StreamChunk, string | null, unknown> {
  const seen = new Set<string>();
  const models = args.models.filter((m) => m && !seen.has(m) && (seen.add(m), true));
  const failures: CouncilCandidateFailure[] = [];
  const chainStart = Date.now();
  const chainElapsedMs = (): number => Date.now() - chainStart;

  /** Log + record + emit one structured switch. Never throws. */
  const noteFailure = (failure: CouncilCandidateFailure): void => {
    failures.push(failure);
    // No-Silent-Catch: name the module, the operation, the model, the reason,
    // and — for an API error — the HTTP status and truncated response body.
    logger.error("orchestrator", "[council.generateWithFallback] candidate did not produce a completion", {
      label: args.label,
      modelId: failure.fromModel,
      provider: failure.provider,
      reason: failure.reason,
      attempt: failure.attempt,
      totalCandidates: failure.totalCandidates,
      nextModel: failure.toModel,
      statusCode: failure.statusCode,
      errorName: failure.errorName,
      message: failure.errorMessage,
      responseBody: failure.responseBodyTrunc,
      // G2 — the fields that make an "empty completion" interpretable.
      elapsedMs: failure.elapsedMs,
      signalAbortedAtStart: failure.signalAbortedAtStart,
      requestIssued: failure.diagnostics?.requestIssued,
      sdkAttempts: failure.diagnostics?.sdkAttempts,
      streamedChars: failure.diagnostics?.streamedChars,
      rawTextChars: failure.diagnostics?.rawTextChars,
      finishReason: failure.diagnostics?.finishReason,
      // outputTokens is deliberately NOT logged here: logger.redactObject()
      // replaces any key containing "token" with "[REDACTED]" (measured), so it
      // would only add noise. It is preserved verbatim in the breadcrumb JSONL,
      // which does not pass through the redactor.
      viaMock: failure.diagnostics?.viaMock,
    });
    breadcrumb("council.candidate.failed", {
      label: args.label,
      modelId: failure.fromModel,
      provider: failure.provider,
      reason: failure.reason,
      attempt: failure.attempt,
      totalCandidates: failure.totalCandidates,
      nextModel: failure.toModel,
      exhausted: failure.exhausted === true,
      elapsedMs: failure.elapsedMs,
      statusCode: failure.statusCode,
      errorMessage: failure.errorMessage,
      diagnostics: failure.diagnostics,
    });
    try {
      args.onCandidateFailure?.(failure);
    } catch (cbErr) {
      logger.error("orchestrator", "[council.generateWithFallback] onCandidateFailure callback threw", {
        modelId: failure.fromModel,
        message: cbErr instanceof Error ? cbErr.message : String(cbErr),
      });
    }
    emitModelFallbackEvent(failure, args.label);
  };

  for (let i = 0; i < models.length; i++) {
    const modelId = models[i];
    // Resolve once per candidate: safeDetectProvider LOGS on an unresolvable id,
    // so calling it from both the start breadcrumb and the failure record
    // doubled that line (observed while driving the instrumentation).
    const candidateProvider = safeDetectProvider(modelId);
    // Fix 2 — skip a candidate that already failed non-retryably (401/403 +
    // SDK isRetryable:false) earlier in this session instead of burning the
    // same rejected call again. Surface the reason once per model (not once
    // per call): `takeModelBlockWarning` returns text only the FIRST time
    // it's asked about a given blocked model in this scope.
    if (llm.isModelBlocked?.(modelId)) {
      const warning = llm.takeModelBlockWarning?.(modelId);
      if (warning) {
        yield { type: "toast", toastLevel: "warn", content: warning };
      }
      noteFailure({
        fromModel: modelId,
        toModel: models[i + 1] ?? null,
        reason: "blocked",
        attempt: i + 1,
        totalCandidates: models.length,
        provider: candidateProvider,
        elapsedMs: 0,
      });
      continue;
    }
    // G2 — a candidate had no START record at all: only failures were logged,
    // so an attempt that vanished mid-flight was indistinguishable from one that
    // never began. Record entry, then time the attempt.
    const attemptStart = Date.now();
    const attemptProvider = candidateProvider;
    breadcrumb("council.candidate.start", {
      label: args.label,
      phase: args.phase,
      modelId,
      attempt: i + 1,
      totalCandidates: models.length,
      provider: attemptProvider,
    });
    let diagnostics: CouncilGenerateDiagnostics | undefined;
    const captureDiagnostics: GenerateDiagnosticsCallback = (d) => {
      diagnostics = d;
    };
    try {
      const raw = yield* tracedGenerate(llm, {
        ...args,
        modelId,
        label: i > 0 ? `${args.label} (fallback: ${modelId})` : args.label,
        onDiagnostics: captureDiagnostics,
      });
      if (raw?.trim()) {
        breadcrumb("council.candidate.ok", {
          label: args.label,
          modelId,
          attempt: i + 1,
          elapsedMs: Date.now() - attemptStart,
          textChars: raw.length,
          diagnostics,
        });
        return raw;
      }
      // The call SUCCEEDED and was billed, but produced nothing usable. This is
      // not a hypothetical: a reasoning model given a small maxTokens budget can
      // spend the entire budget inside <think>, so `stripThinkBlocks` returns "".
      // Before this branch was instrumented it advanced to the next model in
      // total silence — no throw, no log, no event — which is how a StepFun-only
      // run ended up executing on two other vendors with no record of why.
      noteFailure({
        fromModel: modelId,
        toModel: models[i + 1] ?? null,
        reason: "empty-completion",
        attempt: i + 1,
        totalCandidates: models.length,
        provider: attemptProvider,
        elapsedMs: Date.now() - attemptStart,
        signalAbortedAtStart: diagnostics?.signalAbortedAtStart,
        diagnostics,
      });
    } catch (err) {
      // NOT a bare catch. The provider-side detail (status + body) is the whole
      // difference between "429 — out of credit, stop asking" and "401 — bad key":
      // identical-looking failures that call for opposite responses.
      const forensics = summarizeApiErrorForLog(err);
      noteFailure({
        fromModel: modelId,
        toModel: models[i + 1] ?? null,
        reason: "error",
        attempt: i + 1,
        totalCandidates: models.length,
        provider: attemptProvider,
        errorName: err instanceof Error ? err.name : typeof err,
        errorMessage: err instanceof Error ? err.message : String(err),
        statusCode: typeof forensics?.statusCode === "number" ? forensics.statusCode : undefined,
        responseBodyTrunc: typeof forensics?.responseBodyTrunc === "string" ? forensics.responseBodyTrunc : undefined,
        elapsedMs: Date.now() - attemptStart,
        signalAbortedAtStart: diagnostics?.signalAbortedAtStart,
        diagnostics,
      });
    }
  }

  // Chain exhausted. Emit one terminal record so the caller — and the terminal
  // run-finished / sprint-halt reason built from it — can name the ACTUAL cause
  // instead of a generic "check provider reachability and API keys".
  if (models.length > 0) {
    const last = failures[failures.length - 1];
    noteFailure({
      fromModel: last?.fromModel ?? models[models.length - 1],
      toModel: null,
      reason: last?.reason ?? "error",
      attempt: models.length,
      totalCandidates: models.length,
      exhausted: true,
      provider: last?.provider,
      errorName: last?.errorName,
      errorMessage: last?.errorMessage ?? summarizeCandidateFailures(failures),
      statusCode: last?.statusCode,
      elapsedMs: chainElapsedMs(),
      signalAbortedAtStart: last?.signalAbortedAtStart,
      diagnostics: last?.diagnostics,
    });
    breadcrumb("council.fallback.exhausted", {
      label: args.label,
      phase: args.phase,
      totalCandidates: models.length,
      elapsedMs: chainElapsedMs(),
      summary: summarizeCandidateFailures(failures),
      perCandidate: failures
        .filter((f) => !f.exhausted)
        .map((f) => ({
          modelId: f.fromModel,
          reason: f.reason,
          elapsedMs: f.elapsedMs,
          requestIssued: f.diagnostics?.requestIssued,
          streamedChars: f.diagnostics?.streamedChars,
          statusCode: f.statusCode,
        })),
    });
  }
  return null;
}

/**
 * One-line human summary of an exhausted fallback chain, e.g.
 * `step-3.5-flash: empty completion; glm-5.2: HTTP 429 Insufficient balance…`.
 *
 * This is the string a terminal reason should carry instead of the generic
 * "council bailed before synthesis — check provider reachability and API keys",
 * which was the only thing available while the reasons were being swallowed.
 */
export function summarizeCandidateFailures(failures: readonly CouncilCandidateFailure[]): string {
  const parts = failures
    .filter((f) => !f.exhausted)
    .map((f) => {
      if (f.reason === "empty-completion") return `${f.fromModel}: empty completion`;
      if (f.reason === "blocked") return `${f.fromModel}: skipped (blocked earlier this session)`;
      const status = typeof f.statusCode === "number" ? `HTTP ${f.statusCode} ` : "";
      return `${f.fromModel}: ${status}${(f.errorMessage ?? "unknown error").slice(0, 160)}`;
    });
  return parts.length > 0 ? parts.join("; ") : "no candidates were attempted";
}

interface TracedAsyncArgs {
  phase: CouncilStatusPhase;
  label: string;
  detail?: string;
  role?: string;
  tickIntervalMs?: number;
  /**
   * Optional push-based stream liveness reader (see {@link councilStreamLivenessReader}).
   * When supplied, every tick/done carries the chars streamed inside this window
   * and the age of the last delta — so a frozen `elapsedMs` (generator not being
   * pumped) can still be told apart from a genuinely stuck call.
   */
  liveness?: () => { streamedChars: number; lastDeltaAgeMs: number };
}

/**
 * Generic version of {@link tracedGenerate} for arbitrary async work
 * (e.g. `llm.research`, `Promise.all` over multiple model calls).
 */
export async function* tracedAsync<T>(
  fn: () => Promise<T>,
  args: TracedAsyncArgs,
): AsyncGenerator<StreamChunk, T, unknown> {
  const statusId =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `status-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const start = Date.now();
  const tickInterval = args.tickIntervalMs ?? 1000;

  /** Never let a liveness read break the heartbeat it is meant to enrich. */
  const livenessFields = (): { streamedChars?: number; lastDeltaAgeMs?: number } => {
    if (!args.liveness) return {};
    try {
      const l = args.liveness();
      return { streamedChars: l.streamedChars, lastDeltaAgeMs: l.lastDeltaAgeMs };
    } catch (err) {
      console.error(
        `[council/llm] tracedAsync liveness read failed: ${err instanceof Error ? err.message : String(err)}`,
        { phase: args.phase, label: args.label },
      );
      return {};
    }
  };

  // Same G1 coverage as tracedGenerate, for the phases that do NOT go through
  // `llm.generate` — research, debate rounds, and any Promise.all fan-out.
  breadcrumb("council.phase.enter", {
    phase: args.phase,
    label: args.label,
    role: args.role,
    statusId,
    via: "tracedAsync",
  });
  const endHeartbeat = beginCouncilCall(`council.${args.phase}`, {
    label: args.label,
    role: args.role,
    statusId,
    via: "tracedAsync",
  });
  try {
    yield {
      type: "council_status",
      councilStatus: {
        statusId,
        state: "start",
        phase: args.phase,
        label: args.label,
        detail: args.detail,
        role: args.role,
        elapsedMs: 0,
      },
    };

    let resolved = false;
    let result: T | undefined;
    let err: unknown = null;
    // A flag, not `err`'s truthiness — see the same guard in tracedGenerate.
    let failed = false;

    const work = (async () => {
      try {
        result = await fn();
      } catch (e) {
        failed = true;
        err = e;
      } finally {
        resolved = true;
      }
    })();

    while (!resolved) {
      if (tickInterval <= 0) {
        await work;
        break;
      }
      const tick = new Promise<void>((resolve) => setTimeout(resolve, tickInterval));
      await Promise.race([work, tick]);
      if (resolved) break;
      yield {
        type: "council_status",
        councilStatus: {
          statusId,
          state: "tick",
          phase: args.phase,
          label: args.label,
          detail: args.detail,
          role: args.role,
          elapsedMs: Date.now() - start,
          ...livenessFields(),
        },
      };
    }

    await work;

    if (failed) {
      const errMsg = err instanceof Error ? err.message : String(err);
      yield {
        type: "council_status",
        councilStatus: {
          statusId,
          state: "error",
          phase: args.phase,
          label: args.label,
          detail: args.detail,
          role: args.role,
          elapsedMs: Date.now() - start,
          errorMessage: errMsg,
        },
      };
      breadcrumb("council.phase.exit", {
        phase: args.phase,
        label: args.label,
        statusId,
        via: "tracedAsync",
        elapsedMs: Date.now() - start,
        outcome: "error",
        errorMessage: errMsg,
      });
      throw err;
    }

    yield {
      type: "council_status",
      councilStatus: {
        statusId,
        state: "done",
        phase: args.phase,
        label: args.label,
        detail: args.detail,
        role: args.role,
        elapsedMs: Date.now() - start,
        ...livenessFields(),
      },
    };

    breadcrumb("council.phase.exit", {
      phase: args.phase,
      label: args.label,
      statusId,
      via: "tracedAsync",
      elapsedMs: Date.now() - start,
      outcome: "done",
    });
    return result as T;
  } finally {
    endHeartbeat();
  }
}
