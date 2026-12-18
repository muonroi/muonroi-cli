# Declarative Custom Providers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user adds a third-party or proxy provider by config (`customProviders`) or `/provider add`, and uses its models as `<name>/<model>` without any code change. The official catalog stays untouched, and undeclared metadata stays unknown.

**Architecture:** Custom rows (exact ids `<name>/<model>`, `provider = <name>`) are appended to `MODELS` inside `loadCatalog()`. One `CustomProviderStrategy` per entry builds an AI-SDK factory for its protocol. The ProviderId choke points (strategy registry, factory, key loading, disabled filter) consult a small custom-provider registry before throwing. Custom models are never auto-selected; the user picks or pins them.

**Tech Stack:** Bun, TypeScript, AI SDK v6 (`@ai-sdk/openai-compatible@2.0.42`, `@ai-sdk/openai@3.0.54`, `@ai-sdk/anthropic@3.0.72`), vitest 4.1.5, OpenTUI.

**Spec:** `docs/superpowers/specs/2026-12-18-custom-providers-design.md` (copy from scratchpad when the branch is created).

## Global Constraints
- Settings key `customProviders: Record<name, { protocol: "openai-chat" | "openai-responses" | "anthropic"; baseURL: string; apiKeyEnv: string; models: string[] | "discover"; contextWindow?: Record<modelId, number> }>`. `contextWindow` is the ONLY optional metadata.
- Name: `/^[a-z0-9][a-z0-9-]{0,31}$/`, must not equal any `ALL_PROVIDER_IDS` entry, no "/". Invalid entries are skipped with one `console.warn` naming the entry and the reason. Boot never crashes.
- Custom model id = `<name>/<model>`. The wire model id = `<model>` (strip exactly the `<name>/` prefix).
- Protocol → SDK: `openai-chat` → `createOpenAICompatible({ name, baseURL, apiKey, supportsStructuredOutputs: false })(wireId)`; `openai-responses` → `createOpenAI({ apiKey, baseURL }).responses(wireId)` with NO `store: true`; `anthropic` → `createAnthropic({ apiKey, baseURL })(wireId)`.
- Always pass the custom key explicitly. Never let the SDK fall back to `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`.
- Unknown price is shown as `unknown`, never `$0`, and never writes NaN to `cost_micros`.
- Custom rows: `tier` undefined, `tierRouting: false`, `roles` undefined, prices undefined, `contextWindow` = declared value or undefined. Never 0.
- Custom models are excluded from worker eligibility, council candidate pools, tier routing, research and vision selection.
- Zero Hardcode Rule: no official model/provider literals in production code. `ProviderId` stays a closed union.
- No Silent Catch; never read `.env*`; tests are hermetic (loopback servers only; the suite blocks other egress).
- Commit trailers: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01DtoU2rm3jWBj4wRhBzfRAE`; subject lowercase, ≤72 chars.

## Review Focus
1. `getModelInfo("<custom>/<model-that-also-exists-officially>")` must return the custom row, never the official one via the gateway-prefix fallback (Task 2 test).
2. A custom model with no declared contextWindow must still appear in the picker and be usable as the main model (Task 2 test on `canServeTextRequests`).
3. A `baseURL` with a path prefix (`https://host/proxy/v1`) must hit `https://host/proxy/v1/models` and `…/chat/completions`, not `https://host/v1/…` (Task 3 and Task 5 tests).
4. `apiKeyEnv` naming an official var (e.g. `OPENAI_API_KEY`) is refused by `/provider add`, so the official key is never overwritten (Task 6 test).
5. A custom provider whose key env var is missing fails with a named error at first use, not a generic 401 from the SDK's env fallback (Task 3 test).

---

### Task 1: Custom provider config and validation

**Files:**
- Create: `src/providers/custom/config.ts`
- Modify: `src/utils/settings.ts` (add the `customProviders?` field to `UserSettings`, ~:325)
- Test: `src/providers/custom/__tests__/config.test.ts`

**Interfaces:**
- Produces:
  - `type CustomProtocol = "openai-chat" | "openai-responses" | "anthropic"`
  - `interface CustomProviderConfig { name: string; protocol: CustomProtocol; baseURL: string; apiKeyEnv: string; models: string[] | "discover"; contextWindow?: Record<string, number> }`
  - `getCustomProviders(settings?: UserSettings): CustomProviderConfig[]` (validated; invalid entries skipped + warned once per process per entry)
  - `isCustomProvider(name: string): boolean`
  - `getCustomProvider(name: string): CustomProviderConfig | undefined`
  - `customModelId(name: string, model: string): string` and `splitCustomModelId(id: string): { name: string; model: string } | undefined` (only for registered names)

- [ ] **Step 1: Tests**
  - A valid entry round-trips.
  - Each of these is skipped with a warning naming entry + reason: name `openai` (collision), name with "/", name with uppercase, protocol `grpc`, baseURL `ftp://x`, apiKeyEnv `1BAD`, models `[]`.
  - `contextWindow` values ≤ 0 or non-integer are dropped (the model stays, the context stays unknown).
  - `splitCustomModelId("kimi/kimi-k2")` returns `{name:"kimi", model:"kimi-k2"}` only when `kimi` is configured; `splitCustomModelId("openrouter/x")` with no such provider returns undefined.
- [ ] **Step 2:** Run `bunx vitest run src/providers/custom/__tests__/config.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement. Read settings tolerantly (no throw on garbage, in the style of `getDisabledProviders`).
- [ ] **Step 4:** Run again. Expected: PASS. Then run `bunx tsc --noEmit`.
- [ ] **Step 5:** Commit `feat(providers): add custom provider config and validation`.

### Task 2: Custom catalog rows

**Files:**
- Create: `src/providers/custom/catalog.ts`
- Modify: `src/models/registry.ts` (`loadCatalog` :23 appends rows after the server rows; `getModelInfo` :67 resolves custom ids by exact match before the gateway-prefix fallback; `canServeTextRequests` :165 treats `contextWindow === undefined` as unknown → text-capable)
- Modify: `src/utils/settings.ts` `getDisabledProviders`/`isProviderDisabled` (~:1722) to accept configured custom names
- Test: `src/providers/custom/__tests__/catalog.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: `customModelRows(providers: CustomProviderConfig[], discovered: Map<string, string[]>): ModelInfo[]`; `setDiscoveredModels(name: string, ids: string[]): void` (used by Task 5).

- [ ] **Step 1: Tests**
  - After `loadCatalog()` with a mocked server catalog plus `customProviders.kimi = {models:["kimi-k2"]}`, `getModelInfo("kimi/kimi-k2")` returns `provider: "kimi"`, `inputPrice: undefined`, `contextWindow: undefined`, `tier: undefined`.
  - A second `loadCatalog()` call still contains the row.
  - Review Focus 1: with official `gpt-5.4` in the catalog and a custom `proxy` listing `gpt-5.4`, `getModelInfo("proxy/gpt-5.4").provider === "proxy"`, while `getModelInfo("gpt-5.4")` stays official.
  - Review Focus 2: `canServeTextRequests(row)` is true for a row with undefined contextWindow; an official row with `contextWindow: 0` stays false.
  - A declared `contextWindow.kimi-k2 = 128000` flows to the row.
  - `getModelByTier` never returns a custom row.
  - `isProviderDisabled("kimi")` honours `disabledProviders: ["kimi"]`.
- [ ] **Step 2:** Run `bunx vitest run src/providers/custom/__tests__/catalog.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Then run `bunx vitest run src/models src/utils`. Expected: no regressions.
- [ ] **Step 4:** Commit `feat(models): inject custom provider rows into the catalog`.

### Task 3: Strategy, factory and keys

**Files:**
- Create: `src/providers/custom/strategy.ts` (`CustomProviderStrategy extends BaseProviderStrategy`)
- Modify: `src/providers/strategies/registry.ts:35` (`getProviderStrategy` returns the custom strategy for a configured name before throwing)
- Modify: `src/providers/runtime.ts:132,171` (`createProviderFactory(Async)` skips `PROVIDER_ENDPOINTS` / subscription logic for custom names)
- Modify: `src/providers/keychain.ts:233` (`loadKeyForProvider` branches to `loadKeyForCustomProvider`)
- Test: `src/providers/custom/__tests__/strategy.test.ts`

**Interfaces:**
- Consumes: Tasks 1-2.
- Produces:
  - `loadKeyForCustomProvider(cfg: CustomProviderConfig): string`. Reads `process.env[cfg.apiKeyEnv]`, enrolls it in the redactor, and throws `CustomProviderKeyMissingError(name, apiKeyEnv)` when empty. No 20-char minimum.
  - `class CustomProviderStrategy { constructor(cfg: CustomProviderConfig) }` with capabilities = the reliable defaults (`getProviderCapabilities(<unknown>)`).

- [ ] **Step 1: Tests**
  - Each protocol is tested against a loopback `http.createServer` at `http://127.0.0.1:<port>/proxy/v1` that captures one request and replies with a minimal valid stream for that protocol. `streamText` through the factory for `kimi/kimi-k2` asserts:
    - path `/proxy/v1/chat/completions` (openai-chat), `/proxy/v1/responses` (openai-responses), `/proxy/v1/messages` (anthropic);
    - body `model === "kimi-k2"` (prefix stripped);
    - auth header carries the custom key (`Authorization: Bearer` or `x-api-key` for anthropic);
    - openai-responses body has no `store: true`.
  - Review Focus 5: with `OPENAI_API_KEY` set to a fake value and the custom env var unset, creating the factory throws `CustomProviderKeyMissingError` naming the env var, and the server receives nothing.
  - `getProviderStrategy("not-configured")` still throws as before.
- [ ] **Step 2:** Run `bunx vitest run src/providers/custom/__tests__/strategy.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement per the Global Constraints protocol table.
- [ ] **Step 4:** Run again, then `bunx vitest run src/providers`. Expected: PASS, no regressions.
- [ ] **Step 5:** Commit `feat(providers): talk to custom providers over three protocols`.

### Task 4: Unknown price, and no auto-selection

**Files:**
- Modify: `src/storage/usage.ts:142` (`estimateCostMicros`: undefined price → `null`/unknown, never NaN)
- Modify: `src/orchestrator/orchestrator.ts:~1746` (per-call cost) and the status-bar spend rendering: unknown → `unknown` label
- Modify: `src/orchestrator/orchestration-policy.ts` (`eligibleWorkerModels`, `selectOrchestratorModel` sorts tolerate undefined prices; custom rows are never worker candidates)
- Modify: `src/council/leader.ts` candidate pools (exclude custom rows unless pinned by the user; pinned custom models are reachable when their key resolves)
- Test: `src/providers/custom/__tests__/cost-and-selection.test.ts`

**Interfaces:**
- Consumes: Tasks 1-3.
- Produces: `isCustomModel(id: string): boolean` (in `src/providers/custom/catalog.ts`).

- [ ] **Step 1: Tests**
  - `estimateCostMicros` for a custom row returns the unknown marker. The persisted usage row has `cost_micros` NULL (or the agreed unknown encoding), not NaN.
  - The status-bar spend formatter renders `unknown` when any call in the run is unpriced, and the known part otherwise.
  - `eligibleWorkerModels` never contains a custom id, even when the session's main model is custom.
  - The council candidate pool excludes custom ids unless `roleModels` pins one; a pinned custom model with a resolvable key is kept.
  - `selectOrchestratorModel` with a custom default model does not throw and does not produce NaN sorts.
- [ ] **Step 2:** Run the test file. Expected: FAIL.
- [ ] **Step 3:** Implement. If the existing `cost_micros` column is NOT NULL, store a separate unknown flag and leave the schema unchanged.
- [ ] **Step 4:** Run the test file, then `bunx vitest run src/orchestrator src/council src/storage`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(usage): show unknown cost and keep custom models out of auto-pick`.

### Task 5: Model discovery

**Files:**
- Create: `src/providers/custom/discover.ts`
- Modify: boot path that calls `loadCatalog()` (src/index.ts:~824) so discovery for `models: "discover"` entries runs before the picker is built (in parallel, with a per-entry timeout)
- Test: `src/providers/custom/__tests__/discover.test.ts`

**Interfaces:**
- Consumes: Task 1, and Task 2's `setDiscoveredModels`.
- Produces: `discoverModels(cfg: CustomProviderConfig, opts?: { timeoutMs?: number; fetchImpl?: typeof fetch }): Promise<{ ok: true; ids: string[] } | { ok: false; reason: string }>`.

- [ ] **Step 1: Tests** (loopback server)
  - Review Focus 3: `baseURL http://127.0.0.1:<p>/proxy/v1` requests `/proxy/v1/models`. Response `{data:[{id:"a"},{id:"b"}]}` → `["a","b"]`.
  - The anthropic protocol sends `x-api-key` + `anthropic-version`; openai-* protocols send Bearer.
  - A 401 / timeout / non-JSON response → `{ok:false, reason}` containing the status or "timeout", and one warning naming the provider.
  - A provider whose discovery fails contributes no rows but does not block boot.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement; join paths with string concat on a trimmed baseURL, never `new URL("/models", base)`.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(providers): discover custom provider models`.

### Task 6: `/provider add|list|remove` (TUI + CLI)

**Files:**
- Create: `src/providers/custom/manage.ts` (`addCustomProvider`, `removeCustomProvider`, `probeCustomProvider`)
- Create: `src/ui/slash/provider.ts`; modify `src/ui/slash/menu-items.ts`, `src/ui/app.tsx:187-204` (import), `src/ui/slash/__tests__/menu-parity.test.ts` (import list)
- Modify: `src/index.ts` (commander group `provider add|list|remove`, like `keys` at :1608) and `src/cli/` (a hidden key prompt via `promptHidden` from `cli/keys.ts`)
- Modify: `AGENTS.md` (one quick-reference row) and `README`/docs (a short "Custom providers" section with the JSON example)
- Test: `src/providers/custom/__tests__/manage.test.ts`; `tests/harness/provider-slash.spec.ts`

**Interfaces:**
- Consumes: Tasks 1-5.
- Produces:
  - `probeCustomProvider(cfg, apiKey): Promise<{ ok: boolean; models?: string[]; reason?: string }>` (`/models`, then a 1-token request).
  - `addCustomProvider(cfg: Omit<CustomProviderConfig,"apiKeyEnv"> & { apiKey: string }): Promise<CustomProviderConfig>`. Derives `apiKeyEnv = <NAME_UPPER_SNAKE>_API_KEY`, persists via `persistEnvVar`, read-modify-writes `customProviders`, reloads rows and the factory.
  - `removeCustomProvider(name): Promise<void>`. Removes the entry, `clearEnvVar(apiKeyEnv)`, and drops its rows.

- [ ] **Step 1: Tests**
  - Add with a passing loopback probe persists the settings entry and the env var, and the model appears in `getModelInfo` without reload.
  - A failing probe saves nothing and returns the reason.
  - Review Focus 4: a name deriving `OPENAI_API_KEY` (name `openai`) is refused by validation; an existing `<NAME>_API_KEY` that belongs to another custom provider is refused.
  - Remove clears the entry and the env var.
  - The key never appears in the slash command's echoed text, history or transcript. TUI add takes name, protocol and baseURL as args and collects the key through the existing hidden key-entry modal (the one behind `/providers` → K). If it cannot be reused, the builder reports that instead of inventing a new input path.
  - Harness spec: `/provider list` renders configured custom providers under a `<Semantic>` wrapper; `/provider add` with a loopback mock endpoint ends with the model visible in the picker.
- [ ] **Step 2:** Run the unit + harness spec. Expected: FAIL.
- [ ] **Step 3:** Implement. CLI `muonroi-cli provider add` prompts for the key hidden.
- [ ] **Step 4:** Run the unit + harness spec, `bun run lint:semantic`, `bunx tsc --noEmit`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(ui): add /provider add, list and remove`.
