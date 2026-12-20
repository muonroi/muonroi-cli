# settings.ts split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Every module has ONE job. `src/utils/settings.ts` (1950 lines at fa1a0392, 105 value+type
exports, ~233 production importers) becomes a barrel of `export *` lines over per-responsibility
modules. No importer changes: every caller keeps `from "../utils/settings.js"`.

**Architecture:** Flat `src/utils/settings-*.ts` siblings. `settings.ts` = `export *` lines (plus any
name the C0 probe or the reachability gate says must stay defined there). Submodules import siblings
directly, never the barrel. Every move is verbatim (checked with
`git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`).

**Tech Stack:** Bun, TypeScript, vitest 4.1.5.

## Module charters (one job each)

| Module | Job |
|---|---|
| settings.ts | The public settings surface: re-export the modules below (barrel). |
| settings-types.ts | Shapes of `user-settings.json` and `<cwd>/.muonroi-cli/settings.json` (types only). |
| settings-store.ts | Read and write the two settings files: atomic write, refuse-to-save over unreadable files, save-time merges, footprint gitignore. |
| settings-lsp.ts | Normalize and merge raw LSP settings (pure, no I/O). |
| settings-workspace.ts | Project-scoped settings: project pins (model, sub-agent model, router sub-sessions, first-turn tools) and the user+project merge for shell and LSP. |
| settings-sandbox.ts | Sandbox settings: types, mode, normalize, merge. |
| settings-provider-toggles.ts | Which providers/models the user disabled, and the preferred provider. |
| settings-model.ts | Which model and endpoint a call uses: catalog default, env/project/mode/user model, API key, base URL, reasoning effort, role models. |
| settings-compaction.ts | Context-size budgets: auto-compaction triggers, in-turn compaction, tool-output budgets, project-instruction byte budget. |
| settings-turn-runtime.ts | Env-only knobs of a running streaming turn: stall/progress/first-token watchdogs, pre-stream ping ceiling, event-loop monitor, stall retries, live-queue steering. |
| settings-council.ts | Council knobs: rounds, auto-council, multi-provider, experience mode, cost-aware routing, debate language. |
| settings-routing.ts | Per-turn router policy: peak-hour policy, tier promotion ceiling, tier demotion floor. |
| settings-integrations.ts | External services the CLI connects to: Telegram bot token/approved users, MCP server list. |
| settings-subagents.ts | Custom sub-agent list: reserved names, validation, load. |

Deviations from the design draft (design-settings.md): `settings-lsp.ts` split out of workspace so the
store can merge LSP settings without a store<->workspace cycle; `settings-watchdog` renamed
`settings-turn-runtime` because steering is not a watchdog and every member is env-only;
council/routing and integrations/subagents are separate modules because each pair is two jobs.

## Decisions

- **Spy/mock compatibility (C0 probe).** 36 test files `vi.spyOn(settingsNamespace, …)` and 31 use
  partial `vi.mock` factories. A `export *` barrel is only safe if a spy on the barrel namespace still
  intercepts a call made from another module that imports the name from `../utils/settings.js`. The
  probe runs against a throwaway barrel before any move. Result: see Status.
- **Calls between submodules** go to the sibling, not the barrel. Before the split those calls were
  intra-module (never intercepted by a spy or a mock of `settings.js`); a sibling import keeps exactly
  that behaviour. Routing them through the barrel would CHANGE test semantics.
- **`providers/custom/config.ts` keeps importing the barrel.** `getDisabledProviders` ->
  `getCustomProviders` -> `loadUserSettings` goes through the barrel today, so partial mocks of
  `loadUserSettings` intercept it (warm-file-logging, role-assignment-single-provider-e2e). Do not
  repoint.
- **`import * as fs from "fs"` stays exactly** in settings-store.ts: settings.test.ts mocks `"fs"`;
  settings-write-safety.test.ts wraps `fs.renameSync` via `vi.mock("fs")`.
- **Allowlists move by hand:** `scripts/.hardcoded-ids-allow.json` key `src/utils/settings.ts`
  (`opencode-go`, `anthropic` in `UserSettings.providers`/`customProviders`) -> `src/utils/settings-types.ts`
  (never `--update`: it fetches the network catalog). `logging-boundary.test.ts` `dataAppends` entry
  moves with `ensureFootprintGitignored` -> `utils/settings-store.ts`.
- **lint:hardcoded-ids runs offline**: `fetchCatalogDocument` always fetches, so the gate runs with
  `MUONROI_CATALOG_URL` pointed at the loopback fixture `tests/fixtures/catalog-server.ts`, and
  `MUONROI_CLI_HOME`/`MUONROI_ENV_FILE` at a scratch dir.
- **Test-only/dead exports.** `lint:reachability` treats every export of a NEW file as added. Names
  with zero production callers would be flagged when moved; they are not laundered with `@test-seam`.
  Truly dead ones (zero prod + zero test callers) are deleted in their own commit; test-only ones stay
  defined in settings.ts, unmoved. Outcome per name: see Status.
- **`isNonNullObject`** (3 lines) is needed by both the LSP and the sandbox normalizers. It is copied
  into settings-sandbox.ts rather than exported from settings-lsp.ts, so the public surface does not
  grow and sandbox does not depend on LSP.
- **Known bugs — recorded, NOT fixed here** (behaviour-preserving split):
  1. Lost update: `saveUserSettings` / `saveProjectSettings` are read-modify-write with no lock; two
     processes saving at once drop one write (hypothesis, not reproduced).
  2. Event-loop busy-wait: `readJsonFile` and `renameWithRetry` spin up to 20+40+60+80+100 ms per
     call on EBUSY/EPERM/SyntaxError.
  3. Dead config: `autoCouncilClarify` / `autoCouncilSkipReasoning` (+ env `MUONROI_AUTOCOUNCIL_*`):
     `isAutoCouncilClarifyEnabled` / `isAutoCouncilSkipReasoning` have no production caller;
     model-owned-council-entry.test.ts spies an uncalled function.
  4. `getDefaultProvider` accepts only built-in ids while `getDisabledProviders` also accepts custom
     provider names (hypothesis: a custom `defaultProvider` is silently ignored).
  5. Misplaced JSDoc: the `getSubAgentBudgetChars` doc sits above `DEFAULT_PROJECT_DOC_MAX_BYTES`;
     the B4 threshold doc sits above `getTopLevelCompactWindowFraction`. Moved verbatim.
  6. `apiBaseFor` imported but unused; `isModelPinnedByProject` reads the project file twice.
  7. `scripts/bench/b4-budget-sim.ts:80` cites `settings.ts:1548-1561` (stale after the move;
     outside this change's file scope).

## Commits

- [ ] C0 goldens: export-surface snapshot, gap goldens, spy-through-barrel probe (run first against a
      throwaway barrel).
- [ ] C1 settings-types.ts + hardcoded-ids allowlist key.
- [ ] C2 settings-store.ts + settings-lsp.ts (store needs `mergeLspSettings`) + logging-boundary entry.
- [ ] C3 settings-workspace.ts.
- [ ] C4 delete dead `getCurrentSandboxSettings` (own commit), then settings-sandbox.ts.
- [ ] C5 settings-provider-toggles.ts + settings-model.ts.
- [ ] C6 settings-compaction.ts + settings-turn-runtime.ts.
- [ ] C7 settings-council.ts + settings-routing.ts + settings-integrations.ts + settings-subagents.ts.
- [ ] C8 settings.ts reduced to the barrel (+ names that must stay).

Per-commit gate: `bunx tsc --noEmit`; vitest over settings tests + every test that mocks or spies
settings (`git grep -l -e 'utils/settings' -- '*.test.ts' '*.spec.ts'`) + `src/providers/custom/__tests__`
+ logging-boundary; `lint:hardcoded-ids` (offline); `lint:silent-catch` (total never rises, 481 at
fa1a0392); `lint:reachability --rev HEAD`; dimmed-zebra moved/non-moved report. End: full
`bunx vitest run`, `bun run test:bun`. `MUONROI_TEST_WORKERS=2`.

## Status

In progress.
