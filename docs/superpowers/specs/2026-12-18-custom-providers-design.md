# Declarative custom providers — design

Status: approved by the user 2026-12-18 ("duyệt"), plan approved ("ok duyệt plan").

## Intent

When an official subscription or key runs out (session 25c298e68ca6: OpenAI 429 "usage limit"), the user wants to plug in a third-party proxy or another vendor (Kimi, an OpenAI-compatible reseller, …) **without code changes**. muonroi-cli keeps maintaining only the official providers (`ProviderId`, 8 ids). Anything else is described by config and spoken to over one of three wire protocols the CLI already implements.

## User decisions (verbatim intent)
- Custom providers do **not** share the official catalog.
- Price and every other undeclared metadata field is **unknown / not supported**: no guessing, no borrowing from catalog rows.
- Config must stay minimal ("không cần config quá rườm rà").

## Goals
1. `user-settings.json` → `customProviders: { <name>: { protocol, baseURL, apiKeyEnv, models } }`.
   - `protocol` ∈ `openai-chat` | `openai-responses` | `anthropic`.
   - `models`: an array of ids, or `"discover"` (`GET <baseURL>/models`, cached; failure is reported, never silent).
   - Optional per-model `contextWindow` is the ONLY extra field, so auto-compaction can work. It is optional: unknown means no auto-compaction, and the UI says so.
2. Custom model ids are namespaced `<name>/<model>`. The wire receives `<model>` (prefix stripped).
3. A custom model can be the session's main model (`/model`, defaultModel) and can be pinned explicitly in `roleModels`.
4. `/provider add` (TUI) + `muonroi-cli provider add|list|remove` (CLI):
   - asks for name, protocol, baseURL and the key;
   - stores the key in `~/.muonroi-cli/.env` under `<NAME>_API_KEY`;
   - probes the endpoint (`/models` + one 1-token request) before saving;
   - refreshes the picker without a restart.
5. Unknown price shows as "unknown", never "$0". It never writes NaN to `cost_micros`. Spend caps cannot apply, and the UI says that once.

## Non-goals
- No shared or merged catalog, no pricing/capability inference, no per-vendor quirks.
- Custom models are **not auto-selected** as workers, council members, tier-routed models, research or vision models. They are used only when the user picks or pins them (the recommended default from recon §7, consistent with "unknown = not supported").
- No OAuth/subscription login for custom providers (API key only).
- The legacy `Adapter` path (mock-LLM/smoke) is not extended.

## Anti-goals
- A custom id silently resolving to an official model (the `getModelInfo` gateway-prefix fallback).
- A custom model silently invisible because "unknown context" was encoded as 0 (`canServeTextRequests`).
- Showing $0 spend for a paid proxy.
- An env var named like an official one (e.g. `OPENAI_API_KEY`) being overwritten by `/provider add`.

## Approaches considered
- **A (chosen): synthesized rows in `MODELS` + one `CustomProviderStrategy`.**
  - Custom rows (`provider = <name>`, exact ids) are appended inside `loadCatalog()`, so the picker, getModelInfo and the policy paths see them.
  - `getProviderStrategy` / `createProviderFactory` / `loadKeyForProvider` consult a custom-provider registry before throwing.
  - Cost: widen the ProviderId-keyed lookups at the listed choke points.
- B: a separate parallel model registry for custom models. It duplicates the picker, routing and policy plumbing; rejected.
- C: only the existing `providers.<official>.baseURL` override. It already works for "official protocol through a proxy", but there is one slot per provider and no new vendors; kept as-is, not the feature.

## Measured facts the build must respect (recon 2026-12-18)
- Real wire path = strategies (`src/providers/strategies/*`) + `createProviderFactory` + `streamText`. The `Adapter` path is legacy.
- `@ai-sdk/openai@3.0.54`: `provider(id)` = Responses API (`node_modules/@ai-sdk/openai/dist/index.js:6719-6739`); chat needs `.chat(id)`.
  - So: `openai-chat` → `createOpenAICompatible` (as the DeepSeek/ZAI/StepFun strategies do); `openai-responses` → `createOpenAI(...).responses(id)` without `store: true`; `anthropic` → `createAnthropic({apiKey, baseURL})`.
  - Always pass the key: both SDKs fall back to `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` env otherwise.
- `loadCatalog()` (`src/models/registry.ts:23`) resets `MODELS` on every call, so injection lives inside it.
- `getModelInfo` gateway-prefix fallback: custom rows must be exact matches, checked before the fallback.
- `canServeTextRequests`: unknown context must not be encoded as 0.
- `estimateCostMicros` (`src/storage/usage.ts:142`) multiplies undefined price, giving NaN; it needs a guard. Policy sorts compare undefined prices, giving NaN; custom rows are excluded from those paths anyway (non-goal), but they must not crash.
- Key plumbing choke points: `loadKeyForProvider` (keychain.ts:233), `getConfiguredProviders`, `isProviderReachable`, `configuredWorkerProviders`.
- `getDisabledProviders`/`isProviderDisabled` filter by `ALL_PROVIDER_IDS`: disabling a custom provider needs a widened filter.
- Hard-coded provider lists: `VISIBLE_PROVIDERS`, `SPLASH_PROVIDERS`, `ALL_PROVIDERS` (screen-models.ts).
- Slash registration: `registerSlash` + `SLASH_MENU_ITEMS` + the menu-parity test. CLI: commander group like `keys`.
- `fetchProviderModels` (cli/config/provider-fetch.ts:36) hard-codes `/v1/models` via `new URL("/v1/models", base)`, which drops a baseURL path prefix. Discovery must join paths correctly.

## Constraints
- Zero Hardcode Rule: custom names and ids come from user settings, which is an allowed source. The official `ProviderId` union stays closed.
- A custom name must not collide with `ALL_PROVIDER_IDS` and must not contain "/". Validation is tolerant (bad entries are skipped and reported, never crash boot).
- No Silent Catch. Never read `.env*` in tooling; keys go through env-store.
- The test suites must stay hermetic (P0-3): probes in tests use loopback servers.

## Left to the builder
The exact settings validator shape; where the custom registry module lives; whether `discover` caches in memory or on disk; the exact UI copy for "unknown price / no auto-compaction".
