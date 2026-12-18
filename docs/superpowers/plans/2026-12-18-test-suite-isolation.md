# Test-suite trust (P0-3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The unit/harness/Bun suites can never use an ambient key or reach the network, the local gate equals CI, `ci-matrix` is green on all three OSes, and a harness retry can never re-type into a used child.

**Architecture:** One isolation module (`src/__test-stubs__/test-isolation.ts`) scrubs secrets and blocks non-loopback egress; it is installed from the shared setup file that both vitest configs and the `bun test` preload already load. A global `afterEach` turns any blocked attempt into a named test failure. The harness gets a retry guard at its single write choke point in `spawnHarness`.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5 (`getCurrentTest` from `vitest/suite`), node:net, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-18-test-suite-isolation-design.md`

## Global Constraints

- Secret pattern, exact: `/_(API_KEY|TOKEN|SECRET)$/` on env var NAMES.
- Exception: `MUONROI_CATALOG_API_KEY` survives only while `MUONROI_CATALOG_URL`'s host is loopback (the catalog fixture sets `"fixture"` + `http://127.0.0.1:<port>`; `tests/fixtures/catalog-server.ts:265-266`).
- Loopback = `localhost`, `127.0.0.0/8`, `::1`, `::ffff:127.x.x.x`; unix-socket paths and Windows named pipes are always allowed.
- Opt-out, exact: `MUONROI_TEST_ALLOW_NET=1` disables scrub AND block.
- Block message prefix, exact: `[test-isolation] blocked egress to <host>:<port>`.
- Retry-guard message, exact: `shared harness child cannot be retried: spawn per test or set { retry: 0 }`.
- No Silent Catch: every catch logs module + operation + `err.message`.
- No hardcoded model/provider IDs in production code (test files may).
- Commit subject lowercase after the type, ≤ 72 chars; trailers:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01DtoU2rm3jWBj4wRhBzfRAE`.
- Never pass `-m` to the CLI; never read `.env*`; never run a live provider call.

## Review Focus

1. A test that legitimately uses `vi.spyOn(globalThis, "fetch")` / `vi.stubGlobal("fetch", …)` must keep working — those never reach `net` (Task 1 test).
2. A test that sets its own fake `*_API_KEY` after setup must keep it (scrub runs once, at setup, never later) (Task 1 test).
3. Loopback servers (catalog fixture, local HTTP servers in tests) must stay reachable, including `localhost` resolved to `::1` (Task 1 test).
4. A blocked attempt that the code under test swallows must still fail the test that made it, naming host:port and the test (Task 2 global `afterEach`).
5. Per-test spawn inside a retried test (fresh child per attempt) must NOT trip the retry guard (Task 5 test).

---

### Task 1: Isolation module

**Files:**
- Create: `src/__test-stubs__/test-isolation.ts`
- Test: `src/__test-stubs__/__tests__/test-isolation.test.ts`

**Interfaces:**
- Produces:
  - `isLoopbackHost(host: string): boolean`
  - `scrubAmbientSecrets(env: NodeJS.ProcessEnv): string[]` — deletes matching names in place, returns the deleted NAMES (never values); honours the catalog exception and `MUONROI_TEST_ALLOW_NET=1` (returns `[]`, deletes nothing).
  - `installEgressGuard(opts: { currentTest: () => string }): { takeBlocked(): BlockedEgress[] }` — idempotent; patches `net.Socket.prototype.connect` AND wraps `globalThis.fetch` (Bun's fetch does not go through node:net). A non-loopback target throws/destroys with the exact prefix, and is recorded. No-op when `MUONROI_TEST_ALLOW_NET=1`.
  - `type BlockedEgress = { host: string; port: string; test: string; stack: string }` (stack = first 8 frames not under `node:internal`).

- [ ] **Step 1: Write the failing tests** — in `test-isolation.test.ts` (it runs AFTER Task 2 wires setup, so it must not rely on setup having run; call the functions directly on copies/fresh state):
  - `scrubAmbientSecrets` on `{OPENAI_API_KEY:"x", GH_TOKEN:"y", MAX_MCP_OUTPUT_TOKENS:"9", PATH:"p"}` → returns `["OPENAI_API_KEY","GH_TOKEN"]`, env keeps `MAX_MCP_OUTPUT_TOKENS` and `PATH`.
  - catalog: `{MUONROI_CATALOG_API_KEY:"fixture", MUONROI_CATALOG_URL:"http://127.0.0.1:5/api/v1/models"}` → kept; same key with URL `https://catalog.example.com` → deleted.
  - `MUONROI_TEST_ALLOW_NET:"1"` → returns `[]`, nothing deleted.
  - `isLoopbackHost`: true for `localhost`, `127.0.0.1`, `127.9.9.9`, `::1`, `::ffff:127.0.0.1`; false for `203.0.113.1`, `api.example.com`.
  - guard: `net.connect({host:"203.0.113.1", port:443})` emits an error whose message starts with `[test-isolation] blocked egress to 203.0.113.1:443`; `takeBlocked()` then returns one entry with that host and the test name, and a second `takeBlocked()` returns `[]`.
  - guard: `await fetch("https://api.example.invalid/x")` rejects with the same prefix (`api.example.invalid:443`).
  - guard: a `net.createServer` on `127.0.0.1:0` is reachable through `net.connect` and through `fetch("http://localhost:<port>")` served by `http.createServer`.
  - guard: after `vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"))`, `fetch("https://api.example.invalid")` resolves `"ok"` and nothing is recorded.
- [ ] **Step 2: Run** `bunx vitest run src/__test-stubs__/__tests__/test-isolation.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the module per Interfaces. The guard keeps the original `connect`/`fetch` and delegates for allowed targets. Each test resets recorded state via `takeBlocked()`.
- [ ] **Step 4: Run** the same command — Expected: PASS.
- [ ] **Step 5: Commit** `test(setup): add secret scrub and egress guard module`.

### Task 2: Wire the guard into the suite and remove every egress

**Files:**
- Modify: `src/__test-stubs__/vitest-setup.ts` (top of file, before any other env logic)
- Modify: `src/orchestrator/__tests__/council-oauth-init.test.ts` (seed fake keys for the providers a panel needs; fetch is already mocked)
- Modify: `src/orchestrator/__tests__/message-processor.test.ts`, `src/product-loop/__tests__/sprint-runner-abort-ownership.test.ts` (stop real model calls to `api.deepseek.com` — mock at the boundary the guard's stack names)
- Modify: `src/tools/empty-catch-scan.test.ts`, `src/tools/registry-native-git-guards.test.ts` (stop LSP auto-install reaching `registry.npmjs.org` — `src/lsp/npm-cache.ts:114`; `settings.autoInstall` gates it at `src/lsp/builtins.ts:417`)

**Interfaces:**
- Consumes: Task 1 exports.
- Produces: suite-wide behaviour only.

- [ ] **Step 1: Wire** in `vitest-setup.ts`: call `scrubAmbientSecrets(process.env)` and `installEgressGuard({ currentTest })` where `currentTest` reads `expect.getState()` (`testPath :: currentTestName`); register a global `afterEach` that calls `takeBlocked()` and throws `[test-isolation] <n> blocked egress attempt(s): <host:port list>` plus the first stack, when non-empty. If the scrub deleted anything, `console.warn` the NAMES once per worker.
- [ ] **Step 2: Run** `bunx vitest run src/orchestrator/__tests__/council-oauth-init.test.ts src/orchestrator/__tests__/message-processor.test.ts src/product-loop/__tests__/sprint-runner-abort-ownership.test.ts src/tools/empty-catch-scan.test.ts src/tools/registry-native-git-guards.test.ts` — Expected: FAIL — council-oauth-init 3× (`expected 0 to be greater than 0`), the others with `[test-isolation] … blocked egress`.
- [ ] **Step 3: Fix the five files** so each passes with zero blocked attempts and without relying on any ambient key.
- [ ] **Step 4: Run** the Step 2 command — Expected: PASS. Then the FULL suite `bunx vitest run` — Expected: 0 failed; any other test that fails with `[test-isolation]` is fixed the same way in this task.
- [ ] **Step 5: Commit** (one commit per logical fix is fine) e.g. `test(setup): scrub ambient keys and fail tests that reach the network`.

### Task 3: Windows `worker-approval` EPERM

**Files:**
- Investigate: `src/orchestrator/__tests__/worker-approval.test.ts:290-330` (scenarios `changed-deadline`, `terminal`), `src/orchestrator/delegations.ts` (`writeDelegationRecord`, `requestWorkerApproval`, `decideWorkerApproval`), `src/utils/file-lock.ts`.

**Evidence to start from:** CI run on 4db9a293, windows only: `Error: Approval request was not queued` (`worker-approval.test.ts:52`) and unhandled `AssertionError: expected [Function] to throw error matching /permission_required/ but got 'EPERM: operation not permitted, renam…'` (`:316`). The `changed-deadline` branch writes the record with `writeDelegationRecord` WITHOUT `withFileLock` while the worker side may be renaming the same file.

- [ ] **Step 1: Reproduce** on this Windows machine: loop the two scenarios (e.g. `--repeat` / a stress loop with concurrent renames) until EPERM appears, or prove the race with an instrumented trace. Record the command and the count in the task report.
- [ ] **Step 2: Decide** test race vs product race from the reproduction. A product race (two unlocked writers of one delegation record) is fixed in `delegations.ts`; a test race is fixed in the test. Write the failing test first if it is a product fix.
- [ ] **Step 3: Run** the reproduction again — Expected: 0 EPERM in the same number of iterations; `bunx vitest run src/orchestrator/__tests__/worker-approval.test.ts` PASS.
- [ ] **Step 4: Commit** `fix(<scope>): <what> (windows EPERM on delegation rename)`.

### Task 4: Bun-native tests green and in CI

**Files:**
- Modify: `src/ee/__tests__/export-transcripts.test.ts:110-135`, `src/storage/__tests__/transcript-fts.test.ts:25-45` — set `MUONROI_CLI_HOME` to the per-test temp dir alongside `HOME`/`USERPROFILE`, restore after.
- Modify: `package.json` — add script `"test:bun": "bun test src/ee/__tests__/export-transcripts.test.ts src/storage/__tests__/transcript-fts.test.ts"`.
- Modify: `.github/workflows/ci-matrix.yml` — after the `Test` step add step `name: Test (Bun-native)` / `run: bun run test:bun`.
- Modify: `vitest.config.ts` exclude comments — point both at `bun run test:bun`.

- [ ] **Step 1: Run** `bun run test:bun` after adding the script — Expected: FAIL 8 (UNIQUE `workspaces.scope_key`, `Expected: 0 Received: 14`, `Final query text`).
- [ ] **Step 2: Fix** the two `beforeEach`/`afterEach` pairs.
- [ ] **Step 3: Run** `bun run test:bun` — Expected: 10 pass / 0 fail; run it twice in a row (no state carried between runs).
- [ ] **Step 4: Commit** `test(storage): isolate bun-native db tests and run them in ci`.

### Task 5: Harness retry guard

**Files:**
- Create: `tests/harness/retry-guard.ts`
- Modify: `tests/harness/helpers.ts:60-176` (`spawnHarness`: record spawn owner; guard `sendKey`, `sendType`, `pressBurst`)
- Test: `tests/harness/retry-guard.spec.ts`

**Interfaces:**
- Produces:
  - `type SpawnOwner = { test: object | undefined; attempt: number }`
  - `captureSpawnOwner(): SpawnOwner` — `getCurrentTest()` from `vitest/suite` (undefined inside `beforeAll`; the running test inside `beforeEach`/test body) and its `result?.retryCount ?? 0`.
  - `assertRetrySafe(owner: SpawnOwner, current: { test: object | undefined; retryCount: number }): void` — throws the exact Global-Constraints message when `current.retryCount > 0` and NOT (`owner.test === current.test` and `owner.attempt === current.retryCount`).

- [ ] **Step 1: Write the failing tests** in `retry-guard.spec.ts`:
  - unit: owner `{test: undefined, attempt: 0}` + current `{test: T, retryCount: 0}` → no throw; same owner + `retryCount: 1` → throws the exact message; owner `{test: T, attempt: 1}` + current `{test: T, retryCount: 1}` → no throw; owner `{test: T, attempt: 0}` + current `{test: T, retryCount: 1}` → throws.
  - e2e: `describe("retry guard", { retry: 1 }, …)` spawning ONE child in `beforeAll`; the test throws deliberately on attempt 0 (`task.result.retryCount === 0`) before typing; on attempt 1 it asserts `() => ctx.driver.type("x")` throws the exact message. The test passes on attempt 1.
- [ ] **Step 2: Run** `bunx vitest -c vitest.harness.config.ts run tests/harness/retry-guard.spec.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `retry-guard.ts` and call `assertRetrySafe(owner, current())` at the top of the three write paths in `spawnHarness`.
- [ ] **Step 4: Run** Step 2 command — Expected: PASS. Then the full harness suite `bunx vitest -c vitest.harness.config.ts run tests/harness/` — Expected: 0 failed. Any spec failing with the guard message is converted to per-test spawn or `{ retry: 0 }` (with the one-line reason comment used in `smooth-streaming.spec.ts:88`) in this task.
- [ ] **Step 5: Commit** `test(harness): refuse retries that reuse a shared child`.
