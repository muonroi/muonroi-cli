# useAppLogic + App — split by responsibility (P1, UI phase 3)

> **For agentic workers:** execute in order; every commit keeps BOTH hook-contract goldens byte-identical.

**Goal:** give `src/ui/use-app-logic.tsx` (UAL, 3174 lines at develop 87ab4bf0) and `src/ui/app.tsx`
(`App`, 2374 lines) back ONE job each. UAL: call the app's state/effect hooks in order and hand App one view
model. App: call useAppLogic + its own view-state hooks and compose screens. Every other responsibility moves
to `src/ui/app-logic/hooks/` (state + effects, one job per hook) or `src/ui/app-view/` (derivation and JSX,
stateless). Refactor phase: behaviour-preserving only; bugs found are recorded below, not fixed.

**Phase 2 / 2b:** `docs/superpowers/plans/2026-12-19-use-app-logic-phase2.md` (keys/commands/flows/turn/
composer modules and the first eleven custom hooks). Same mechanism here.

## Mechanism

- **Custom hooks** take a CONTIGUOUS run of top-level statements of useAppLogic and are called at the same
  spot. Params are the run's free bindings, destructured under their original names (so every deps array
  reads exactly as before); returns are the run's bindings read anywhere else in the body. The body moves
  verbatim. Never put a params/group object in a deps array; never fix a stale deps array (FROZEN).
- **No conditional hooks; no reordering.** A run that would need a binding declared later (TDZ) cannot move
  until the binding does; the forward-ref report (below) lists every such read.
- **App view:** state stays in App-level hooks (`app-view/use-app-view-state.ts`); derivation is pure
  (`app-view/council-rail-model.ts`, with `useWatchlistBaseline` kept between its two derive steps); JSX moves
  into stateless components with typed props. Children never own state: a conditional child (the rail mounts
  only while `railActive`) would reset it on unmount.
- **Semantic tree:** keep every id and its nesting: `log`, `stream-live`, `council-surface`, `council-msg-N`,
  `council-phases`, `council-status`, `council-outcome`, `continue-as-council-progress`,
  `council-debate-pill`, `msg-N`. New layout containers get `scripts/.semantic-wrap-allow.txt` entries, never a
  new `<Semantic>` root (that would change the harness tree).
- **Moves are verbatim** except declared substitutions; each commit reports moved vs non-moved lines
  (`git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`).
- Lint baselines travel with code: silent-catch via `--update-baseline` (moves only, never `--force`);
  `scripts/.hardcoded-ids-allow.json` keys edited by hand (never `--update`).

## Decisions (owner, 2026-12-20)

1. The two steering effects (UAL ~262-284) read `queuedMessagesRef` / `setQueuedMessages`, declared ~600
   lines later. They STAY in useAppLogic; the queue state is not hoisted (hoisting changes the golden).
2. The second `useAgentInputBridge(agentRuntime)` call in App (app.tsx:804) stays (removing it changes the App
   golden); recorded as a bug.
3. `src/ui/app-logic/__tests__/hook-contract.golden.txt` and the App golden added in C0
   (`src/ui/__tests__/app-hook-contract.golden.txt`) stay byte-identical through every commit.
4. Dead code may be deleted with its tests retargeted in the same commit: app.tsx ~254-595 and ~2365-2374,
   `src/ui/containers/modals-layer.tsx` (365 lines, imported by nothing, drifted: it lacks McpNeedsKeyCard,
   EeConnectCard, LspSetupCard, WorkerApprovalPanel, JobsModal).
5. Bugs below are recorded here, not fixed.

## Module charters (one job each)

| Module | Charter |
|---|---|
| `app-logic/hooks/use-runtime-wiring.ts` | Wires the TUI to its runtime at mount: renderer, status-bar seed + subscription, agent-mode frame capture, fd4 input bridge. |
| `app-logic/hooks/use-model-credentials.ts` | Owns model-picker + session-picker state, which providers have credentials, and OAuth sign-in state. |
| `app-logic/hooks/use-transcript-state.ts` | Owns the transcript and live-stream state (messages, stream/reasoning text, processing flags). |
| `app-logic/hooks/use-sandbox-wallet-state.ts` | Owns the sandbox/mode and wallet picker state. |
| `app-logic/hooks/use-approval-queue.ts` | Owns the payment/tool-approval card and the main-agent approval queue. |
| `app-logic/hooks/use-ideal-recovery.ts` | Owns the /ideal recovery cards: product status, halt card (+ `openHaltCard`, both test seams), init-new and point-to-existing forms, continue-as-council progress. |
| `app-logic/hooks/use-inter-card-heartbeat.ts` | Starts/clears the "⏳ waiting for next phase" heartbeat entry between council cards. |
| `app-logic/hooks/use-council-status-reaper.ts` | Reaps finished council status rows after their hold window. |
| `app-logic/hooks/use-turn-session-state.ts` | Owns per-turn tool/resolver state and the session identity (title, id, todo snapshot, session tree). |
| `app-logic/hooks/use-composer-state.ts` | Owns composer-side state: slash menu, /btw, paste blocks, plan answers, input + history refs. |
| `app-logic/hooks/use-file-mentions.ts` | Owns the @-file index and typeahead. |
| `app-logic/hooks/use-mode-actions.ts` | Switches and cycles the agent mode. |
| `app-logic/hooks/use-view-selectors.ts` | Derives the view model's read-only selectors (mode/model info, context stats, filtered lists, rows). |
| `app-logic/hooks/use-sandbox-wallet-actions.ts` | Applies sandbox/wallet choices and opens their pickers (+ the stored-MCP sync they share). |
| `app-logic/hooks/use-exit.ts` | Exits the app cleanly (EE session end, bridge stop). |
| `app-logic/hooks/use-clipboard-mouse.ts` | Copies the TUI selection to the host clipboard and routes root mouse events. |
| `app-logic/hooks/use-self-update.ts` | Runs /update from the UI and checks for updates at boot. |
| `app-logic/hooks/use-api-key-modal.ts` | Opens, closes and submits the API-key modal. |
| `app-logic/hooks/use-modal-visibility-refs.ts` | Mirrors modal visibility state into the refs key handlers read synchronously. |
| `app-logic/hooks/use-run-interrupt.ts` | Interrupts the active run and owns the internal interrupt-key listener. |
| `app-logic/hooks/use-scroll-follow-input.ts` | Keeps the transcript scrolled to the composer while the user types. |
| `app-logic/hooks/use-escape-listeners.ts` | Listens for raw Escape / Ctrl+C on renderer input and stdin. |
| `app-logic/hooks/use-turn-runner.ts` | Starts a new session and runs one turn (`processMessage`), plus the initial-message effect. |
| `app-logic/hooks/use-ideal-autopilot.ts` | Applies the /ideal host autopilot after each turn. |
| `app-logic/hooks/use-scaffold-attempt.ts` | Runs one /init scaffold attempt; cleans up sub-agent/Telegram listeners. |
| `app-logic/hooks/use-background-wake.ts` | Wakes the agent when background jobs report progress. |
| `app-logic/hooks/use-command-dispatch.ts` | Builds `handleCommand` and `handleSlashMenuSelect` (ctx built inside the memoized callbacks). |
| `app-logic/hooks/use-modal-keyboard-owner.ts` | Decides which modal owns the keyboard and whether the prompt is blocked. |
| `app-logic/hooks/use-plan-panel.ts` | Owns the plan-questions panel actions and /btw dismissal. |
| `app-logic/hooks/use-key-routing.ts` | Builds `handleKey` (ctx inside the callback) and registers it with `useKeyboard`. |
| `app-logic/hooks/use-composer-submit.ts` | Builds the composer's paste and submit handlers. |
| `app-view/use-app-view-state.ts` | Owns App's own view state (scroll geometry sampler, rail/run-config/watchlist state, sprint stage clock). |
| `app-view/council-rail-model.ts` | Derives the council rail/scoreboard/watchlist model from the view model (pure). |
| `app-view/council-rail-nodes.tsx` | Renders the council rail, scoreboard, watchlist, strip and banner nodes. |
| `app-view/transcript-log.tsx` | Renders the scrollable transcript: messages, council transcript, live rows, inline cards. |
| `app-view/chat-screen.tsx` | Composes the chat screen (header, transcript column, rail, status bar). |
| `app-view/home-screen.tsx` | Composes the empty-session home screen (hero, prompt, update banner). |
| `app-view/modals-layer.tsx` | Renders the overlay modals and setup cards. |

## Gates (every commit)

- `bunx tsc --noEmit` 0 errors; `bunx vitest run src/ui src/pil` (MUONROI_TEST_WORKERS=2).
- Both goldens byte-identical (`git diff --exit-code` on the golden files + the two contract tests).
- `bun run lint:silent-catch`; `lint:hardcoded-ids` (offline fixture catalog); `bun run lint:semantic`
  warning count not rising (0 at base); `bun run lint:reachability --rev HEAD` after committing.
- Self-verify Tier 1 (`bun run src/index.ts self-verify --since HEAD~1 --max 4`); auto-spec header
  rewrites it makes are discarded.
- The step's harness specs, from this worktree, `MUONROI_HARNESS_RETRY=0`, `MUONROI_HARNESS_WORKERS=1`.
- Full `bunx vitest run` + full harness at C7, C12/C13 and the end; `bun run test:bun` at the end.

## Confirmed coverage (C0, measured 2026-12-20)

- **useAppLogic hook contract:** 496 lines (existing golden). **App hook contract:** 514 lines = the UAL
  golden + App's own 18 hook calls (new golden). Mutations caught: an App deps array, an App hook swap.
- **Forward-ref (TDZ) report** (`collectForwardRefs`): useAppLogic has 5 deferred forward reads and no
  immediate one — the two steering effects (`queuedMessagesRef`, `setQueuedMessages`, decision 1) and the
  slash-menu debug tap (`inputRef`, declared 30 lines later in the same composer-state run). App has none.
  Mutations caught: a render-time read of a later binding, a closure read of `handleKey`.
- **App render characterization** (`src/ui/__tests__/app-render-characterization.test.tsx`, 11 scenarios,
  text snapshots in `__snapshots__/app-render/`): the real useAppLogic runs under inert React hooks against a
  fake agent; each scenario overrides view-model keys. Covers home, update banner + toast + copy flash, chat
  (live stream, reasoning, tool lines, compact card, /btw overlay, todo, jump pill), two-pane council
  (banner, stance matrix, round groups, scoreboard + run-config rows, watchlist), council strip, legacy rail
  + sprint stage + sprint status strip, debate pill + synthesis + placeholders, inline recovery/plan/approval
  cards, and every overlay modal. Mutations caught (8/8): stance-matrix round total, watchlist `since`,
  update-banner text, sprint-strip clock, copy-flash condition, /btw overlay, run-config summary, scoreboard
  run-config rows.
- **Harness specs by surface** (all present in tests/harness/): log/stream `composer`, `ideal-init-new-flow`,
  `smooth-streaming`, `scroll-lock`, `scroll`, `auto/list-msg-${i}`; council `council-flow`,
  `council-surface`, `council-plan-gate`, `auto/list-council-*`, `askcard`, `discovery-askcard`,
  `undebated-gate-withdrawal`; rail `worker-rail`; modals `modal-focus-sweep`, `modal-focus`, `mcp-modal`,
  `mcp-needs-key`, `mcp-oauth`, `jobs-modal`, `subagents-modal`, `ee-connect-card`, `lsp-setup-card`,
  `model-picker`, `session-picker`, `wallet-boot`, `safe-mode-tool-approval`, `api-key`; halt `ideal-halt`,
  `ideal-halt-sprint`, `plan-resume-halt`, `point-to-existing`; input `input-races`, `steer-inject`,
  `exit-clean`; boot/home `auto/smoke-boot`, `footer-layout`, `visual-capture`.
- **Source-text tests to retarget:** `halt-card-default.test.ts:207-225` (reads UAL for `openHaltCard`) in the
  commit that moves `openHaltCard`; `src/pil/__tests__/renderer-coverage.test.ts:27` (needs a
  `switch (sr.taskType)`) → `src/headless/output.ts:156` before `_formatStructuredResponse` is deleted;
  `use-app-logic-helpers-characterization.test.ts:26` reads UAL but no slice uses it (every `load` call passes
  `builtinsSource`) — nothing to retarget; `app-logic/__tests__/boundary.test.ts` extended to `app-view/`.
- tsc with `@ts-nocheck` removed from app.tsx and the `as any` dropped from UAL's return: 1 error
  (app.tsx:1159, `role="list"` is not a `KnownRole`).

## Commits

C0 characterization (App golden, TDZ report, render snapshots). C1 delete dead app.tsx code + dead
containers/modals-layer.tsx, retarget renderer-coverage. C2 type the view model (`AppViewModel`), remove
`@ts-nocheck` from app.tsx. C3-C12 hook extractions in file order (~2-4 per commit, each with its surface
specs; full suites at C7, C12). C13 grouped returns + `{...groups}` contexts. C14 use-app-view-state + council
rail model. C15-C18 modals-layer, home-screen, transcript-log, chat-screen.

## Bugs (recorded, not fixed)

- app.tsx:804 second `useAgentInputBridge(agentRuntime)` — harmless (module WeakSet, input-bridge.tsx:163-193);
  its comment (798-803) is stale. Kept (decision 2).
- app.tsx:254-595 ~340 lines of dead copies; its `SPLASH_PROVIDERS` (app.tsx:595) lists "stepfun", the live
  one (UAL:199) does not.
- UAL:405, 1509, 1740 bare `catch {}` (1509 also swallows the EE session end via `.catch(() => {})` at 1507;
  1740 leaves an autoUpdate failure unlogged).
- UAL:1720 `checkForUpdate(...).then(async …)` has no `.catch` (hypothesis: an unhandled rejection when the
  check throws; not measured).
- Provider id literals UAL:199 and app.tsx:595 (allowlisted).
- FROZEN deps: handleKey (UAL:2878-2882) and handleCommand (UAL:2266-2272) read bindings their deps omit
  (stale values; already listed in the phase-2 plan).
- app.tsx:1159 `<Semantic role="list">` — "list" is not a `KnownRole` (agent-harness-core protocol.ts:60).

## Status (2026-12-20, branch refactor/ui-app-logic-split, not pushed)

UAL 3174 -> 1904 lines (useAppLogic: hook calls, their destructures and the view model); app.tsx
2374 -> 295 lines (App 254). 32 new hook modules under `app-logic/hooks/` (4643 lines) and 7 modules
under `app-view/`. Both hook-contract goldens (UAL 496 lines, App
514) and the 11 App render snapshots are byte-identical at every commit; the forward-ref report
stays at the 5 recorded deferred reads.

- [x] C0 characterization (d7e2452e): App golden, collectForwardRefs + forward-refs.test.ts, render
      snapshots; mutations caught 8/8 (render), 2/2 (golden), 2/2 (TDZ).
- [x] C1 dead code (43c2acbf): app.tsx helpers + 158 unused imports (module closure identical, 826
      modules), containers/modals-layer.tsx, renderer-coverage retargeted to src/headless/output.ts.
- [x] C2 typing (f8d47773): `as any` dropped, `@ts-nocheck` removed (1 error: role="list").
- [x] C3-C12 hook extractions (b03f2e90, 478b44db, 669f7f21, 582a0c7b, d4dcddf2, f4fdcf05, 599c63a9,
      d6adae0c, 43a719d3, a045dc9b); full suites green at C7 and C12.
- [ ] C13 grouped returns + `{...groups}` contexts: NOT done. Measured reason: spreading groups into
      each hook's params copies hundreds of keys per hook per render (~35 hooks), a hot-path cost on
      streaming renders; passing groups as typed params instead rewrites every hook interface (35
      files). Left for a follow-up with its own perf measurement. Consequence: UAL is still ~1.5k
      lines of call sites/destructures and useKeyRouting is 636 lines (255-line param destructure +
      the verbatim 375-line handleKey).
- [x] C14 app-view state + council rail model + rail node builders (72de966b).
- [x] C15 modals-layer (a229ec56), C16 home-screen (5b29fa96), C17 transcript-log (b9c48b49),
      C18 chat-screen + App destructure/imports pruned (d67a991c). Final full suites: harness 101
      files / 350 tests + the self-verify passive-log auto spec, test:bun 18/18; vitest on d67a991c
      1309 files / 12830 tests passed (7 files, 20 tests skipped; 1 expected fail) after
      retargeting scenario-planner.test.ts (red since C17: it probed app.tsx for the `log` node).

Deviations from the design (each recorded in its commit):
- `use-view-selectors.ts` is a hook, not a pure `view-selectors.ts`: the run holds 5 useMemo/useRef.
- Runs split by an unrelated hook became two hooks in one module (order frozen):
  useIdealRecoveryState/useIdealRecoveryCards, useSelfUpdate/useUpdateCheck; useCopyFlashTimer joins
  use-clipboard-mouse.ts. The scaffold's two neighbouring effects are their own job
  (use-subagent-status.ts).
- `council-rail-nodes.tsx` holds element builders (buildCouncilRailNodes), not components, so the
  element/Semantic tree is unchanged; App keeps the view model whole as `vm` and the app-view
  components take it as a typed prop (`AppViewModel`, type-only import allowed by boundary.test.ts).
- Statements reordered once (C14): 7 pure element builders moved below the derivation (checked: no
  reader in between) so the pure derivation is contiguous.

Remaining over 300 lines (verbatim moved bodies): useKeyRouting 636 (C13), TranscriptLog 475 (split
into MessageList / CouncilTranscript / LiveStreamRows / InlineCards next), ModalsLayer 365,
deriveCouncilRailModel 337. Pre-existing from phase 2b: useLiveTurnUi 421, useModalEditorActions
369, useSetupCardsWiring 359, useAgentPrompts 303.

Found while moving (recorded, not fixed):
- C3: a moved dynamic `import("../providers/auth/registry.js")` kept its old relative path; tsc
  caught it (TS2307). Its bare `catch {}` would have hidden it at runtime (OAuth chips silently
  empty), and no harness spec failed: the bare catch at the old UAL:405 hides real failures.
- C8: `require("../ee/intercept.js")` in handleExit is unchecked by tsc (require is `any`); a moved
  copy with a stale path would fail only at exit, inside the silent catch.
- biome cannot see setters/refs passed into a custom hook as stable: the new hook modules carry 32
  tool-written `biome-ignore lint/correctness/useExhaustiveDependencies` comments (13 files) and
  UAL 2; deps unchanged.
- The per-commit gate (vitest src/ui src/pil) cannot see source-text tests elsewhere:
  src/self-qa/__tests__/scenario-planner.test.ts read app.tsx for the `log` Semantic node and went
  red at C17; caught by the final full suite.
