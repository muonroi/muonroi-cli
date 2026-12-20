# product-loop/loop-driver.ts split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `runLoopDriver` (`src/product-loop/loop-driver.ts`, LD, 1480 lines at develop 314c070f;
the function itself is LD:244-1478, 1235 lines) BY RESPONSIBILITY so every module has ONE job.
`loop-driver.ts` keeps setup, the `LoopDriverEnv`, the stage state machine (`while (true) { switch }`),
the `approved` / default cases and the public re-exports. Behaviour-preserving moves only: the bugs
found (B1-B8 below) are recorded, NOT fixed (owner: finish the refactor before new phases).

**Architecture:** same-directory modules, moved verbatim. Each stage body becomes a step async
generator called with `yield*` from its `case`; a step returns `{ kind: "next", … }` or
`{ kind: "end", result }` and the case does
`const o = yield* runX(env, st, …); if (o.kind === "end") return o.result; state = "<next>"; break;`.
Every new module imports collaborators with the SAME relative specifier LD used (tests replace them by
path with `vi.mock`), keeps the two dynamic `await import(...)` calls dynamic (LD 637 `./discovery-ecosystem.js`,
677 `../models/registry.js`), and never imports `./loop-driver.js` (15 test files replace the whole module
with a factory exporting only `runLoopDriver`).

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, `@vitest/coverage-v8`.

## Module charters (one job each)

| Module | Job | From LD (314c070f) |
|---|---|---|
| `loop-driver.ts` | Resolve leader + roster (+ member tier policy), detect a C-v2 resume, drive the stage machine, emit the approval card; re-export `withPriorConversation`, `clampTitle`, the driver types | 244-321, 1462-1480 |
| `loop-driver-env.ts` | The shared run inputs (`LoopDriverEnv`), the multi-writer state (`LoopDriverState` + `createLoopDriverState`), the step outcome type, and the audit-row writer `logLoopEvent` | 51-88 + new types |
| `loop-driver-cards.ts` | Pure builders of the five info cards the driver shows | 158-242 |
| `loop-step-discover.ts` | `discover`: manifest probe + repo audit, prefills, conversation context, prior-run memory, discovery card, context.md, state.md, spend line, initial status card (+ `withPriorConversation`) | 130-141, 323-433 |
| `loop-step-gather.ts` | `gather`: resume digest, run the interview while draining its askcards, gather card, gray-areas.md, or the insufficient-resolution halt | 435-585 |
| `loop-research-panel.ts` | Build the four stances (+ ecosystem bias) and map them onto the roster; route the Researcher to a reachable web-native model (panel tier record) | 592-594, 626-720 |
| `loop-research-context.ts` | Prepend Building-Block context to the conversation when BB is active | 722-766 |
| `loop-research-debate.ts` | Persist debate inputs, run the debate with checkpoint resume + retry, log speaker turns, resolve the summary and write the `council_summary` row | 768-975 |
| `loop-research-record.ts` | Research summary card, delegations.md, research.md + workflow event, assumption ledger | 977-1048 |
| `loop-step-research.ts` | `research`: guard, phase start + digest, project context (R1), panel → BB context → debate → record, phase end, the undebated-criteria gate | 587-591, 595-624, 1050-1111 |
| `loop-scoping-synthesis.ts` | Layout scan, the synthesis prompt + LLM call, parse with one compact retry, the bail (+ `parseProductSpec`) | 90-128, 1164-1318 |
| `loop-scoping-persist.ts` | Spec-layout check, roadmap.md, decision event, delete debate inputs, hierarchy index, tasks.json (+ `clampTitle`) | 143-156, 1323-1408 |
| `loop-step-scoping.ts` | `scoping`: guard, phase start + digest + status, synthesis → persist, preflight, phase done/end | 1113-1163, 1320-1321, 1410-1460 |

## State model

- **Run inputs** (`LoopDriverEnv`, built once after setup, read-only): `ctx`, `runDir`, `leaderModelId`,
  `councilParticipants` (LD 259-290; the roster is reassigned only by the tier policy in setup). Every
  step opens with `const { ctx, runDir, leaderModelId, councilParticipants } = env;` (unused names
  omitted) so moved lines keep their names.
- **Multi-writer** (`LoopDriverState`, one object shared by reference): `clarifiedSpec` (written LD 302
  resume, 537 gather, 1103 gate narrow), `conversationContext` (303 resume, 352/360 discover, 623 R1,
  755 BB), `panelTierPolicy` (281 setup, 700 Researcher reroute; read 963). Commit 4 routes all three
  through `st.<name>` in place; the research and scoping cases read `const clarifiedSpec = st.clarifiedSpec;`
  once before their guard so the rest of their lines keep the narrowed local name.
- **Single-writer, driver locals passed by value:** `audit` (written by discover, read by the debate's
  `repoIsEmpty`), `debateState` + `resolvedDebateSummary` (research → scoping), `productSpec`
  (scoping → approved). `discovery` is discover-only and moves into the step.
- `ctx._intentTrace.targetFramework` is mutated in place by the BB step (LD 738) — kept.
- Closures: the gather task (470-481) + drain loop move whole into the gather step; the gate audit
  callback (1078) stays in the research shell; the `maxDebateRetries` IIFE moves with the debate.
- No try/finally anywhere in LD. The drain uses real `setImmediate` / `setTimeout(1)` (512-516).

## Declared substitutions (the only non-moved lines)

1. Module headers, imports, `export` on moved declarations, function signatures, the `env` destructure.
2. Call sites (`yield* runX(…)` / `await x(…)`) and the per-case `if (o.kind === "end") return o.result;`.
3. Commit 4: `clarifiedSpec` / `conversationContext` / `panelTierPolicy` → `st.<name>`; the two
   `const clarifiedSpec = st.clarifiedSpec;` reads; `createLoopDriverState()`.
4. Inside a step: `return { runId: … }` → `return { kind: "end", result: { runId: … } }`; a moved
   `state = "<next>"; break;` → `return { kind: "next", … }` (the `state = …` line moves to the case).
   LD 1456 `state = "halted";` (dead, B7) has no `state` in scope in the scoping step and is dropped.
5. A step's own locals that were driver `let`s: `let discovery` (moves from LD 254), and in the debate
   step `let debateState` / `let resolvedDebateSummary = ""` (the driver keeps its own for scoping);
   `const productSpec = synth.spec;` replaces LD 1320 `productSpec = parsedSpec.spec;` in the scoping step.
6. Commit 3: `n4-budget-criteria-exit.test.ts` reads the driver through
   `__tests__/loop-driver-source.ts` (explicit file list); its assertions are unchanged.
7. Commit 16: stale `LD:<line>` / "above"/"below" comments that crossed a module boundary, this plan's
   Result/Status.

Never: string-literal changes, try/catch around `yield*`, splitting LD 804-932 (the debate retry loop:
its try/catch CONTAINS `yield chunk` 903) or the gather drain loop (487-533), moving R1 (project context,
620-624) after the stances or R4 (BB context) before them, reading `ctx.abortSignal`, new `!` non-null
assertions, `import … from "./loop-driver.js"` in a new module, turning a dynamic import static.

## Global constraints

- Goldens land FIRST (commit 2) and pass on the pre-move code; ≥1 mutation check per area. They are never
  changed by a later commit.
- Moves verbatim except the substitutions above; per commit report moved vs non-moved `+/-` from
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change` (production files).
- Repoint tests that import a moved function to its new module only when the old import breaks: LD
  re-exports `withPriorConversation` and `clampTitle`, so `conversation-handoff.test.ts` /
  `clamp-title.test.ts` stay as they are.
- Silent-catch total never rises: `bun scripts/check-silent-catch.ts --update-baseline` (never
  `--force`); LD's 4 entries (391, 1016, 1395, 1406) travel: discover 1, research-record 1,
  scoping-persist 2.
- Functions ≤ 300 lines. One-job header per module. `bun run lint:reachability --rev HEAD` after every commit.
- Per commit: `bunx tsc --noEmit`; `bunx vitest run src/product-loop` (MUONROI_TEST_WORKERS=2);
  `lint:silent-catch`; `lint:hardcoded-ids`; reachability; biome (`--line-ending=lf`) on touched files.
  Full `bunx vitest run` at commit 7 and the end. Harness subset (MUONROI_HARNESS_WORKERS=1,
  MUONROI_HARNESS_RETRY=0: askcard, ideal, ideal-halt, ideal-run-resume, undebated-gate-withdrawal,
  discovery-askcard, ideal-autopilot) at commits 7 and 16. `bun run test:bun` at the end.

## Coverage at 314c070f (confirmed)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/product-loop --coverage.enabled --coverage.include=src/product-loop/loop-driver.ts`:
191 files / 2030 tests green; LD statements 79.7% (322/404), branches 66.48% (242/364), functions 80%
(24/30), lines 81.62% (311/381).

Uncovered statement lines: 122 126 163-164 166-168 176 179-180 185 191 220 285 310 343-346 388 398 400
473 477 489-492 494-496 498 513 518 524 527-530 532 535 589 623 639-644 648 696-700 703 718 738 741
751-755 758 874 1034-1035 1041 1115 1230 1241 1247 1347 1431 1469 1475.

Corrections to the design's (grep-based) gap list, from the measurement:
- The gather drain never yields a queued chunk in any existing test (489-498: no test's gather emits)
  and the final flush (527-532) never runs: the askcard drain — the reason the loop exists — is
  untested at unit level. Also uncovered: the drain's setTimeout(1) backoff (513).
- The debate loop never suppresses a `content` chunk (874), and no preflight chunk is forwarded (1431).
- Synthesis LLM throw (1230-1247), spec-layout-check failure (1347), auto-filled discovery card
  (163-168), repo-audit card bits (176-185), project context (623) are uncovered — not in the design list.
- Covered already (design listed them as gaps): `research.md` write, the Ready-to-Sprint card,
  tasks.json and the hierarchy index ARE executed (no assertion pins their content).

## Goldens (`src/product-loop/__tests__/loop-driver-golden.ts` + `loop-driver-golden-paths.test.ts`)

Record = normalized chunks (one line each) + result (or `THREW <message>`) + ordered collaborator calls:
artifact writes with section bodies (state.md digests, gray-areas.md, delegations.md, roadmap.md),
context.md / research.md / spec-layout-check / tasks / hierarchy writes, debate-inputs write/delete,
every audit row (subtype + data + columns), `recordPhaseStart` / `recordPhaseEnd`, debate / preflight /
gate / LLM / BB / ecosystem / web-model arguments, workflow events, first line of every `console.error`,
and the intent trace after the run. `Date` is faked (fixed clock), the drain's timers stay real. Fakes
for leader, panel-select, settings, debate-checkpoint, gather, discover, repo-audit (`auditRepo` only),
cross-run-memory, run-artifacts writers, artifact-io (in-memory), discovery-persistence,
discovery-context-format, discovery-ecosystem, models/registry (3 functions), bb-retrieval, intercept,
stance-recall, debate, cost, workflow-event, assumption-ledger, undebated gate, layout-convention,
spec-layout-check, hierarchy, typed-artifacts (`writeTasks`), preflight, phase-budget, interaction-sink.

Scenarios (38): greenfield happy path with askcards; existing project (prefills, prior runs, spend lines
for all four phases, project context, assumptions, budget stop, layout + mismatch, tier decision);
single / empty roster; no-prefill project + prior chat + long idea; debug drain with final flush;
tier policy throw; C-v2 resume; checkpoint without inputs; audit sink throw; context.md failure;
insufficient resolution; one unresolved; gather throw after emitting; ecosystem on / throw; web reroute
(cheaper, unpinned flagship, pinned flagship, flagship without prior decision, degraded); BB from trace /
inferred + trace mutation / no trace + context throw / infer throw; debate retry success / exhausted /
env 0 + pre-round-1; no summary + research.md failure + assumptions throw; gate halt / narrow;
synthesis compact retry / truncated bail / retry LLM throw / LLM throw / JSON.parse throw; non-critical
scoping failures; spec without mvp; preflight reject.

Goldens-only coverage of LD: statements 98.26% (397/404), lines 98.42% (375/381). Uncovered by the
goldens: 122 (a parsed JSON non-object — `extractJsonObject` only returns objects), 191 (empty discovery
card — the Project section is always pushed), 518 (debug tick every 200 empty ticks, timing-dependent),
589 / 1115 (guards unreachable: B5), 1469 / 1475 (dead: B7).

## Tasks

- [ ] 1 coverage + this plan (doc commit).
- [ ] 2 test: goldens (+ mutation checks).
- [ ] 3 test: `__tests__/loop-driver-source.ts` + repoint the n4 source pin.
- [ ] 4 `loop-driver-env.ts` types + `LoopDriverState` routed in place.
- [ ] 5 `loop-driver-cards.ts` + `logLoopEvent` → `loop-driver-env.ts`.
- [ ] 6 `loop-step-discover.ts` (+ `withPriorConversation`).
- [ ] 7 `loop-step-gather.ts` (+ full suite + harness subset).
- [ ] 8 `loop-research-panel.ts`.
- [ ] 9 `loop-research-context.ts`.
- [ ] 10 `loop-research-debate.ts`.
- [ ] 11 `loop-research-record.ts`.
- [ ] 12 `loop-step-research.ts`.
- [ ] 13 `loop-scoping-synthesis.ts` (+ `parseProductSpec`).
- [ ] 14 `loop-scoping-persist.ts` (+ `clampTitle`).
- [ ] 15 `loop-step-scoping.ts`.
- [ ] 16 cleanup (stale comments, baselines, this plan's Result) + full suite + harness subset + test:bun.

## Bugs found (recorded, NOT fixed — refactor phase)

- **B1** resume duplicates context: debate-inputs are saved AFTER project + BB context were added
  (LD 771-779); a resume restores that context (303) and then R1 (621-624) and R4 (750-756) add them
  again, and 773 overwrites the inputs, so the context grows on every resume. Pinned by golden
  "C-v2 resume" (`runDebate` conversationContext = restored context + appended blocks).
- **B2** `loop:discover`, `loop:gather`, `loop:research` never get a terminal phase event (only scoping:
  1310, 1437); the gather halt (582) leaves `loop:gather` active.
- **B3** `recordPhaseEnd` is skipped on the gather halt (582), the scoping bail (1317) and the throws
  535 / 930 / 1247 — the phase-budget marker is left open. Pinned by goldens (no `recordPhaseEnd` line).
- **B4** `ctx.abortSignal` is never read: the drain waits for gather, the synthesis LLM calls (1214, 1278)
  get no signal, and the detached gather task keeps running if the caller drops the generator.
- **B5** `debateState` is guarded at 937 / 946 but dereferenced unguarded at 991 / 1002 / 1013 / 1077, so
  the scoping guard 1114 (`!debateState`) and the research guard 589 are unreachable.
- **B6** the ecosystem-bias probe passes `process.cwd()` (638) where every other probe uses `ctx.cwd`.
  Pinned by golden calls `shouldApplyEcosystemBias cwdIsProcessCwd=true`.
- **B7** dead code: 1456 (`state = "halted"` before a return), 1468-1470 (approved without a spec),
  1475 (unknown state).
- **B8** the silent catch at 1016 also skips the workflow event (1009) when the research.md write fails.
  Pinned by golden "debate without running summary … research.md write fails" (no `workflowEvent` line).

## Review Focus

1. A moved line reading a different binding — highest risk: `st.*` after commit 4, the debate step's
   local `debateState` / `resolvedDebateSummary`, `audit` passed into the debate.
2. `vi.mock` reach: every collaborator specifier identical; the two dynamic imports still dynamic.
3. Order: R1 before stances, R4 after; `writeDebateInputs` after R4 (B1 depends on it).
4. No module imports `./loop-driver.js`; no try/catch around `yield*`; throws propagate unchanged.

Line numbers are LD at 314c070f and shift after each move: re-locate by symbol name.

## Status

Planned 2026-12-20 on `refactor/loop-driver-split` (base develop 314c070f).
