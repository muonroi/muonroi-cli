# Test-suite trust (P0-3) — design

Status: approved by the user 2026-12-18 ("duyệt"), scope = the four parts below.

## Intent

The local gate must mean what CI means, and running the suite must never spend the
developer's money or reach the outside world. Today neither holds:

- Every unit-suite run on the developer's machine sends real requests with real keys.
- `ci-matrix` has been red on all three OSes since 2026-12-17 (`2a3c5be1`), hidden
  because pushes to `develop` bypassed the required checks with admin rights, while
  the local suite stayed green only because the machine has real keys.
- Two Bun-native test files are red (8/10 fail) and no CI job runs them.
- 59 harness specs spawn their child in `beforeAll`; a retried test re-types into the
  same child (measured once: the smooth-streaming "duplicate turn", fixed in `8b4d5f28`).

## Evidence (measured on `develop` 4db9a293, 2026-12-18)

Probe: a setup file patching `net.Socket.prototype.connect` to block and log every
non-loopback TCP connect with the current test name (covers fetch/undici/http/https/ws).

| Run | Env | Result | Blocked egress |
|---|---|---|---|
| unit run 1 | real keys present | 11670 pass / 0 fail | 43 connects |
| unit run 2 | all `*_API_KEY`/token vars removed | 3 fail (council-oauth-init) | 42 connects |
| harness | keys removed, retry 2 | 343 pass / 0 fail | (not probed) |

Egress by file (run 1): `src/orchestrator/__tests__/message-processor.test.ts` → 37×
`api.deepseek.com:443` (25 from "no listener leak"); `src/product-loop/__tests__/sprint-runner-abort-ownership.test.ts`
→ 2× deepseek; `src/tools/empty-catch-scan.test.ts` and `src/tools/registry-native-git-guards.test.ts`
→ 2× each `registry.npmjs.org:443` via `@npmcli/arborist` (`src/lsp/npm-cache.ts:114`,
LSP auto-install after a file write). All of them pass while blocked: the requests are dead weight.

Ambient env on the dev machine carries: ANTHROPIC, DEEPSEEK, OPENAI, OPENCODE_GO, QDRANT,
SILICONFLOW, STEPFUN, TAVILY, ZAI `_API_KEY` and `CLAUDE_CODE_MESSAGING_TOKEN`.

CI `ci-matrix` run on 4db9a293: ubuntu/macos fail the same 3 `council-oauth-init.test.ts`
tests; windows additionally fails `worker-approval.test.ts` "changed-deadline" and
"terminal" (`Approval request was not queued`, plus an unhandled `EPERM: operation not
permitted, rename` at `worker-approval.test.ts:316`). `council-oauth-init` passes with
*fake* keys set for the other providers (fetch is already mocked there), so it needs
enough "keyed" providers to seat a panel, not real credentials.

Bun-native: `bun test src/ee/__tests__/export-transcripts.test.ts src/storage/__tests__/transcript-fts.test.ts`
→ 2 pass / 8 fail. Root cause: `src/storage/db.ts:33` lets `MUONROI_CLI_HOME` (pinned once
per process by `src/__test-stubs__/vitest-setup.ts`, also the `bun test` preload via
`bunfig.toml`) win over the per-test `HOME`/`USERPROFILE` the tests set, so every test shares
one DB (UNIQUE `workspaces.scope_key`, "Expected 0 Received 14"). Introduced by `266c7dc2`.

## Goals

1. **Key isolation.** Before any test code runs, the suite removes every ambient secret
   whose name matches `/_(API_KEY|TOKEN|SECRET)$/`. Tests that need a key set a fake one.
2. **Network isolation.** Any non-loopback TCP connect from a test process fails at once
   with `[test-isolation] blocked egress to <host>:<port> from <test file> > <test name>`.
   Loopback (localhost, 127.0.0.0/8, ::1), unix sockets and named pipes stay allowed (the
   catalog fixture and harness transports use them). `MUONROI_TEST_ALLOW_NET=1` disables
   both the block and the scrub, for deliberate live runs.
3. The four egress files stop attempting network at all (mock the model / disable LSP
   auto-install in those tests) — the guard is the net, not the fix.
4. **`ci-matrix` green on ubuntu, macos and windows.** `council-oauth-init` sets its own
   fake keys; the Windows `worker-approval` failure is root-caused and fixed (test race or
   product race — decided by the investigation, with evidence).
5. **Harness retry guard.** A harness interaction (type/press/submit) on a child that was
   spawned outside the currently running test, while that test is on a retry attempt
   (`task.result.retryCount > 0`), throws `shared harness child cannot be retried: spawn
   per test or set { retry: 0 }`. A retry can then never re-type into a used child.
   Specs that trip it are converted to per-test spawn or `retry: 0`, case by case.
6. **Bun-native tests green and in CI.** Both files set `MUONROI_CLI_HOME` per test; a
   `test:bun` script runs every Bun-native test; `ci-matrix` runs it on all three OSes.

## Non-goals

- No change to product behaviour, except where the worker-approval investigation proves a
  product race.
- No OS-level sandbox; child processes spawned by tests are not network-blocked (they
  inherit the scrubbed env, so they cannot spend a key).
- No change to branch protection settings.

## Anti-goals

- A guard that makes a green suite red without naming the culprit test.
- Blanket `retry: 0` across all harness specs (loses starvation tolerance everywhere).
- Test-only branches in production code to dodge the guard.

## Approaches considered

- Keys/network — **A (chosen):** one shared setup (vitest setup = bun preload) scrubs and
  blocks for the whole suite. B: mock only the four files — rejected, the next leak is
  invisible again. C: OS sandbox — not portable, rejected.
- Retry trap — **A (chosen):** systemic guard in the harness helpers. B: `retry: 0` on all
  45 shared-child files — rejected (anti-goal). C: lint rule — catches structure, not the
  runtime retry, rejected as the primary.
- Bun-native — one sensible way (per-test home + CI step).

## Constraints

- No Silent Catch: the guard's own error paths log with context.
- No hardcoded model/provider IDs in production code (tests may).
- The scrub list is a name pattern, not a provider list.
- The guard must not break `vi.stubGlobal("fetch", …)` / `vi.spyOn(globalThis, "fetch")`
  mocks — those never reach `net`.
- Full gate before push: unit, harness, tsc, lints, build, plus `bun run test:bun`; after
  push, wait for `ci-matrix` and report its result.

## Left to the builder

Exact file for the guard (inside or beside `src/__test-stubs__/vitest-setup.ts`); how the
harness helper learns the spawning test (record `getCurrentTest()` at spawn time); the
mechanism for disabling LSP auto-install in the two tool tests; the worker-approval fix.
