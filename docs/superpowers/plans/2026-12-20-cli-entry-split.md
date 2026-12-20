# src/index.ts (CLI entry) split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `src/index.ts` (IX, 2209 lines at develop 78903ae3) BY RESPONSIBILITY so every module has
ONE job. IX mixes process guards, the EE render sink, freeze diagnostics, boot-failure exits, run
config resolution, the interactive TUI boot + its teardown, headless runs, the detached background
worker, the agent-harness test seams, startup EE onboarding, the root command's dispatch and ~25
subcommand registrations. Largest functions: `startInteractive` 397 lines, the root `.action` callback
(`<call>#4`) 360 lines. After the split `src/index.ts` is the thin entry: load diagnostics, hydrate,
install the guards + sink, register commands in the original order, `program.parse()`, and keep its
three re-exports. Behaviour-preserving moves only: the bugs found (B1-B9 below) are recorded, NOT fixed.

**Architecture:** new modules under `src/cli/entry/` (the existing `src/cli/*.ts` files are the
subcommand implementations; the entry modules only wire them). Code moves verbatim into exported
functions; the only non-moved lines are the declared substitutions below. Side effects that ran in
IX's module body (`process.on`, `setRenderSink`, command registration) become `install*()` /
`register*()` functions that IX calls in the ORIGINAL order — no new module has a top-level side
effect, so module evaluation can never reorder them.

**Tech Stack:** Bun 1.3.13, TypeScript, commander 12.1.0, vitest 4.1.5.

## Module charters (one job each)

| Module | Job | From IX (78903ae3) |
|---|---|---|
| `src/index.ts` | Entry: diagnostics bootstrap, hydrate, install guards + EE sink, register commands in order, parse; re-export `appendCrashLog`, `setActiveEeYield`, `setTuiActive` | 1-3, 81-82, 119-123, 2204 |
| `entry/process-guards.ts` | Process-level guards: SIGTERM clean exit, fail-fast crash handlers that stand down while the TUI owns the terminal (`setTuiActive`), exit + signal breadcrumbs | 84-117, 204-293 |
| `entry/ee-render-sink.ts` | Route Experience Engine render output into the active chat stream, or drop it | 295-312 |
| `entry/freeze-diagnostics.ts` | Arm the event-loop freeze monitor (+ optional CPU profiler) for a TUI session | 125-202 |
| `entry/boot-exit.ts` | Fail-fast boot preconditions: one console line (+ crash-log stack) and exit 1 | 808-831, 843-849, 1161-1170 |
| `entry/catalog-boot.ts` | Load the model catalog (custom-provider discovery first) and migrate legacy keys to the env-store | 851-863 |
| `entry/run-config.ts` | Resolve the run's key / base URL / model / step limits from root flags + settings, and validate them | 833-841, 1119-1159, 1172-1178, 1394-1403, 1482-1506, 1517-1524 |
| `entry/headless.ts` | One headless prompt: construct the agent, stream it through the text / JSONL emitter, auto-answer council cards | 719-806 |
| `entry/background-delegation.ts` | Run one persisted delegation job as a detached worker and record its terminal state | 871-1117 |
| `entry/tui-teardown.ts` | Hand the terminal back: restore modes, then exit (or hold a shell) or relaunch into another session | 499-696 |
| `entry/interactive.ts` | Boot the interactive TUI: storage, research-migration prompt, abort + pending calls, MCP/providers warm-up, agent, renderer, mount `App` | 321-498, 697-717 |
| `entry/package-info.ts` | The CLI's package version + description (build-time constant) | 19 |
| `entry/harness-seams.ts` | Install the agent-harness test seams before any model work: agent-mode runtime, fixture mock LLM + its recording dump | 1226-1360 |
| `entry/startup-onboarding.ts` | Startup EE auth + client-mode bootstrap and the interactive first-run offers (EE connect, LSP languages) | 865-869, 1410-1476 |
| `entry/root-command.ts` | Define the root command (flags + help) and dispatch one run: seams, early exits, background worker, boot, headless or interactive | 1180-1579 (minus the extracted blocks) |
| `entry/commands-system.ts` | Self-management / info subcommands: models, update, uninstall, daemon, doctor, bug-report, features | 1581-1676, 1814-1825, 2206-2209 |
| `entry/commands-credentials.ts` | Credential subcommands: `provider add/list/remove`, `keys …` | 1678-1812 |
| `entry/commands-usage.ts` | Spend / telemetry report subcommands: `usage …`, `cost-forensics …` | 1827-1964 |
| `entry/commands-tooling.ts` | Integration tooling subcommands: `ee`, `mcp`, `mcp-driver`, `tools-mcp`, `self-verify`, `export-transcripts` | 1966-2140 |
| `entry/commands-product.ts` | Product-loop collaboration subcommands: `share`, `reporter` | 2142-2202 |

Registration order is observable (help lists commands in insertion order), so IX calls the
registrations as: root, system (models … bug-report), credentials (provider, keys), features, usage
(+ cost-forensics, interleaved exactly as in IX), tooling, product. `features` therefore has its own
exported `registerFeaturesCommand` in `commands-system.ts`.

## State model

- `_tuiActive` (written by `setTuiActive`, read by the unhandledRejection / exit / signal handlers)
  moves with all of its readers and its writer into `process-guards.ts`; nothing outside reads it.
- `_activeEeYield` moves with its writer `setActiveEeYield` and the sink closure.
- `exitCleanlyOnSigterm` is one function object: registered by `installProcessGuards`, removed by the
  `daemon` subcommand (`process.off`) — exported from `process-guards.ts`, imported by the system commands.
- `packageJson` (IX 19) is a constant read by interactive (version), the root action (`--update`),
  `update` and `doctor`: it moves to `package-info.ts` and is imported under the same name.
- `program` is commander's singleton; every `register*` takes it as a parameter named `program`, so the
  moved lines (`program.error`, `program.getOptionValueSource`, `program.opts()`) read the same object.
- Teardown closures (`restoreTerminalSync`, `restoreTerminalForHandoff`, `isWezTerm`, `onRelaunch`,
  `onExit`) close over `renderer`, `agent` and `relaunchWithSession`: all three are assigned once before
  the closures are built and never reassigned, so `createTuiExitHandlers({ renderer, agent,
  relaunchWithSession })` passes them by value without changing what any closure reads.
- `mcp-driver` resolves its child entry from `import.meta.url` of IX. Moved, that would name the new
  module: IX passes its own `import.meta.url` into `registerToolingCommands(program, entryUrl)`.

## Declared substitutions (the only non-moved lines)

1. Module headers, imports, `export` on moved declarations, wrapper signatures (`install*`, `register*`,
   `createTuiExitHandlers`, the extracted run-config / onboarding / seam functions) and their call sites.
2. Relative dynamic `import()` specifiers re-based from `./x` to `../../x` (tsc checks every one); the
   inline type `import("./types/index.js")` in `runHeadless` likewise.
3. `fileURLToPath(import.meta.url)` → `fileURLToPath(entryUrl)` in `mcp-driver`.
4. Blocks extracted from the root action become calls: `await installHarnessSeams(options)`,
   `await applyStartupApiKey(config)`, `await bootstrapStartupExperience(isInteractive)`,
   `await exitIfModelUnavailable(config)`, `explicitStepLimitFrom(program, options)`; each body is the
   verbatim block.
5. `startInteractive`: the teardown block becomes `const { onExit, onRelaunch } = createTuiExitHandlers(…)`.

Never: string-literal changes, reordering any side effect, a top-level side effect in a new module,
turning a dynamic import static, importing `src/index.ts` from a new module, changing the order of
command registration.

## Test pins found by the pre-move grep

- `src/ui/use-app-logic.tsx` imports `setActiveEeYield`, `src/ui/slash/export.ts` imports `appendCrashLog`
  from `src/index.ts`; `app-render-characterization.test.tsx` / `export.test.ts` `vi.mock("../../index.js")`
  with a factory. IX keeps both re-exports (and `setTuiActive`), so neither the importers nor the mocks
  change and `src/ui/**` is not touched.
- No test `readFileSync`s IX. Spawned entry path `src/index.ts` (tests, harness, scripts, CI build-smoke,
  `.mcp.json`, husky pre-push compile) is unchanged.
- `scripts/.silent-catch-baseline.json` `src/index.ts: 12` travels with the moved catches
  (`--update-baseline`, never `--force`). No hardcoded-ids allowlist entry names IX.

## Coverage at 78903ae3 (measured)

`bunx vitest run src/agent-harness/__tests__/cli-flags.spec.ts src/cli/__tests__/disabled-model-boot.test.ts
src/ui/slash/export.test.ts --coverage.enabled --coverage.include=src/index.ts`: **0% (0/775 statements,
0/135 functions)**. Structural: importing IX runs `program.parse()`, so no test imports it unmocked; every
existing test that reaches it spawns a child (`cli-flags.spec`, `disabled-model-boot`, `provider-setup`,
`headless-exit-code`, `tools-server.smoke`, harness specs), which in-process coverage cannot see.

## Goldens (`src/cli/__tests__/cli-entry-golden{.ts,.test.ts}` + `fixtures/cli-tree-dump.ts`)

Spawn-based, recorded on IX before any move. Each child runs in a temp home + cwd with the loopback
fixture catalog, no provider keys, refused loopback base/EE URLs and breadcrumbs on. Record = exit code,
stdout, stderr, the entry-owned application-log rows (`cli` boot/exit rows, `crash` rows with label,
`process.*` breadcrumbs) and read-back job files; normalized (temp/repo paths, wall clocks, epoch
timestamps, session ids, stack frames — file:line moves with the code — and racing `[pil/…]` lines).

- Tree probe (`fixtures/cli-tree-dump.ts`, one child): patches `process.on/once` and `program.parse`,
  imports IX, dumps every command's full help (incl. `addHelpText`), options, defaults and each option
  parser's result on sample values; asserts the entry-body registration tail (SIGTERM, uncaught,
  unhandledRejection, exit, platform signals), one `parse()` call, and (win32) the import-time prefix.
- 43 dispatch scenarios: smoke boot; mock-LLM dir missing / without a model block (exit 78); missing
  `-d`; bad `--format` / `--permission`; headless without key / unknown model / prefix-matched model
  missing from the catalog / `--max-tool-rounds 0`; `--verify` with `-p` / with message args; missing
  `--council-answers`; headless text + JSON turns on the mock LLM; background worker: job without model /
  without key / mock-LLM success / missing job file; `features` (+ `ideal`, unknown); `models`; `usage`,
  `cost-forensics` (help); `usage pil|report|experience|security-audit|forensics|flow-metrics`;
  `cost-forensics prompt-breakdown`; `self-verify --agentic` without goal / unknown model (exitBootError);
  `share` without env; `keys set-chat` unknown / `keys list`; `provider list` / `remove`; `ee stop-local`;
  `export-transcripts --dry-run`; `reporter` without `--run`.

Not reachable by a golden (TTY / live-only): `startInteractive` + teardown + freeze diagnostics + the EE
render sink (only a mounted TUI sets `_activeEeYield`) → covered by the harness suite (agent-mode TUI);
`--update`/`update`, `doctor`, `bug-report`, `uninstall`, `daemon` (network / machine state);
`mcp-driver`, `tools-mcp` (stdio servers; `tools-server.smoke`, harness `mcp-integration`).

## Tasks

- [ ] 1 coverage + this plan (doc commit).
- [ ] 2 test: goldens (+ mutation checks).
- [ ] 3 `process-guards.ts`.
- [ ] 4 `ee-render-sink.ts`.
- [ ] 5 `freeze-diagnostics.ts`.
- [ ] 6 `boot-exit.ts` + `catalog-boot.ts`.
- [ ] 7 `run-config.ts` (+ the startup-key, model-check and step-limit blocks out of the action).
- [ ] 8 `headless.ts`.
- [ ] 9 `background-delegation.ts`.
- [ ] 10 `tui-teardown.ts`.
- [ ] 11 `interactive.ts` + `package-info.ts` (+ harness subset).
- [ ] 12 `harness-seams.ts`.
- [ ] 13 `startup-onboarding.ts`.
- [ ] 14 `root-command.ts`.
- [ ] 15 `commands-system.ts`.
- [ ] 16 `commands-credentials.ts`.
- [ ] 17 `commands-usage.ts`.
- [ ] 18 `commands-tooling.ts` (`entryUrl`).
- [ ] 19 `commands-product.ts`.
- [ ] 20 cleanup (stale comments / docs naming IX for moved code, baselines, this plan's Result) + full
  suite + `test:bun` + harness + `bun run build`.

Per commit: `bunx tsc --noEmit`; goldens + `src/cli` + `cli-flags.spec` + `headless-exit-code` +
`export.test` + `tools-server.smoke` (MUONROI_TEST_WORKERS=2); `lint:silent-catch`; `lint:hardcoded-ids`;
`lint:reachability --rev HEAD`; biome on touched files.

## Bugs found (recorded, NOT fixed — refactor phase)

- **B1** `-m <id>` with no catalog row and no provider prefix dies as `Unhandled rejection: Error: Cannot
  detect provider …` (exit 1, crash row `[REJECTION]`): `resolveStartupApiKey` (IX 1401) throws outside
  `exitBootError`, so the curated "Model … is not available" list (1482-1506) is reachable only for
  prefix-matched ids. Pinned by goldens "headless with an unknown model" / "…prefix-matched…".
- **B2** `--mock-llm <missing dir>` dies as an unhandled rejection from `createMockLlm` (IX 1241) instead of
  the loud exit 78 the seam promises for a fixture it cannot use. Pinned ("mock-llm dir missing").
- **B3** `--permission <bad>` exits through `uncaughtException` ("Fatal: …", crash row `[UNCAUGHT]`) instead
  of commander's `error: option … is invalid` (`parsePermissionMode` does not throw
  `InvalidArgumentError`). Pinned ("bad --permission").
- **B4** `resolveConfig`'s `maxToolRounds` fallback `"100"` (IX 1139) is dead: the option always carries
  commander's default `"120"` (IX 1198), so the documented 100-round cap never applies.
- **B5** dead code: `collect()` (IX 839) is never referenced; the `/** First-run wizard … */` JSDoc (IX
  314-319) documents a function that no longer exists.
- **B6** `startInteractive` loads config, usage and the provider key and discards all three (`void`, IX
  336-349); the key load swallows its error (`.catch(() => undefined)`).
- **B7** `--update` duplicates the `update` subcommand body (IX 1370-1376 vs 1609-1613).
- **B8** `persistApiKeyToKeychain` (IX 1119) returns `false` from a bare catch, so the caller's `.catch`
  warning (IX 1145) can never fire and a failed `--api-key` persist is silent.
- **B9** `cost-forensics prompt-breakdown --latest` and `usage forensics <prefix> --json` exit 1 with no
  output at all on an empty home (seen while recording goldens; implementations live in
  `src/cli/cost-forensics.ts`, outside this split).

## Review Focus

1. Side-effect order in IX's body: hydrate → guards (SIGTERM, uncaught, unhandledRejection, exit,
   signals) → EE sink → registrations → parse. The tree golden pins the listener tail and command order.
2. `mcp-driver` entry anchoring (`entryUrl` = IX's `import.meta.url`), every re-based dynamic import.
3. Teardown closures read the same `renderer` / `agent`; `setTuiActive(false)` still runs first.
4. No new module has a top-level side effect or imports `src/index.ts`; IX keeps its three re-exports.
5. `bun build --compile ./src/index.ts` still succeeds (CI build-smoke, husky pre-push).

Line numbers are IX at 78903ae3 and shift after each move: re-locate by symbol name.
