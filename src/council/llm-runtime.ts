import { cacheAffinityHeadersEnabled } from "../providers/capabilities.js";
import { loadKeyForProvider, ProviderKeyMissingError } from "../providers/keychain.js";
import {
  buildTurnProviderOptions,
  createProviderFactoryAsync,
  hasProviderFactory,
  type ResolvedModelRuntime,
  resolveMaxOutputTokensParam,
  resolveModelRuntime,
} from "../providers/runtime.js";
import type { ProviderId } from "../providers/types.js";
import { isIdealRunUnlimited } from "../utils/ideal-run-scope.js";
import { withDeadlineRace } from "../utils/llm-deadline.js";
import { breadcrumb } from "./crash-breadcrumb.js";

/**
 * Register a provider factory for a council sub-call, OAuth-aware.
 *
 * A council roster routes stances to providers the session itself never built,
 * so their factory must exist in the registry before `resolveModelRuntime` can
 * derive it from the model id.
 *
 * The council reachability gate (`isProviderReachable` in leader.ts) counts
 * OAuth-authenticated providers as usable (via `getConfiguredProviders`), so a
 * multi-provider roster can route a stance to an OAuth-only provider such as
 * xai/grok. `loadKeyForProvider` is API-key-only and throws
 * `ProviderKeyMissingError` for those — which previously surfaced as
 * "[Error: No API key found for provider 'xai'.]" on every call of that stance,
 * even though the provider was fully authenticated. Mirror the main
 * orchestrator path: fall back to `createProviderFactoryAsync`, which loads +
 * refreshes the stored OAuth bearer token. Only the expected missing-key case
 * is swallowed; unexpected errors propagate.
 */
async function ensureCouncilFactoryUnbounded(providerId: ProviderId): Promise<void> {
  // Keep the host's subscription/API selection and any bounded fallback latch.
  if (hasProviderFactory(providerId)) return;
  let apiKey: string | undefined;
  try {
    apiKey = await loadKeyForProvider(providerId);
  } catch (err) {
    if (!(err instanceof ProviderKeyMissingError)) throw err;
    // OAuth-only provider — createProviderFactoryAsync injects the bearer token.
  }
  // Note: when the caller (ensureCouncilFactory below) times this call out via
  // withDeadlineRace, THIS promise is not cancelled — it keeps running (see
  // withDeadlineRace's own doc in utils/llm-deadline.ts) and can still reach
  // `providerFactoryRegistry.set(providerId, factory)` (providers/runtime.ts
  // createProviderFactory) after the caller has already failed/moved on. That
  // write is a plain Map.set keyed by providerId and is idempotent — it just
  // overwrites the entry with a freshly-built factory for the same provider —
  // so a late write here changes no behavior and needs no cancellation.
  await createProviderFactoryAsync(providerId, apiKey ? { apiKey } : {});
}

/**
 * Wall-clock backstop for {@link ensureCouncilFactoryUnbounded}: credential
 * resolution (keychain read + `createProviderFactoryAsync`, which for an
 * OAuth-capable provider also does a token refresh network call gated by a
 * mutex) ran with NO bound at all — ahead of, and separate from, the deadline
 * signal `generate()`/`debate()`/`research()` combine further down via
 * `withTimeoutSignal`. A stuck refresh or a held mutex therefore hung the
 * ENTIRE call regardless of the caller's own deadline: e.g. the FLOW
 * complexity-assessor's `AbortSignal.timeout(PIL_GATE_DEADLINE_MS=2500)`
 * never even started ticking while this awaited.
 *
 * CONFIRMED live (session 697419024ec8, 2026-09-22): the assessor's leader
 * call (`stage=council`, model=step-3.7-flash, 656 est input tokens — a
 * small, ordinary prompt) took 64.5s wall clock end-to-end despite the
 * caller passing a 2500ms `AbortSignal.timeout`. That is consistent with
 * this credential-resolution gap consuming most of the time BEFORE the
 * caller's deadline signal was even combined — a small-prompt call has no
 * other plausible source of tens of seconds of latency. The sibling session
 * 1e9db4d68da0 hit the same phase and, instead of merely running long, never
 * returned at all: the top-level 120s turn watchdog fired with zero
 * interaction_logs / call_accounting rows anywhere in the pre-stream window.
 * `MUONROI_COUNCIL_FACTORY_TIMEOUT_MS` overrides when it is a number in 1s..60s;
 * anything else (out of range, non-numeric) falls back to the 10s default.
 */
export function getCouncilFactoryDeadlineMs(): number {
  const raw = Number(process.env.MUONROI_COUNCIL_FACTORY_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 1_000 && raw <= 60_000) return raw;
  return 10_000;
}

export async function ensureCouncilFactory(providerId: ProviderId): Promise<void> {
  // Durable phase breadcrumb: distinguishes "credential resolution is slow/
  // hung" from "the actual model call is slow/hung" the next time this fires
  // — see the CONFIRMED evidence above. A `.start` with no matching `.end`
  // in `~/.muonroi-cli/council-breadcrumbs.jsonl` pins the hang to THIS gap.
  breadcrumb("pre-stream.ensureCouncilFactory.start", { providerId });
  try {
    await withDeadlineRace(
      () => ensureCouncilFactoryUnbounded(providerId),
      getCouncilFactoryDeadlineMs(),
      `ensureCouncilFactory(${providerId})`,
    );
  } finally {
    breadcrumb("pre-stream.ensureCouncilFactory.end", { providerId });
  }
}

/**
 * Per-LLM-call deadline. Without this, a stuck TCP connection to a provider
 * (e.g. api.deepseek.com going silent mid-stream) makes a single generateText
 * call hang forever. `runDebate` uses Promise.all per round so one stuck pair
 * freezes the whole round and the TUI shows "composing…" indefinitely.
 *
 * Range 60_000–1_800_000 ms. Default 300_000 (5 minutes) — generous enough
 * for reasoning models that take 2-3 min on long prompts, tight enough that
 * a truly dead socket fails fast and `debateWithRetry` can fall back.
 *
 * `0` = no wall-clock deadline, which is what an `/ideal` run gets (user
 * decision: no limits). That is safe here and ONLY here because the thing this
 * deadline was added for — "a stuck TCP connection … makes a single call hang
 * forever" — is covered by a guard that did not exist when it was written:
 * `collectStreamText` below arms `createStallWatchdog(getProviderStallTimeoutMs())`
 * (120s default) and re-arms it on EVERY chunk, reasoning-delta included, so a
 * dead socket still fails in ~2 minutes while a slow-but-alive reasoning model
 * is no longer cut at 5. A caller's own `abortSignal` (Esc/Ctrl-C) is unchanged.
 *
 * A read, not a module const: the `/ideal` switch is an AsyncLocalStorage scope,
 * so it can only be observed per call.
 */
export function councilLlmTimeoutMs(): number {
  if (isIdealRunUnlimited()) return 0;
  const raw = Number.parseInt(process.env.MUONROI_COUNCIL_LLM_TIMEOUT_MS ?? "", 10);
  if (Number.isFinite(raw) && raw >= 60_000 && raw <= 1_800_000) return raw;
  return 300_000;
}

/**
 * The caller-side race budget for a council call: the signal deadline plus a 5s
 * grace, so the SDK's own abort wins when it works. `0` in, `0` out — a disabled
 * deadline must not reappear as a 5-second one.
 */
export function councilRaceDeadlineMs(base: number): number {
  return base > 0 ? base + 5_000 : 0;
}

// withTimeoutSignal + withDeadlineRace moved to ../utils/llm-deadline.js so all
// pre-flight LLM call sites (council, debate-planner, scope-ceiling) share one
// implementation. Imported at the top of this file.

/**
 * Run a single-shot LLM call over the STREAMING transport and collect the full
 * result, returning a `generateText`-shaped object ({ text, usage, finishReason,
 * reasoningText }).
 *
 * Why stream a one-shot generate? The OpenAI codex/oauth endpoint
 * (chatgpt.com/backend-api/codex/responses, used by gpt-5.*-codex subscription
 * auth) HARD-REJECTS non-streaming requests with 400 `{"detail":"Stream must be
 * set to true"}`. `generateText` issues a non-stream POST, so every council
 * sub-task that ran through it (leader round evaluation, clarify, spec
 * synthesis, running summary) failed on a codex session — surfacing to the user
 * as the opaque "Decision: evaluation unavailable" round card (diagnosed from
 * session 8191ecaee149: gpt-5.4-mini → codex/responses → "Stream must be set to
 * true"). The panel debate never hit this because it streams. Streaming is the
 * universal transport (every provider + the whole TUI already use it), so
 * collecting a streamed result fixes codex without special-casing it.
 *
 * A provider `error` part is re-thrown so the caller's retry / cross-provider
 * fallback treats it as a failure exactly as a thrown `generateText` did.
 *
 * Also used by `debate()` (the panel pair turns) with the tiny verification
 * toolset: pass `tools`/`stopWhen`/`prepareStep` and the collected `toolCalls`
 * (toolName + input + matched result) come back in the same shape the old
 * `generateText` result exposed. A debater on the codex/oauth endpoint hit the
 * exact same non-stream 400 as the eval path — streaming fixes it uniformly.
 */
/**
 * Spread for the `maxOutputTokens` param, omitted when the resolved runtime
 * rejects it. The ChatGPT Codex OAuth endpoint (chatgpt.com/backend-api/codex/
 * responses) 400s with `{"detail":"Unsupported parameter: max_output_tokens"}`
 * on EVERY council sub-call (clarify / debate / research) — every council
 * generate on a Codex-OAuth session was failing wholesale. Mirrors the
 * orchestrator + classify paths, which already gate this param via
 * `shouldDropParam`.
 *
 * This is the SINGLE choke-point for the council's output budget: all three
 * wire sites in this file (generate / debate / research) route through it, and
 * every product-loop `leader.generate({maxTokens})` adapter funnels into
 * `CouncilLLM.generate`. So `n` — whatever literal a caller passed — is a
 * *visible-output* budget here, and `resolveMaxOutputTokensParam` widens it to
 * the model's catalog-declared ceiling on a reasoning model, where `max_tokens`
 * is shared with the thinking block.
 *
 * That distinction is exactly what the old literals got wrong. `maxTokens:
 * 1024` at clarifier.ts (spec synthesis) burned all 1024 tokens inside
 * step-3.5-flash's thinking block — measured `finish_reason:"length"`, 0 chars
 * of content, 5134 chars of reasoning — so `stripThinkBlocks` returned `""`,
 * every candidate model reported `empty-completion`, and `/ideal` died at spec
 * synthesis. The `6144` literal below carries a comment describing the same
 * failure being papered over by raising the number; sizing from the catalog
 * replaces that guess.
 */
export function maxOutSpread(runtime: ResolvedModelRuntime, n: number): { maxOutputTokens?: number } {
  return resolveMaxOutputTokensParam(runtime, n);
}

/**
 * F4 — prompt-cache seed for every council call of one model in one session:
 * `council:<sessionId>:<modelId>`. For an attached council the session id is the
 * council's run id (index.ts passes `runId: sessionId` to runDebate). A detached
 * council runs with `persistSession: false` and has NO session id: the host passes
 * its `cacheSessionId` (getPromptCacheSessionId()) as the seed instead — used for
 * the cache seed only, never for usage or interaction rows. One seed per model because a provider cache is per model.
 *
 * Measured (task-F4F5-report.md, real prompt builders + gpt-tokenizer): a
 * leader's evaluate r1→r2 share 2,494 prefix tokens and a member's follow-up
 * r2→r3 share 5,637 — but with resolve-time options no key reached the wire, so
 * councilprobe-3 read 0 cached tokens on every generate/debate call.
 *
 * Kill switch: `MUONROI_CACHE_AFFINITY=0` drops the council key entirely (no
 * body promptCacheKey, no affinity headers) — the same switch that turns off
 * header affinity for xai / opencode-go. No session → no seed (matches
 * `computePromptCacheKey(undefined)`).
 */
export function councilPromptCacheSeed(sessionId: string | undefined, modelId: string): string | undefined {
  if (!sessionId || !cacheAffinityHeadersEnabled()) return undefined;
  return `council:${sessionId}:${modelId}`;
}

/**
 * Resolve a council model and its per-call providerOptions through the same
 * per-turn path the main loop and workers use: `cacheSessionId` feeds the
 * provider-agnostic cacheAffinity headers, `buildTurnProviderOptions` the body
 * key (openai.promptCacheKey → OAuth `session-id`/`thread-id`). Resolve-time
 * factory defaults (e.g. OAuth `store:false`) stay underneath. A model with no
 * catalog provider keeps the resolve-time options (buildTurnProviderOptions
 * requires one; the council has always served such models).
 */
export function resolveCouncilRuntime(
  modelId: string,
  sessionId: string | undefined,
  cacheSessionId?: string,
): { runtime: ResolvedModelRuntime; providerOptions: Record<string, unknown> | undefined } {
  // `sessionId` stays the attribution id (usage rows, scope tables); the cache
  // identity is separate because a detached council has no persisted session.
  const seed = councilPromptCacheSeed(cacheSessionId ?? sessionId, modelId);
  const runtime = resolveModelRuntime(modelId, {
    stage: "council",
    sessionId,
    ...(seed ? { cacheSessionId: seed } : {}),
  });
  const providerOptions =
    seed && runtime.modelInfo?.provider
      ? buildTurnProviderOptions(runtime, { sessionId: seed })
      : (runtime.providerOptions as Record<string, unknown> | undefined);
  return { runtime, providerOptions };
}
