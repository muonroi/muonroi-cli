# Cost Control (orchestrator-flagship preserved) Implementation Plan — v2

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut per-session spend of the flagship-orchestrator + cheap-worker design without losing agent context and without changing who orchestrates.

**Architecture:** Ship only the levers proven safe: full-cost measurement, debounced progress wakes with a stricter worker contract, and a stable worker prompt-cache key chosen by A/B. Two levers are evidence-gathering only: a $-weighted simulation decides whether recoverable tool-result stubbing (B4) is worth redesigning, and an instrumented A/B finds why gpt-6.3-astra reads no cache. Every lever has an env kill switch and a same-task A/B acceptance line in dollars, workers included.

**Tech Stack:** Bun + TypeScript, AI SDK v6, vitest, SQLite `~/.muonroi-cli/muonroi.db`, cost log `~/.muonroi-cli/logs/application-YYYY-MM-DD.jsonl`.

**Spec:** Audit of 2026-12-16 (sessions `63b5a05fece7`, `c5d945a29333`) plus three independent Opus reviews of v1 (numbers reproduced; code claims checked; stability adversarial). Memory: `project_cost_audit_worker_blindspot_compaction.md`.

## Baseline (reproduced independently)

| Fact | Value | Source |
|---|---|---|
| 63b5 orchestrator / detached jobs | $14.38 / $8.54 (plain workers ≈ $7.46; council job `nimble-violet-panda` $1.28 incl. $0.66 flagship research) | `usage flow-metrics 63b5a05fece7`, cost log |
| Cache-read: orchestrator / workers | 81.1% / 9.8% | same |
| Orchestrator spend in wake turns | 63b5 $7.09 of $14.38; c5d9 $3.14 of $4.44 | `messages` ⨝ `usage_events` (0 NULL seq, monotonic) |
| Progress-only wakes (63b5) | 19 calls / $2.59 ceiling; 6 wakes with no follow-up action = $0.90 floor; 4 wakes led to `delegation_send` (seq 29, 94, 110) or reads (185) | reviewer 1 + 3 |
| Seq 94 | worker sent a blocker as `kind=progress` ("Need parent baseline diff/verification support"); main steered it | `messages` seq 94 |
| Per-call input | 7,299 → 103,891 tokens over 91 calls; 0 compactions; `contextPrunedChars=0` | `usage_events`, `prompt_breakdown` |
| Tool results share | 41.9% of sent chars; read_file ≈ 16.6% of prompt chars (39.6% of tool-result chars). Shares are chars, not dollars | reviewer 1 |
| B4 on a 1.05M reasoning model | fires at ≈315k tokens; on 63b5 a 400K-char cap fires on 2/91 calls, a 200K cap on 53/91 | reviewer 3 |
| B4 side effects | when it fires with >30 messages, `sliceMessageHistory(messages, 30)` drops older whole turns incl. assistant text and the original request (`subagent-compactor.ts:790-792, 1392-1438`); stub text has no retrieval call (`:678`) | read on disk |
| Cross-turn replay | `requestHistoryReusedChars=0` on every call of 63b5 and 98472786 (`tool-engine.ts:1881` clears it when working context is active) | `prompt_breakdown` |
| Pre-232f4283 regime (5bc8e7fc1bc0) | 12 summary compactions at 11–22% of window, 42% cache, 25 `retrieve_tool_result` calls / 174 | `compactions`, `tool_calls` |
| Worker cache key | none: `persistSession:false` → no session → `stream-runner.ts:1070` gets `sessionId: undefined` (`orchestrator.ts:885, 2477`; `capabilities.ts:293`) | read on disk |
| gpt-6.3-astra main (c5d9) | 21/21 calls cache_read 0; shape has `forceReasoning` (added in c2609237, 2026-12-16 10:39 +07) | `usage_events` |
| `forceReasoning` alone | worker `clever-ivory-otter` (gpt-6.1-sol, same new build) read 59,264 / 186,353 cached (32%) | cost log 04:24:17Z |

## Global Constraints

- Orchestrator stays on the flagship route (`routing-fixed:orchestrator-flagship`).
- LLM summary compaction triggers unchanged (`getAutoCompactAbsoluteFloorTokens(cw > 200_000) = 0`, threshold pct 0.4) — commit 232f4283, user decision after early context loss.
- No production change to B4 (top-level stub compaction) in this plan. Any later B4 change requires: `sliceMessageHistory` off for `label: "top-level"`, stub naming `retrieve_tool_result({"tool_call_id":…})`, and a cross-turn-stable stub boundary.
- `/ideal` keeps "no limits" (`isIdealRunUnlimited()`).
- Every shipped lever has an env kill switch restoring legacy behavior.
- Acceptance of every shipped lever = same-task A/B in dollars including workers (`usage forensics` after Task 1).
- No hardcoded model/provider IDs in production code; no silent catch.
- `src/ui/use-app-logic.tsx` is `@ts-nocheck`: read every callee you touch.
- Live probes isolate `HOME`, `USERPROFILE`, `MUONROI_CLI_HOME` in a temp dir (`-m` persists `defaultModel`).
- Gate: `bun run typecheck`, touched tests; before push the full `bunx vitest run` + harness suite, 0 failures. The muonroi-tools MCP binary must be rebuilt for the live `usage_forensics` tool to change.

## Review Focus

1. A worker blocked but sending `kind=progress` (the real seq-94 text) still reaches main promptly — Task 2 test `first progress per job wakes`.
2. A `kind=question` mixed with progress wakes immediately — Task 2 test `question in mixed batch wakes`.
3. Progress followed by a terminal/failed notice wakes even inside the debounce window — Task 2 test `terminal wakes inside window`.
4. A message body containing the text `kind=question` must not be parsed as a header — Task 2 test `body kind= ignored`.
5. A worker on a provider whose capability emits no cache key (anthropic) gets none from the seed — Task 4 test `seed adds no key for non-openai capability`.

---

## Phase A — Measure full cost

### Task 1: Detached-job spend in `usage forensics` / MCP `usage_forensics`

**Files:** Modify `src/cli/flow-metrics.ts:390-408` (extract reader), `src/cli/cost-forensics.ts:46-60,123,300`. Test `src/cli/cost-forensics-workers.test.ts`.

**Interfaces:**
- Produces `loadCostRows(fromMs: number, toMs: number, home?: string): FmCostRow[]` exported from `flow-metrics.ts` (moved body; flow-metrics calls it).
- Produces `CostForensicsSummary.workerCost?: { usd: number; runs: number; inputTokens: number; cacheReadTokens: number; exactRows: number; ambiguousUsd: number }` and `totalCostUsdInclWorkers: number`. Rows are per job run, not per call.
- Consumes `attributeWorkerCost` (`flow-metrics-aggregate.ts:352`), which drops cost rows matching a `usage_events` row on model + input tokens — fixtures must use distinct input token counts. Respect the existing `until` cutoff (`cost-forensics.ts:124`).

- [ ] **Step 1: Failing test**: temp home, one `usage_events` row (session `s1`, $1.00, input 1000); cost log rows tagged `parentSessionId:"s1"` ($0.30 input 2001, $0.20 input 2002) and `"s2"` ($0.50). Assert `totalCostUsd === 1.0`, `workerCost.usd === 0.5`, `workerCost.runs === 2`, `totalCostUsdInclWorkers === 1.5`; with `until` before the worker rows, `workerCost.usd === 0`.
- [ ] **Step 2: Run** `bunx vitest run src/cli/cost-forensics-workers.test.ts` → FAIL.
- [ ] **Step 3: Implement**; `printCostForensics` adds `detached jobs: $X · N runs · cache-read P%` and `total incl. detached jobs: $Y`; JSON carries both.
- [ ] **Step 4: Run** it + `src/cli/cost-forensics-diagnostics.test.ts src/cli/flow-metrics-aggregate.test.ts` → PASS.
- [ ] **Step 5: Real data**: `bun run src/index.ts usage forensics 63b5a05fece7` shows `$8.54` and `$22.92`.
- [ ] **Step 6: Commit** `feat(usage): include detached job spend in cost forensics`.

## Phase B — Orchestrator wakes

### Task 2: Debounced progress wakes + blocked-means-question contract

Notices are persisted before return (`orchestrator.ts:1774-1780`), so a deferred progress notice is seen on the next wake or user turn. The UI tick (`use-app-logic.tsx:5134`) is the only model-waking site; `/ideal` autopilot waits on completion notices (`ideal-autopilot.ts:40, 346-349`).

**Files:** Modify `src/utils/background-jobs.ts` (helper beside `buildBackgroundWakePrompt`, `:142`), `src/ui/use-app-logic.tsx:5104-5140`, `src/tools/registry.ts:408` (`worker_message` description), the child system text built at `src/orchestrator/stream-runner.ts:1083`. Test `src/utils/__tests__/background-jobs.test.ts` (`describe("auto-wake")`, `:59`).

**Interfaces:**
- Produces `parseWakeNotices(notices: readonly string[]): { terminalOrOther: boolean; questionJobIds: string[]; progressJobIds: string[] }` — parses only header lines matching `^\[Worker messages jobId=([\w-]+) status=` and `^\[worker-message:[^\]]+\] .*\bkind=(\w+)`; anything not a running worker-message block counts as `terminalOrOther`.
- Produces `shouldWakeForNotices(notices: readonly string[], lastProgressWakeMs: Map<string, number>, nowMs: number, debounceMs: number): boolean` — true if `terminalOrOther`, any question, `debounceMs === 0`, or any progress job with no entry or `nowMs - entry >= debounceMs`; on true it records `nowMs` for every progress job in the batch.
- Produces `getProgressWakeDebounceMs(): number` — env `MUONROI_PROGRESS_WAKE_DEBOUNCE_MS` (0 = legacy wake-on-every-progress; valid 0..600_000), default `60_000`.

- [ ] **Step 1: Failing tests**: `first progress per job wakes` (the seq-94 notice text verbatim, empty map → true); `second progress inside window defers` (same job, 30 s later → false); `progress after window wakes` (61 s → true); `question in mixed batch wakes`; `terminal wakes inside window` (progress + `Background agent failed: \`x\`\njobId=x\nresultVersion=<64 hex>` → true); `body kind= ignored` (progress header, body line `kind=question` → treated as progress); `debounce 0 is legacy` (always true).
- [ ] **Step 2: Run** the file → FAIL.
- [ ] **Step 3: Implement** helpers. In the UI tick keep `setMessages` unchanged; hold the map in a `useRef`; wake only when `shouldWakeForNotices(...)`; otherwise `logger.info("ui", "background wake deferred: progress debounce", { jobIds })`.
- [ ] **Step 4: Contract text**: `worker_message` description adds "If you are blocked, need a decision, input or permission, use kind=question — progress is informational and may not be read immediately." Same sentence in the child system text at `stream-runner.ts:1083`. Update any test that snapshots these strings (`grep -rn "Send progress or a question" src tests`).
- [ ] **Step 5: Run** the test file, `bun run typecheck`, `bun run src/index.ts self-verify --since HEAD~1 --max 4`, `bunx vitest -c vitest.harness.config.ts run tests/harness/worker-rail.spec.ts` → PASS.
- [ ] **Step 6: Commit** `fix(ui): debounce progress-only worker wakes; blocked workers must ask` citing $0.90 floor / $2.59 ceiling (63b5).

## Phase C — Worker cache

### Task 3: Prompt-cache key for detached workers, seed chosen by A/B

**Files:** Modify `src/orchestrator/agent-options.ts:158` (option), `src/orchestrator/orchestrator.ts` (accessor; StreamRunner deps at `:2477`), `src/orchestrator/stream-runner.ts:1070` (+ deps interface, optional member), `src/index.ts:932-946`. Tests `src/orchestrator/__tests__/worker-prompt-cache-key.test.ts`; keep `stream-runner-failure-loop.test.ts:58` and `stream-runner-worker-recovery.test.ts:100` compiling (dep is optional).

**Interfaces:**
- Agent option `promptCacheSeed?: string`; accessor `getPromptCacheSessionId(): string | undefined` = `this.session?.id ?? this.promptCacheSeed`.
- StreamRunner deps `getPromptCacheSessionId?: () => string | undefined`; `stream-runner.ts:1070` uses it, falling back to `getSessionId()`.
- `runBackgroundDelegation` sets the seed from `MUONROI_WORKER_CACHE_SEED` mode: `delegation` → `delegation:${id}`, `parent-model` (default until Step 5 decides) → `worker:${parentSessionId}:${model}`, `off` → no seed (kill switch).

- [ ] **Step 1: Failing tests**: StreamRunner prepared `childProviderOptions.openai.promptCacheKey === computePromptCacheKey("worker:p1:m1")` when deps return that seed and no session; `session wins over seed`; `seed adds no key for non-openai capability`; mode `off` → no key.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** + `bunx vitest run src/orchestrator src/providers`, `bun run typecheck` → PASS.
- [ ] **Step 5: Live A/B (isolated home)**: same read-only worker brief (≥ 6 tool rounds, catalog balanced openai model) × 3 arms (`off`, `delegation`, `parent-model`), 2 concurrent workers per arm for `parent-model`. Compare `context.usage.cached / input` (or `cachedInputTokens / actualInputTokens`) per run. Set the default to the best arm; record the table in the commit.
- [ ] **Step 6: If the best arm stays < 50% cache-read**: record per-step prompt prefixes with `MUONROI_DEBUG_LLM_WIRE=1` and test whether the task-context fold (`task-context.ts:172, 205-220`, revision bump via `observe()` at `stream-runner.ts:1474`) rewrites the first user message between steps; report, do not fix in this task.
- [ ] **Step 7: Commit** `fix(worker): stable prompt-cache key for detached workers`.

## Phase D — Evidence-only levers

### Task 4: gpt-6.3-astra zero cache — provenance + A/B

**Files:** Modify the cost-log entry written from `recordUsage` (`src/usage/cost-log.ts` `CostLogEntry`, filled where `orchestrator.message` rows are appended) and the usage normalizer `src/orchestrator/tool-utils.ts:240-281`; fingerprint in `capturePromptBreakdown` (`tool-engine.ts:1776`). Test `src/orchestrator/__tests__/cache-provenance.test.ts`.

**Interfaces:**
- Normalizer also returns `cacheCandidates: { cachedInputTokens?: number; inputTokenDetailsCacheRead?: number; openaiCachedPromptTokens?: number; rawPromptCacheHit?: number }` (every source, not the first non-null — `??` currently stops at a `0`); the cost-log row carries it.
- `prompt_breakdown` gains `prefixFingerprint: { system: string; tools: string; firstUser: string }` (12 hex of sha256) and `firstDivergentMessageIndex: number | null` vs the previous call of the same session.

- [ ] **Step 1: Failing tests**: candidates keep all four values when several are present, including a `0`; identical fingerprints for calls differing only after message 2; `firstDivergentMessageIndex` points at the first changed message.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; typecheck.
- [ ] **Step 5: A/B probe (isolated home, same build)**: 4-step headless runs: gpt-6.3-astra with `forceReasoning` (current), gpt-6.3-astra with it disabled for the probe only, gpt-6-astra with it. Read candidates + fingerprints.
- [ ] **Step 6: Decide** in `reports/cache-6.3-astra-2026-12.md`: fingerprint changes → fix the moving part; stable + all candidates absent → reporting gap; stable + candidates present and 0 only with `forceReasoning` → gate the flag per model via catalog capability; stable + 0 in every arm → provider-side, document in catalog notes.
- [ ] **Step 7: Commit** `feat(usage): record cache-field candidates and prefix fingerprints`.

### Task 5: B4 budget — $-weighted simulation (no production change)

**Files:** Create `scripts/bench/b4-budget-sim.ts`; output `reports/b4-budget-sim-2026-12.md`.

- [ ] **Step 1**: Rebuild per-step history using `prompt_breakdown.stepNumber`/`messagesCount` (not `message_seq`, which is the turn's user seq — 91 calls share 34 values in 63b5).
- [ ] **Step 2**: Model the prompt cache as longest common prefix with the previous request; price fresh vs cached from the catalog; calibrate the no-change arm against real `usage_events` cost (report the calibration error).
- [ ] **Step 3**: Arms: no-change; B4 at 200K/320K chars **with** the 30-message slice; same **without** the slice and with a cross-turn-stable boundary. Model per-turn hysteresis reset (`tool-engine.ts:1848`) and `requestHistory.clear()` (`:1881`). Report $ per arm, cache breaks per turn, messages dropped by the slice, stubbed bytes by tool.
- [ ] **Step 4: Go/no-go** for a separate implementation plan: GO only if the no-slice stable-boundary arm saves ≥ 15% of orchestrator $ on 63b5 and ≥ 10% on 98472786f4b8; otherwise close the lever and record why.
- [ ] **Step 5: Commit** script + report.

## Phase E — Acceptance

### Task 6: Same-task A/B on a real workload

- [ ] **Step 1**: In a temp clone, run the same plan→workers→verify task twice through the MCP harness: all kill switches legacy (A) vs shipped defaults (B). Budget cap $25 per arm.
- [ ] **Step 2**: Compare via `usage forensics` + `usage flow-metrics`: total incl. detached jobs, orchestrator wake spend, worker cache-read %.
- [ ] **Step 3: Pass lines**: B total ≤ A total × 0.85; task reaches its goal in both; B's `delegation_send` replies to blocked workers not delayed past one debounce window; summary compactions unchanged.
- [ ] **Step 4**: Full gate before push.

## Proposed, pending user decision (not part of execution until approved)

- **Phase F — Council quality** (evidence: job `nimble-violet-panda`): leader `panel_select`, `evaluate`, `plan_debate` all failed (logged `"[object Object]"`, `council/llm.ts:983`) yet the verdict said `confidence: high`; Critical Reviewer = same model as the plan author; research ran on the flagship ($0.66 of $1.28); 2 of 3 revalidations errored (`gpt-5.4` not allowed on the ChatGPT Codex account; one unclassified after 17 tool calls). Candidate tasks: serialize non-Error failures; mark degraded councils and refuse them as plan admission; reviewer from a different model than the author (catalog-driven); research on a cheap model; entitlement check before dispatch.
- **Phase G — Risk-tiered verification**: host grounding (`worker-grounding.ts`) + cheap cross-check by default; flagship spot-check only for push/delete/migration/root-goal completion; trivial requests stay single-call.

## Deferred

- Batching `[background jobs finished]` wakes (63b5: 27 calls / $4.10; c5d9 rows 32/33 duplicated 57 s apart).
- Shrinking reference-tool outputs at source (`worker_capabilities` 11k chars, `flow_status` 5.7k).

---

## Phase F — Council quality (approved by the user 2026-12-16: "council is the backbone")

Evidence: council probes councilprobe-1 (with OPENAI_API_KEY) and councilprobe-2 (key removed), pinned build 1d8e0935, same brief as job nimble-violet-panda. Ledger: `.superpowers/sdd/2026-12-16-cost-control/progress.md`.

| # | Task | Proven cause / evidence |
|---|---|---|
| F1 | Initialize subscription auth before `runCouncilV2` (detached council path) | `runCouncilV2` (orchestrator.ts:4002) never calls `_initOAuthProvider()` (only processMessage / refreshAuthentication / runTaskRequest:2561-2562 do); the Agent ctor registers an API-key factory (orchestrator.ts:1174); `ensureCouncilFactory` reuses it (council/llm.ts:81). Probe 1: leader panel_select/evaluate/plan_debate → `credit_balance_exhausted`; probe 2 (no key): → `Incorrect API key provided: oauth`; both succeed only after research's runTaskRequest inits OAuth. |
| F2 | Serialize council failures | stream error events are plain objects → `String(err)` = "[object Object]" (council/llm.ts:~983); real body only in console.error |
| F3 | Degraded councils are marked and never count as plan admission | both probes: 3 leader phases failed, generic stances, yet `confidence: high` |
| F4 | Council generate/debate prompt-cache key | council calls use resolve-time `runtime.providerOptions` (council/llm.ts:932,1144,1389) built without sessionId (base.strategy.ts:88-91) → no prompt_cache_key → OAuth wrapper adds no session-id; measured 0% on every generate/debate call in both probes |
| F5 | Council research on a cheap model | research #2 ran on the leader flagship (gpt-6.3-astra, $0.24-0.34, ~33% of council cost) |
| F6 | Critic model ≠ plan author model (catalog-driven) | morning run: Critical Reviewer = gpt-6-astra = author |
| F7 | Detached council interaction logging | `logInteraction("unknown", …)` → FOREIGN KEY constraint failed, later errors suppressed |
| F8 | Entitlement check before revalidation dispatch | morning: revalidation dispatched to a model rejected for ChatGPT accounts (HTTP 400) |
| F0 | Auth policy: ambient env API keys are never primary or implicit backup; only explicit opt-in (first-run provider choice / keys set) | user decision 2026-12-16 |

Order: F1 → F2 → live probe → F3 → F4 → F5 → live probe → F6 → F7 → F8 → F0. Every live probe runs with `env -u OPENAI_API_KEY`.
