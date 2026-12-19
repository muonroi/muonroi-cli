# use-app-logic.tsx — split by responsibility (P1, UI phase 2)

> **For agentic workers:** execute in order; every commit keeps the hook-contract snapshot byte-identical.

**Goal:** give `src/ui/use-app-logic.tsx` (UAL, 9361 lines at d0821c9c) back ONE job: hold the hook's React
state/refs/memos, assemble ctx objects, keep the memo/deps contracts, and return the view model. Every other
responsibility (key routing, slash commands, long-running flows, running a turn, composer input, self-contained
stateful sub-hooks) moves to `src/ui/app-logic/{keys,commands,flows,turn,composer,hooks}/`, one job per module.
This is a refactor by responsibility, not by line count.

**Done =** UAL contains none of: `key.name ===` (151 at base), `c === "/` (19), `startsWith("__` (14),
`for await` (3), `agent.set*Handler` (9); `setMessages(` 88 → < 10.

**Phase 1:** `docs/superpowers/plans/2026-12-19-use-app-logic-typecheck.md` (type-check in place, dead code, pure helpers).

## Mechanism

- **A. Key handlers** are plain functions `(key, ctx, …narrowed) => void | typeof PASS`. A bare `return;` inside
  a moved branch still means "handled"; falling off the end returns `PASS` so the router keeps checking (the
  Ctrl+Enter and scroll-lock branches rely on fall-through). Each handler starts with
  `const { … } = ctx;` and the rest is byte-identical. UAL keeps
  `const handleKey = useCallback((key) => { const ctx = { … }; routeKey(key, ctx); }, [<existing deps, exact>])`:
  ctx is built INSIDE the memoized callback so it sees exactly the bindings that render captured, stale ones
  included. `useKeyboard` wraps the handler in `useEffectEvent`, so the deps array alone controls staleness.
- **B. Commands:** `handleCommand = useCallback((cmd) => runCommand(cmd, ctx), [<same deps>])`, ctx built inside.
  Its deps omit callbacks it reads → the array is marked FROZEN (fixing it is phase 3, a behaviour change).
- **C. Flows** (`/ideal`, `/council`, scaffold) are plain async functions, not hooks.
- **D. Custom hooks** only where code owns state + effects (council view state, scroll lock, toasts + harness
  tap, setup cards, agent prompts, live-turn UI, modal/provider actions, Telegram remnant).

### Hook/effect order rules
1. An effectful extraction takes a CONTIGUOUS run of the flattened hook sequence and is called at the same spot.
2. Plain useState/useRef/useCallback/pure useMemo move only without TDZ issues or side-effecting initializers.
3. The `useMemo` that seeds `statusBarStore` stays first; `useKeyboard` stays last.
4. The internal listener effects (interrupt key/stdin listeners) keep their relative order.
5. Inside each hook, params are destructured under the original names so every deps array reads exactly as
   before; never put a ctx/port object in a deps array.
6. Rename nothing in a move commit. Never fix a stale deps array — add a `FROZEN` comment listing the omitted deps.
7. Pass ref objects, never `.current` copies; never switch a state read to a ref read (or back) in a move.

## Gates (every commit)

- Step-0 hook-contract snapshot (`src/ui/app-logic/__tests__/hook-contract.test.ts`) byte-identical: proves hook
  order and every deps array (stale ones included) unchanged. Boundary test: app-logic modules never import UAL or
  `src/index`.
- `bunx tsc --noEmit` 0; `bunx vitest run src/ui`; `bun run lint:silent-catch` (total never rises;
  `--update-baseline`, no `--force`); `bun run lint:hardcoded-ids` (allowlist entries move with their code);
  `bun run lint:reachability --rev HEAD` clean; biome on touched files (regressions only).
- The step's named harness specs with `MUONROI_HARNESS_RETRY=0`, `MUONROI_HARNESS_WORKERS=1`.
- Moved vs non-moved lines reported per commit via
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`.
- Full unit + harness suites at steps 9, 17 and the end.

## Module charters (one job each)

| Module | Charter |
|---|---|
| `app-logic/keys/pass.ts` | Defines the `PASS` sentinel a key handler returns when it did not own the key. |
| `app-logic/keys/init-new.ts` | Handles keys while the /init new-project form owns the keyboard. |
| `app-logic/keys/point-to-existing.ts` | Handles keys while the point-to-existing-project form owns the keyboard. |
| `app-logic/keys/halt-card.ts` | Handles keys while the /ideal halt-recovery card owns the keyboard. |
| `app-logic/keys/pickers.ts` | Handles keys for the session, model, wallet and sandbox pickers. |
| `app-logic/keys/approval.ts` | Handles keys for the payment / tool-approval card. |
| `app-logic/keys/plan-questions.ts` | Handles keys while the plan-questions panel owns the keyboard. |
| `app-logic/keys/askcard.ts` | Handles keys while the council question card (askcard) owns the keyboard, and /btw. |
| `app-logic/keys/modal-surfaces.ts` | Handles keys for the update, MCP, subagent, schedule, jobs, agents, setup-card and connect/api-key modals. |
| `app-logic/keys/slash-menu.ts` | Handles keys while the slash-command menu is open. |
| `app-logic/keys/global-combos.ts` | Handles global Ctrl combos and scroll-lock navigation that run before modal ownership. |
| `app-logic/keys/composer.ts` | Handles keys that edit, recall or submit the composer input. |
| `app-logic/keys/route.ts` | Owns the ordered key routing: shared per-key locals, modal ownership, and handler order. |
| `app-logic/turn/interrupt.ts` | Decides whether Escape/Ctrl+C interrupts the active run and performs the interrupt. |
| `app-logic/commands/builtins.ts` | Runs built-in slash commands as an ordered first-match table. |
| `app-logic/commands/slash-result.ts` | Applies the sentinel results a slash-registry command returns (`__COMPACT__`, `__EXPAND__`, …). |
| `app-logic/commands/slash-menu-actions.ts` | Runs the action chosen in the slash-command menu. |
| `app-logic/flows/council-run.ts` | Runs a /council debate end to end for the UI. |
| `app-logic/flows/ideal-run.ts` | Runs an /ideal product loop end to end for the UI. |
| `app-logic/flows/scaffold.ts` | Runs one /init scaffold attempt. |
| `app-logic/composer/submit.ts` | Submits composer input (paste expansion, queueing, dispatch). |
| `app-logic/composer/paste.ts` | Turns pasted text into composer paste blocks. |
| `app-logic/turn/run-turn.ts` | Runs one agent turn and streams its output into the transcript. |
| `app-logic/turn/autopilot.ts` | Starts follow-up turns while the /ideal host autopilot is engaged. |
| `app-logic/hooks/use-modal-actions.ts` | Owns modal open/close/save actions (MCP, jobs, subagents, schedule). |
| `app-logic/hooks/use-provider-actions.ts` | Owns provider/model switching and API-key actions. |
| `app-logic/hooks/use-council-view-state.ts` | Owns the council view state (statuses, cards, steer mode). |
| `app-logic/hooks/use-scroll-lock.ts` | Owns scroll-lock state and its effects. |
| `app-logic/hooks/use-toasts.ts` | Owns toasts and the harness event tap. |
| `app-logic/hooks/use-setup-cards.ts` | Owns the needs-key / EE-connect / LSP setup cards. |
| `app-logic/hooks/use-agent-prompts.ts` | Owns the agent's prompt handlers (tool-loop cap, safety override, ask_user, approval cards). |
| `app-logic/hooks/use-live-turn-ui.ts` | Owns the live-turn streaming UI state and its flush effects. |
| `app-logic/hooks/use-telegram-remnant.ts` | Holds the removed Telegram feature's compile-only remnant, unchanged (deletion is a follow-up). |

## Steps (named harness specs per step)

0. Hook-contract snapshot + boundary test + shared fakes.
1. keys/init-new (ideal-init-new-flow, init-new-bb-template, modal-focus-sweep).
2. keys/point-to-existing + keys/halt-card; retarget halt pins (point-to-existing, plan-resume-halt, ideal-halt,
   ideal-halt-sprint).
3. keys/pickers + keys/approval (session-picker, model-picker, provider-slash, api-key, wallet-boot,
   safe-mode-tool-approval, modal-focus).
4. keys/plan-questions + unit test (modal-focus-sweep, plan-review-convergence).
5. keys/askcard (askcard, discovery-askcard, council-plan-gate, undebated-gate-withdrawal, council-flow).
6. keys/modal-surfaces (mcp-modal, mcp-needs-key, mcp-oauth, jobs-modal, subagents-modal, ee-connect-card,
   lsp-setup-card, modal-focus-sweep).
7. keys/slash-menu (model-picker, session-picker, jobs-modal, ee-timeout, exit-clean).
8. keys/global-combos + unit tests (scroll-lock, scroll, council-surface, steer-inject, mcp-oauth).
9. keys/composer + keys/route (composer, input-races, modal-focus, steer-inject, exit-clean) + FULL suites.
10. turn/interrupt; modal-escape-interrupt test made real (modal-focus-sweep, ideal-local-subcommands,
    council-flow, watchdog-recovery).
11. commands/builtins (skills, subagents-modal, session-picker, ee-timeout, local-output-survives-turn).
12. commands/slash-result (compact-progress, provider-slash, local-output-survives-turn).
13. flows/council-run; detached-slash-interrupt made real (council-flow, council-surface, council-plan-gate).
14. flows/ideal-run (ideal, ideal-local-subcommands, ideal-run-resume, bb-aware-ideal, ideal-autopilot, ideal-halt*).
15. commands/slash-menu-actions (specs of 7 + skills).
16. flows/scaffold + composer/{submit,paste} (composer, input-races, init-new-bb-template).
17. turn/run-turn + autopilot (smooth-streaming, compact-progress, compaction-reasoning-collapse, retry-guard,
    error-states, cache-turnstart-prefix, ideal-autopilot) + FULL suites.
18. hooks without effects: useModalActions / useProviderActions (mcp-*, jobs-modal, subagents-modal, model-picker).
19. useCouncilViewState / useScrollLock / useToasts (council-flow, scroll-lock, events).
20. useSetupCards / useAgentPrompts / useLiveTurnUi (setup-card specs, safe-mode-tool-approval, askcard,
    smooth-streaming, full suite).
21. Telegram remnant → hooks/use-telegram-remnant.ts UNCHANGED (deleting it — it calls `.start()` on a null
    stub — is a separate behaviour-change follow-up).

No harness spec covers /btw, plan questions, Ctrl+G/O/E/T/S/F, /pin, /expand, /update → unit tests (with the
shared fakes) land in the same commit as the code they cover.

## Risks

- Hook/effect order drift → step-0 snapshot. Stale closures → snapshot freezes deps; ctx built only inside
  memoized callbacks; FROZEN comments. Ref vs state reads → pass refs. Re-render counts → no new state/reducers/
  context; gate with smooth-streaming and scroll-lock specs. Per-file lint baselines → silent-catch
  `--update-baseline`, hardcoded-ids allowlist entries move with their code.

## Status

- [ ] Step 0 … 21 — updated as commits land.
