# StreamRunner.setup split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Split `StreamRunner.setup` (SR:219-900 at develop 87ab4bf0, 682 lines) by responsibility, so
every module has ONE job, leaving `setup` as a short driver that keeps today's call order.

**Architecture:** `setup` stays a public method with the same signature (tests overwrite or spy it
on the instance: stream-runner-worker-recovery.test.ts, stream-runner-failure-loop.test.ts,
stream-runner.test.ts). Each phase moves verbatim into a worker-setup-* / worker-* module that
never imports stream-runner.ts; setup calls them in the same order, destructuring what they return
into today's local names so the code left in setup reads unchanged. Collaborators stay plain
named imports from the same module specifiers, with the same option-object keys (tests spy on
the namespaces: settings.loadMcpServers, mcpPool.acquireMcpTools, approvals.requestWorkerApproval,
registry.createBuiltinTools reading its arguments).

**Tech Stack:** Bun, TypeScript, AI SDK v6, vitest 4.1.5, coverage-v8.

## Sections of setup (SR line numbers at 87ab4bf0; re-locate by name after each move)

| # | SR lines | What |
|---|---|---|
| S1 | 224-234 | workerMcpGrantError, workerCommandCapabilityError (resolveGateCatalog) short-circuits |
| S2 | 235-247 | permissionMode, `approve` closure (requestWorkerApproval) |
| S3 | 248-285 | agent-kind flags, loadValidSubAgents, findCustomSubagent, unknown-agent short-circuit |
| S4 | 287-337 | childMode, verify sandbox overrides, childCwd, WorkerWriteScope (short-circuit), prepareVerifySandbox (bootstrap approval), child BashTool |
| S5 | 339-353 | childModelId |
| S6 | 358-370 | TaskContext, evidence sinks (artifactFailure, fullBashArtifacts, gateObservations, reviewEvidence, manifest) |
| S7 | 371-434 | captureTools: durable tool-evidence persistence (2 try/catch; rethrow) |
| S8 | 435-482 | createBuiltinTools with retainWorkerBashOutput + workerMessage closures, `getToolSet: () => childTools` |
| S9 | 483-529 | originalNativeObjects; review retrieve_tool_result override (await readReviewArtifact) |
| S10 | 530-544 | captureTools(native); explore shell mutation gate (patches execute in place) |
| S11 | 545-570 | wrapper layering cap → dedup → read budget → repeat refusal |
| S12 | 571-588 | initialDetail, lastActivity, childTools filter, closeMcp, routed status (statusBarStore.setState) |
| S13 | 589-619 | resolveModelRuntime, taskCaps, computer short-circuit |
| S14 | 620-671 | buildChildSystem closure |
| S15 | 673 | onActivity(initialDetail) |
| S16 | 675-720 | MCP merge (await acquireMcpTools; throws required_capability_unavailable) |
| S17 | 722-809 | scoped filter + review path-scope wrappers (2 try/catch) |
| S18 | 810-829 | drop ask_user, capability-empty, gateWorkerTools (loadDelegation), WorkerEvidence.wrap, wrapWorkerToolBudget |
| S19 | 831-853 | childPrompt, vision throw, childMessages |
| S20 | 855-873 | maxSteps, childProviderOptions |
| S21 | 875-899 | return (childSystem gets the tool-grant tail) |

## Confirmed coverage (87ab4bf0, before the goldens)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/orchestrator --coverage.enabled
--coverage.include=src/orchestrator/stream-runner.ts`: 270 files / 2753 tests passed (1 expected
fail) and 1 unhandled error (see Findings). stream-runner.ts: statements 311/366, branches 339/432.
setup alone (SR:219-900): statements 196/237, branches 247/302.

| Section | Uncovered stmts at base (SR line) | Pinned by golden |
|---|---|---|
| S1 | 229, 234 (command-capability refusal) | "refuses a scoped run directive no gate serves" |
| S4 | 300-301 (write scope refused), 323, 327-328 (bootstrap approval) | "refuses an unbindable write scope", verify bootstrap x2 |
| S7 | 376, 387-394, 402-403, 408, 422-427 (persistence + tool failure) | durable job tools x3 (376 stays: tool without execute) |
| S8 | 438 (oversized bash output), 450-451 (currentWriteScope, onGateViolation), 471-475 (worker_message refused) | worker_message golden (438/450/451 stay) |
| S13 | 606 (computer short-circuit) | "short-circuits a computer worker" |
| S16 | 690 (OAuth opener), 717-718 (MCP unavailable activity) | MCP merge x2 (690 stays) |
| S17 | 728, 745-749, 782-789 (review wrappers, verification_run parse) | review golden (782-789 stay) |
| S18 | 811 (capability-empty), 818 (worker is terminal) | "/ideal + capability-less", "terminal job" |
| S19 | 842 (vision throw) | "vision worker throws" |

Gaps named by the design and where they are pinned: computer short-circuit, vision throw, "Prepared
verify recipe JSON", durable-evidence failure (artifactFailure set; the "Durable tool evidence
failed" result string is in runUnbilled, not setup), worker_message_refused, "worker is terminal",
"MCP unavailable" activity, "File-scoped execution" tail, verification_bootstrap, initialDetail
strings (explore, verify, general, computer short-circuit path). After the goldens, setup over
base ∪ goldens: statements 222/237, branches 270/302. Still uncovered: a tool without `execute`
(376), oversized bash output (438), the currentWriteScope / onGateViolation closures (450-451),
the OAuth opener (690), a review tool without execute (728), the review verification_run output
parse (782-789).

## Golden record (worker-setup-golden.ts)

`runSetupGolden` runs ONE real `setup()` (real createBuiltinTools, BashTool, wrappers, gates,
runtime resolution, delegation store) in a temp workspace and records: the outcome (prepared /
short-circuit result / `throw:`), for a prepared call the sorted and ordered tool names, the
scrubbed childSystem (length, sha, head, the grant tail verbatim), childMessages, maxSteps,
initialDetail/lastActivity, providerOptions and the prepared flags; the `trace` of every
collaborator call in order (pass-through namespace spies: admission guards, loadValidSubAgents,
prepareVerifySandbox, createBuiltinTools option keys, every wrapper with its tool names,
resolveModelRuntime, MCP, gates, approvals, mailbox, prompt builders); onActivity details;
statusBarStore.setState calls; logger keys; saveDelegationToolResult order; and the scenario's
post-setup tool executions (`probe`). The base prompt is a marker of buildSubagentPrompt's
arguments and the [ENV] shell line a constant (both platform-dependent; not setup's job). Temp
paths, workspace hashes, UUIDs, digests and times are scrubbed; path separators are normalized.

22 scenarios (worker-setup-golden.test.ts). Mutation check: swapping the dedup and read-budget
wrappers (S11) turns 17/22 red. These records never change after commit 2.

## Charters (one job each; ≤300-line functions; never import stream-runner.ts; 0 silent catches)

| Module | Job | From |
|---|---|---|
| worker-setup-admission.ts | Decide whether a worker request may start and what kind of worker it is (grant/capability/unknown-agent refusals, agent kind, child mode, initial activity text). | S1, S3, childMode, initialDetail |
| worker-setup-workspace.ts | Prepare the worker's workspace: approval channel, cwd, write scope, verify sandbox, child shell. | S2, S4 |
| worker-setup-runtime.ts | Choose the worker's model and runtime: model id, routed status, runtime + capabilities (computer refusal), step limit and provider options. | S5, routed status, S13, S20 |
| worker-tool-capture.ts | Persist what a durable job's tools did (task context, evidence sinks, captureTools, retained bash output). | S6, S7 |
| worker-review-tools.ts | Bind a review worker's tools to its review target (artifact manifest + retrieve override, workspace-path evidence wrappers). | S9, review half of S17 |
| worker-mcp-grant.ts | Merge the granted MCP tools into the worker's tool set under the same budget. | S16 |
| worker-toolset.ts | Build and wrap the worker's native tool set (builtins, explore shell gate, wrapper layering, execution filter, scoped filter, approval gate, evidence, budget). | S8, S10, S11, filter, scoped filter, S18 |
| worker-system-prompt.ts | Write the worker's system prompt and first message (tier steering, grant tail, verify/review prompt, vision refusal). | S14, S19, S21 tail |

`setup` keeps: the order of phase calls, the early returns of short-circuits, the destructuring
into today's local names, the `let childTools` / `lastActivity` / `closeMcp` it owns, onActivity
(S15) and the return literal.

## Global Constraints

- Move commits are verbatim except the declared substitutions: `this.deps → deps`, function
  wrappers, parameter destructuring, `return { kind: "short-circuit", ... }` from a helper whose
  caller returns it, `childTools` read through a getter passed in (`getToolSet: () => childTools`
  stays a lazy read of setup's final `let childTools`), and import/export lines. Prove with
  `git diff --cached --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`;
  record moved vs non-moved non-blank +/- lines per commit.
- `originalNativeObjects` is built from the native tool objects BEFORE captureTools clones them
  (worker-messaging-runtime.test.ts identity pin).
- The goldens + stream-runner* + worker-* + subagent-* + independent-review + worker-write-scope +
  async-flow-plan-review + ideal-no-limits specs (MUONROI_TEST_WORKERS=2) and `bunx tsc --noEmit`
  per commit; `bun run lint:silent-catch` (478, never rises); `bun run lint:reachability --rev
  HEAD` after each commit. Full `bunx vitest run` at commit 6 and the end; harness
  (MUONROI_HARNESS_WORKERS=1, MUONROI_HARNESS_RETRY=0) cost-leak-f1(-tui), cost-leak-c3,
  cost-leak-b3(-tui), worker-recovery-tui, worker-rail, worker-grounding-tui, flow-hard-gate,
  native-delegation-guards at commit 9 and the end; `bun run test:bun` at the end.
- Do not edit src/product-loop, tool-engine-*.ts, compaction-runner.ts (parallel splits).

## Bugs (recorded, NOT fixed in this refactor)

- MCP never released on a setup throw: closeMcp is set (SR:693) before the
  required_capability_unavailable throw (SR:701-704), and setup runs outside run's try (SR:1129),
  so the bundle is not closed. No effect today: client-pool.ts close() is a no-op.
- Stale comment SR:1131-1133: the computer short-circuit runs at SR:605, BEFORE the MCP merge
  (SR:675), so `SetupShortCircuit.closeMcp` (SR:188) is never set.
- Vision throws late (SR:841): after the routed status (SR:587), the child BashTool (SR:330),
  onActivity (SR:673) and the MCP acquire (SR:684). Golden "vision worker throws" pins it.
- Wrong comment SR:844 ("signal is intentionally unused on this branch"): signal is used at
  SR:323, 464 and 823.

## Tasks

- [x] 1 docs: this plan + confirmed coverage.
- [x] 2 test: worker-setup-golden.ts helper + 22 setup goldens; mutation (wrapper swap) → red.
- [x] 3 worker-setup-admission.ts (S1, S3, childMode, initialDetail).
- [x] 4 worker-setup-workspace.ts (S2, S4).
- [x] 5 worker-setup-runtime.ts (S5, routed status, S13, S20).
- [x] 6 worker-tool-capture.ts (S6, S7, retainWorkerBashOutput). Full suites.
- [x] 7 worker-review-tools.ts (S9, review half of S17).
- [x] 8 worker-mcp-grant.ts (S16).
- [x] 9 worker-toolset.ts (S8, S10, S11, filters, S18). Harness subset.
- [x] 10 worker-system-prompt.ts (S14, S19, S21 tail).
- [x] 11 docs: SR header, REPO_DEEP_MAP, this plan's Status. Full suites + harness subset.

## Status (2026-12-20: tasks 1-11 done on `refactor/stream-runner-setup-split`, base 87ab4bf0)

Commits (moved / non-moved non-blank +/- lines from `git diff --cached --color-moved=dimmed-zebra
--color-moved-ws=allow-indentation-change -- src`):

| # | Commit | Moved +/- | Non-moved +/- |
|---|---|---|---|
| 1 | a37ce712 docs(plan) | — | plan |
| 2 | cf034c41 setup goldens (mutation: dedup ↔ read-budget swap → 17/22 red) | — | tests |
| 3 | ebac403a worker-setup-admission (+ SetupShortCircuit/SetupOutcome → stream-runner-types) | 68/68 | 90/17 |
| 4 | 14b7a27e worker-setup-workspace | 61/61 | 63/7 |
| 5 | 19039ab2 worker-setup-runtime | 64/64 | 65/17 |
| 6 | c43a5c70 worker-tool-capture | 78/83 | 24/5 |
| 7 | 3b161209 worker-review-tools | 133/133 | 41/6 |
| 8 | 739b1b7a worker-mcp-grant | 45/45 | 43/3 |
| 9 | 8a151647 worker-toolset | 97/97 | 127/17 |
| 10 | 08e121e0 worker-system-prompt (+ background-jobs.test.ts source pin repointed) | 87/87 | 81/3 |
| 11 | docs: SR header + setup doc, REPO_DEEP_MAP, this Status | 0/0 | 18/9 (SR comments) |

Non-moved lines are the module headers, signatures + option types, returns, setup's
destructuring/calls and import lines. Commit 6's 5 unmatched removals are the inline
`retainWorkerBashOutput: (id, output) => {` closure header/footer (now a named const, same key).

Sizes: stream-runner.ts 1323 → 728 lines; setup 682 → 128 lines. Modules (largest function):
worker-toolset 203 (createWorkerNativeTools 69), worker-review-tools 167 (bindReviewEvidenceTools 92),
worker-system-prompt 156 (createChildSystemBuilder 73), worker-setup-runtime 126
(resolveWorkerRuntime 47), worker-setup-admission 121 (resolveWorkerAgent 53),
worker-setup-workspace 116 (prepareWorkerWorkspace 69), worker-tool-capture 99
(createWorkerToolCapture 85), worker-mcp-grant 80 (mergeWorkerMcpTools 63). No module imports
stream-runner.ts; every new function ≤ 92 lines.

Deviations from the design, with reasons:
- SetupShortCircuit / SetupOutcome move to stream-runner-types.ts (re-exported from SR): the
  modules return short-circuits and may not import SR.
- The execution filter (`let childTools = filterExecutionTools(...)`) and the scoped filter stay
  in setup: both are one-line assignments of setup's own `let childTools`.
- The routed status (SR:585-588) moved together with the runtime resolution it precedes
  (resolveWorkerRuntime); the MCP guard condition stays in setup, the merge body moved.
- setup now awaits prepareWorkerWorkspace and bindReviewArtifactTool on every path (before: an
  await only for a verify sandbox / a bound review). The sole caller, runUnbilled
  (`const outcome = await this.setup(...)`, SR:725 at 08e121e0), awaits at once, so the extra
  microtask is not observable; no golden or suite changed.
- closeMcp is assigned when mergeWorkerMcpTools returns (before: just before the
  required_capability_unavailable throw). On that throw setup rethrows and nothing read it; the
  recorded leak is unchanged.

Findings (flagged, not fixed):
- The per-commit subset misses source-text pins outside src/orchestrator: background-jobs.test.ts
  reads the worker_message sentence from the file that builds the grant tail, so only the full
  suite caught commit 10. A later split should grep tests for `readFileSync(` of a moved file.
- The four design bugs above (Bugs) are still present; the goldens pin the vision throw order.
- Coverage run at 87ab4bf0 (src/orchestrator, coverage-v8, 2 workers) reported 1 unhandled error
  `ERR_INVALID_STATE` (`controller.close()` from a timer) attributed to
  worker-usage-accounting.test.ts; 3 standalone runs of that file without coverage were clean,
  and both full suites below were clean. Not root-caused (usage-tap area, not this split).
- The comment "Mirror the file-local `createTools` wrapper ..." heads the TaskContext creation
  (now in worker-tool-capture.ts), not createBuiltinTools; moved verbatim.
- worker-setup-runtime.ts uses VISION_MODEL / COMPUTER_MODEL, hardcoded model ids in prompts.ts
  (pre-existing, moved verbatim).
- Golden portability is verified on Windows only (3 identical runs); paths, separators,
  workspace hashes, UUIDs, digests and times are scrubbed, the base prompt and [ENV] shell line
  are markers. ci-matrix (ubuntu/macos) has not run on this branch (not pushed).

Baselines: silent-catch 478 = base after every commit (new modules 0); `lint:reachability --rev
HEAD` green after every commit; biome lint: stream-runner.ts 6 → 0 noExplicitAny warnings
(2 moved to worker-tool-capture.ts, 4 to worker-review-tools.ts), no other diagnostics.

Suites (MUONROI_TEST_WORKERS=2, MUONROI_HARNESS_WORKERS=1, MUONROI_HARNESS_RETRY=0):
- per commit: tsc 0 errors; goldens + stream-runner* + worker-* + subagent-* + independent-review
  + worker-write-scope + async-flow-plan-review + ideal-no-limits: 37 files / 615 tests passed.
- commit 6: `bunx vitest run` 1307 files passed / 7 skipped, 12834 tests passed (1 expected fail,
  20 skipped, 2 todo), 0 errors.
- commit 9: harness cost-leak-f1, cost-leak-f1-tui, cost-leak-c3, cost-leak-b3, cost-leak-b3-tui,
  worker-recovery-tui, worker-rail, worker-grounding-tui, flow-hard-gate, native-delegation-guards:
  9 files / 18 tests passed, 1 file skipped (cost-leak-f1-tui is `describe.skip` at base).
- end (docs tree on 08e121e0): `bunx vitest run` first run 1306 files passed, 1 failed:
  background-jobs.test.ts "tells workers blocked means kind=question" read stream-runner.ts for
  the worker_message sentence that commit 10 moved; the pin now reads worker-system-prompt.ts
  (folded into commit 10). Re-run on the final tree: tsc 0; 1307 files passed / 7 skipped,
  12834 tests passed (1 expected fail, 20 skipped, 2 todo), 0 errors. `bun run test:bun` 18 pass / 0 fail. Harness
  subset: 9 files / 18 tests passed, 1 file skipped (cost-leak-f1-tui).
