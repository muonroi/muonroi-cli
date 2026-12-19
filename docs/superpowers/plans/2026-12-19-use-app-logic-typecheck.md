# use-app-logic.tsx — type-check in place, then trim (P1, UI phase 1)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Remove `// @ts-nocheck` from `src/ui/use-app-logic.tsx` (UAL, 9706 lines) so tsc guards it, fix the real bug that @ts-nocheck hid, delete dead code, and move the pure module-scope helpers out.

**Why this order (evidence, analysis at b0d48e76):** UAL has 0% unit coverage (harness-only). Pure moves can take only ~350 lines (3.6%): all 118 hook callbacks read/write hook setters/refs. Removing @ts-nocheck in an in-memory strict check yields only 39 errors (19 after typing `agent: any` at UAL:715 as `Agent`), mostly drifted unions; typing IN PLACE keeps inference for 99 useState / 114 useRef / 118 useCallback, which extraction would lose. One error is a real bug (Task 1).

**Spec:** user-approved P1 rules (2026-12-18); "follow the recommendation" (2026-12-19).

## Global Constraints

- No behaviour change except Task 1 (the bug fix), which is its own commit with a test.
- Type fixes are type-only (annotations, union members added to types, `as const`, readonly); if a type error can only be resolved by changing runtime behaviour, STOP and report it as a finding instead.
- Never use `any` to silence an error that reveals a real mismatch; a targeted `// @ts-expect-error <reason>` is allowed only with a reason and listed in the report.
- Core dirs (src/orchestrator, src/providers, src/flow, …) must not import src/ui.
- Source-text pins must keep passing unchanged or be updated only for a moved path constant: strip-control-bytes.test.ts:42,149-150; detached-slash-interrupt.test.ts:32,53-64; halt-card-default.test.ts:33,201-221; modal-escape-interrupt.test.ts:10-11.
- `SPLASH_PROVIDERS` (UAL:712) and `DEFAULT_MODEL` (UAL:407) stay (hardcoded-ids allowlist / load-time evaluation).
- Per commit: `bunx tsc --noEmit` (0), `bunx vitest run src/ui`, `bun run lint:silent-catch`, `bun run lint:hardcoded-ids`, `bun run lint:reachability --rev HEAD`, biome on touched files, plus the harness specs named in the task with `MUONROI_HARNESS_RETRY=0`.

## Review Focus

1. Unused-import removal must not change module load order/side effects: confirm each removed binding's module is still imported elsewhere before UAL loads, or is side-effect free.
2. `ActiveTurnState`/`AppProps` imported at UAL:266-267 do not exist in ./types.js — add real types, do not alias to any.
3. The stale-closure trap: `handleCommand` deps (UAL:6340-6361) omit callbacks it uses; do not "fix" deps in this plan (behaviour change) — record it.
4. Dead code: confirm zero references (including string/JSX use) before deleting.

---

### Task 1: fix the proactive /compact argument order (UAL:4962-4970)
`deliberateCompact(flowDir, messages, "", 4096, agent.getProvider(), model, _pc.instructions)` passes a `LegacyProvider` object (orchestrator.ts:1006) as `modelId`, `model` as `customInstructions`, and the instructions string as `onProgress`; `deliberateCompact` throws `TypeError: modelId must be a model id string` (flow/compaction/index.ts:110-114), so every model-initiated /compact shows "Compaction failed". Fix to `deliberateCompact(flowDir, agent.getMessages(), "", 4096, model, _pc.instructions ?? undefined)` — the same order as UAL:5579/6504.
- [ ] Test first: a test that fails on the current order (source-slice + transpile like modal-escape-interrupt.test.ts:9-15, or a source pin on the argument list if slicing is impractical — prefer a behavioural one). Commit `fix(ui): pass the model id to proactive /compact`. Harness: compact-progress.

### Task 2: remove @ts-nocheck (type-only)
- [ ] Type `agent` (UAL:715) as `Agent` (type import from orchestrator — allowed, ui may import orchestrator); add the missing `ActiveTurnState`/`AppProps` types; fix the remaining errors type-only (union members for ui-interaction-log subtypes 4706/5863/6174/7159/7667/7792/9409 and payload types 4707/4841/5864/5994/6041/6175/7160; readonly 6032; implicit-any params). Delete line 1. Commit `refactor(ui): type-check use-app-logic`. Harness: full harness suite.

### Task 3: delete dead module-scope code (~139 lines)
`formatExperienceInjectedBlock` 362-379, `_formatStructuredResponse` 430-500, `SPLIT`/`_SPLIT_END`/`_EMPTY`/`_LINE` 534-573, `shouldOpenApiKeyModalForKey` 722-731 (re-locate by name; confirm unreferenced). Commit `refactor(ui): delete dead use-app-logic helpers`. Harness: auto/smoke-boot.

### Task 4: remove unused import bindings (tsc `noUnusedLocals` list)
- [ ] Commit `refactor(ui): drop unused use-app-logic imports`. Harness: smoke-boot, modal-focus-sweep, exit-clean.

### Task 5: move pure helpers (characterization first, then pure moves)
- [ ] Characterize (source-slice tests): strip/sanitize, paste/file-mention token helpers, custom-subagent parser (reserved names, longest match, case, exact vs name+space), prompt builder, snapshots of prompts and BUILTIN set.
- [ ] Move strip/sanitize → `src/ui/utils/secret-input.ts` (update strip-control-bytes.test.ts path; harness: model-picker, provider-slash, api-key, mcp-needs-key).
- [ ] Move prompts + BUILTIN set + parser → `src/ui/slash-builtins.ts` (harness: modal-focus-sweep, subagents-modal, skills, session-picker, jobs-modal).
- [ ] Move token helpers → `src/ui/utils/composer-tokens.ts` (harness: composer, input-races).

Out of scope (phase 2): splitting `handleKey` (UAL:6830-9255, 2426 lines) into per-branch `(key, ctx) => boolean` functions; moving `handleCommand`'s `__PRODUCT_LOOP__`/`__COUNCIL__` branches; Telegram removal (behaviour change: `startTelegramBridge` calls `.start()` on a null stub, UAL:3909-3923); dead helper copies in app.tsx.
