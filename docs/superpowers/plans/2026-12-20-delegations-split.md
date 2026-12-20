# delegations.ts split by responsibility — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** every module has ONE job. Split `src/orchestrator/delegations.ts` (DL, 2972 lines at develop
ea88e309) into one module per responsibility, leaving DL as the re-export surface plus a slim
`DelegationManager` (constructor, approval-controller digest, registry privates, one-line delegates).

**Architecture:** the agent phase-2 host method (`2026-12-19-agent-phase2.md`): moved manager methods
become module functions taking a *host* — an object literal of late-bound arrow closures built once in
the constructor (`jobPaths: () => this.jobPaths()`, `approvalDigest: () => this.approvalControllerDigest`).
The host never spreads `this` and never captures a value or a bound method, so prototype and instance
spies (`vi.spyOn(manager, "jobPaths")`, `DelegationManager.prototype.list`, `…acknowledgeProcessed`,
`…startTask`) keep intercepting every internal call. Free functions move verbatim into leaf modules.

**Tech Stack:** Bun, TypeScript, vitest 4.1.5, `@vitest/coverage-v8`.

## Module charters (one job each)

| Module | Job |
|---|---|
| `delegations.ts` | Re-export surface + `DelegationManager`: constructor, approval-controller digest, the job registry (jobPaths, jobPath, getById, canAccess, runningWriters, reconcile), the host, one-line delegates. |
| `delegation-store.ts` | Job record schema + atomic record I/O + storage dir + id allocation (`StoredDelegation`, `loadDelegation`, `writeRecord`, `getProjectId`, …). |
| `delegation-result-render.ts` | The terminal `.md` artifact and its version proof (renderOutput, resultVersion, verifyResultVersion, title/summary, council notices). |
| `delegation-artifacts.ts` | Durable per-tool-call evidence: capture, manifest verification, bounded reads, review-artifact access, coverage of a target. |
| `delegation-terminal.ts` | Terminal transitions of a job record: complete, fail (+ unsupported-model memory), progress, council trace, failure classification. |
| `delegation-views.ts` | What main is shown of a saved result: inline/paging, model view, completion notice, `DelegationRun`. |
| `delegation-delivery.ts` | Delivery/ACK bookkeeping: full-delivery map, stale-delivery sweep, `acknowledgeProcessed`. |
| `delegation-process.ts` | Worker process liveness + termination (`kill`, `isProcessAlive`). |
| `delegation-dispatch.ts` | Spawning a worker: validation, record persist (write-dispatch lock), child spawn, PID handoff. |
| `delegation-plan-review.ts` | Native plan-review dispatch + the completed-review read (`startPlanReview`, `readPlanReview`). |
| `delegation-plan-revalidation-dispatch.ts` | Independent plan revalidation dispatch (model choice, attempt budget, prompt). |
| `delegation-acceptance.ts` | Accepting a reviewed result + checking an acceptance is still current. |
| `delegation-owner-reads.ts` | Owner reads: `readResult`, `waitResult`, `readToolArtifact`, `consumeNotifications`. |
| `delegation-owner-messaging.ts` | Owner → worker messages (`sendMessage`). |
| `delegation-owner-approvals.ts` | Owner worker-approval endpoints (`setPermissionMode`, `pollApprovals`, `decideApproval`). |
| `delegation-queries.ts` | Read-only owner queries (`ownedJobTitle`, `list`, `verifyWorkerEvidence`, `writtenPaths`, `ledgerSnapshot`). |
| `delegation-host.ts` | The `DelegationHost` contract the moved code calls the manager back through (types only; added, see deviations). |

## Global Constraints

- Goldens first: text goldens (G10, byte-exact) in commit 1, lifecycle goldens for confirmed gaps in
  commit 2; ≥1 mutation check per test commit; goldens never edited afterwards.
- New modules never import `./delegations.js`. DL keeps every current export name (incl.
  `writeDelegationRecord`) and `DelegationManager` with its `approvalControllerDigest` field.
- Moved manager code calls manager methods through `host.<m>(…)`, never a module function directly
  where the original called `this.<m>(…)`. `host.approvalDigest()` is a live read (pollApprovals
  re-checks it inside the job lock). `getOwnerId` is never cached across an await.
- Side-effect order kept: consumeNotifications persistDelivery → write → trackDelivered →
  noteFullDelivery; spawnWorker persist (write-dispatch lock) → spawn → error listener → PID lock;
  failDelegation records an unsupported model outside the job lock.
- Lock re-entrancy kept: acceptanceIsCurrent takes no locks (runs inside readResult's lock); accept
  nests the two job locks in sorted order.
- Dispatch/process modules import the identical `"child_process"` specifier (tests mock it by name).
- `getProjectId` byte-identical (resume-delegation-ledger, session-cost-resume re-derive it).
- Moves verbatim except the declared substitutions; per commit report moved vs non-moved lines with
  `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`.
- New files: 0 silent catches, 0 hardcoded model/provider ids; one-job header per module; functions
  ≤300 lines; `lint:reachability --rev HEAD` after each commit.
- Product bugs found are recorded below, never fixed in this branch.

## Declared substitutions (the only non-moved lines)

1. Module headers, imports, exports, function signatures (`host`/`state` parameters), returns.
2. `this.<method>(` → `host.<method>(`; `this.approvalControllerDigest` → `host.approvalDigest()`.
3. Delivery fields → `state.<field>` (commit 8, in place, then moved in commit 9).
4. Call sites in DL: one-line delegates `return moved(this.host, …)`.
5. Import repoints: delegation-mailbox, worker-approval, worker-write-authorization (runtime) and
   council-report, plan-revalidation (type-only) import from `./delegation-store.js`.

## Coverage at ea88e309 (step 0)

`MUONROI_TEST_WORKERS=2 bunx vitest run src/orchestrator src/council/__tests__/tool-result-evidence.test.ts
src/providers/__tests__/subscription-http.test.ts src/__test-stubs__/__tests__/home-pin-direct-homedir.test.ts
tests/arch --coverage.enabled --coverage.include=src/orchestrator/delegations.ts`: 262 files / 2621 tests
passed (1 expected fail); DL statements 91.31% (1041/1140), branches 88.63% (1061/1197), functions 96.08%
(172/179), lines 93.16% (954/1024).

Uncovered statements (DL lines at ea88e309): 325, 378, 389-390, 435-445, **461-473 (all of
setPermissionMode)**, 551, 566, 569, 627-629, 654-656, 679, 687-689, 700, 736, 767-769, 835-845, 863,
953-957, 995, 1149-1152 (spawn error listener), 1186, 1230-1237, 1305-1309, 1347, 1363, 1417, 1480-1483,
1500, 1513, 1518, 1523, 1553, 1603, 1628, 1634-1636, 1708-1712, 1723-1733, 1813, 1831-1832, 1857, 1905,
1916, 1957, 1981-1985, 1991-2002, 2027, 2037-2038, 2091, 2138, 2149, 2174-2184, 2221, 2238, 2405-2409,
2419-2423, 2439-2440, 2467, 2490, 2504, 2549, 2714, 2825, 2956.

Gap hypotheses vs the measurement:

| Gap | Hypothesis | Measured | Golden |
|---|---|---|---|
| G1 | cross-scope jobPaths/jobPath | migration path covered; ambiguous-id throw (1857) and readdir failure (1831) not | lifecycle G1 |
| G2 | kill no-PID + "remained alive" | confirmed: 1708-1712, 1723-1733 (also the wait loop and the termination-error path) | lifecycle G2 (4 tests) |
| G3 | saveDelegationToolResult limits | confirmed: 2174, 2181-2184 | lifecycle G3 |
| G4 | accept refusal ladder | **partly wrong**: review_binding_mismatch, evidence_required, already-accepted ARE covered; artifactError (1603), review_snapshot_required (1628), review_verdict_required (1634-1636) are not | lifecycle G4 (3 tests) |
| G5 | revalidation messages | "Inputs are unchanged" (687-689) and "Provider rejected…" (767-769) confirmed; "Existing independent…" (709-713, 752-756) IS covered | revalidation G5 (2 tests) |
| G6 | readToolArtifact report: guards | running (1500), page bounds (1513), owner/version race (1518), offset past end (1523) not covered; version mismatch covered | lifecycle G6 (running, bounds, foreign; the 1518 race and 1523 are left) |
| G7 | waitResult abort | confirmed: 1305-1306 and the missing-job return 1309 | lifecycle G7 |
| G8 | readReviewArtifact binding refusal | **wrong**: the binding refusals (2076, 2088) are covered; only 2091 (ordinary review of a target without a manifest) is not | lifecycle G8 |
| G9 | spawn argv + MUONROI_BACKGROUND_* env | lines run, but no test asserts the env keys / batch flag / detached options; the child error listener (1149-1152) never ran | lifecycle G9 (2 tests) |
| G10 | byte-exact text goldens | no byte-exact pin existed | text goldens (7 tests, 20 inline snapshots) |

Not in the hypothesis list but uncovered and now pinned: setPermissionMode (0 of 13 statements),
loadDelegation's missing-job error (1957).

Mutation checks (each fails ≥1 golden, source restored after): text goldens M1 renderOutput prompt
label (6 failed), M2 notice closing line (6), M3 readResult handling block (5), M4 toDelegationRun
deliveryStatus (3), M5 resultVersion hash input (7); lifecycle/revalidation L1 ambiguous text (1), L2
no-PID text (1), L3 AUTH_MODE env key dropped (2), L4 setPermissionMode council skip (1), L5 "Inputs are
unchanged" text (1), L6 waitResult abort text (1), L7 1000-capture limit (1).

## Tasks

- [x] 0 plan (this file) + coverage.
- [x] 1 text goldens (G10) + mutations.
- [x] 2 lifecycle goldens for the confirmed gaps + mutations.
- [x] 3 delegation-store.ts (+ import repoints; DL↔mailbox / DL↔approval runtime cycles gone).
- [x] 4 delegation-result-render.ts.
- [x] 5 delegation-artifacts.ts.
- [x] 6 delegation-terminal.ts.
- [x] 7 delegation-views.ts [checkpoint: full vitest + harness subset].
- [x] 8 in place: DeliveryState (`this.x` → `this.delivery.x`), no moves.
- [x] 9 delegation-delivery.ts (+ delegation-host.ts, acknowledge).
- [x] 10 delegation-process.ts.
- [x] 11 delegation-dispatch.ts [checkpoint].
- [x] 12 delegation-plan-review.ts.
- [x] 13 delegation-plan-revalidation-dispatch.ts.
- [x] 14 delegation-acceptance.ts.
- [x] 15 delegation-owner-reads.ts [checkpoint].
- [x] 16 delegation-owner-messaging.ts.
- [x] 17 delegation-owner-approvals.ts.
- [x] 18 delegation-queries.ts (+ the misplaced ledgerSnapshot JSDoc).
- [x] 19 cleanup (DL header, REPO_DEEP_MAP, process-tree.ts comment, misplaced ledgerSnapshot JSDoc,
  plan result) + `bun run test:bun` [checkpoint].

Gate per commit: `bunx tsc --noEmit`; `MUONROI_TEST_WORKERS=2 bunx vitest run src/orchestrator
src/council/__tests__/tool-result-evidence.test.ts src/providers/__tests__/subscription-http.test.ts
src/__test-stubs__/__tests__/home-pin-direct-homedir.test.ts tests/arch`; `lint:silent-catch`;
`lint:hardcoded-ids`; `lint:reachability --rev HEAD`. Checkpoints 7/11/15/19: full `bunx vitest run` +
harness (MUONROI_HARNESS_WORKERS=1, MUONROI_HARNESS_RETRY=0) auto-ack-delivery,
inline-completion-delivery, native-delegation-guards, worker-rail, worker-recovery-tui,
worker-grounding-tui, council-flow, council-plan-gate, plan-review-convergence,
session-rotation-delegation.

## Possible bugs (from the design read; status below)

Recorded, not fixed on this branch. The goldens that reproduce B1, B2 and B4 pin the CURRENT behaviour
and name the bug, so a fix flips them deliberately.

- **B1 reproduced** (`delegations-lifecycle-golden.test.ts` "B1 (current behaviour)"):
  setPermissionMode (DL:458-474) has no per-job guard, unlike pollApprovals (DL:486-508). A lock held by
  a live pid on job `a-wedged` makes the whole call reject with `withFileLock: timed out` after the
  10 s default (file-lock.ts:62), and `b-next` keeps its old mode. orchestrator.ts:331 has already set
  the agent's mode by then; ui/slash/permissions.ts:20-21 (settings save, status bar) never runs.
- **B2 reproduced** ("B2 stale-delivery hydration"): hydrateStaleCandidates publishes the empty set
  (DL:357) before `await this.jobPaths()`; one failed scan leaves it empty for the manager's life. Measured:
  five completed turns ACK nothing and `deliveredTurnsSeen` stays unset, while the control case ACKs on
  turn 3; only a new manager (next process) sweeps again.
- **B3 not reproduced** (POSIX only): kill sends SIGTERM to the worker pid, not its group (DL:1723);
  process-tree.ts:21-23 says DL carries that pattern; the worker's handler only exits (index.ts:76-80).
  Needs a POSIX run with a worker that has live tool children; this Windows host takes the taskkill /T
  path (DL:1718), which kills the tree.
- **B4 reproduced** (`delegations-revalidation-golden.test.ts` "B4 probe"): startPlanRevalidation
  writes PLAN.md, sets `Plan Verified`=no and advances to phase `plan` (DL:722-725) before the attempt
  checks (DL:732-770). Measured with STATE.md at `Plan Verified | yes` / `Phase | execute`: a request
  refused `plan_revalidation_exhausted` leaves `Plan Verified | no` / `Phase | plan`. The `yes` / `execute`
  precondition was written by hand; whether a live flow reaches it with an exhausted verifier pending for
  the same inputs was not measured.

## Result (executed 2026-12-20)

delegations.ts 2972 → 416 lines (re-export surface + registry + host + delegates). Moved vs non-moved
+/- lines per commit (`git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`,
production `src/**/*.ts`). Non-moved lines are the declared substitutions: headers, imports, re-exports,
`export` keywords, signatures (`host` / `state` parameters), the host object + one-line delegates, and
every body line where `this.m(` became `host.m(` (git counts a substituted line as non-moved).

| # | sha | module | moved | non-moved |
|---|---|---|---|---|
| 3 | 80cd12e7 | delegation-store.ts (+ 5 import repoints) | +249 -249 | +50 -23 |
| 4 | f3540721 | delegation-result-render.ts | +148 -148 | +35 -17 |
| 5 | db08d6e7 | delegation-artifacts.ts | +245 -245 | +27 -5 |
| 6 | fb3aebbd | delegation-terminal.ts | +223 -223 | +42 -12 |
| 7 | 0ee6d8da | delegation-views.ts | +243 -243 | +52 -12 |
| 8 | 77aec113 | DeliveryState in place | +13 -13 | +27 -14 |
| 9 | e6f54ae7 | delegation-delivery.ts + delegation-host.ts | +148 -148 | +135 -42 |
| 10 | effee84d | delegation-process.ts | +74 -75 | +31 -8 |
| 11 | 13a7a208 | delegation-dispatch.ts | +240 -240 | +68 -20 |
| 12 | bce1f579 | delegation-plan-review.ts | +133 -131 | +99 -43 |
| 13 | e3c1cd52 | delegation-plan-revalidation-dispatch.ts | +244 -244 | +70 -36 |
| 14 | 10c13d3b | delegation-acceptance.ts | +137 -137 | +38 -20 |
| 15 | 2c8b3ffe | delegation-owner-reads.ts | +219 -219 | +112 -37 |
| 16 | 69dfbde3 | delegation-owner-messaging.ts | +55 -55 | +31 -7 |
| 17 | beee5da4 | delegation-owner-approvals.ts | +44 -44 | +46 -22 |
| 18 | 0aac11cc | delegation-queries.ts | +92 -92 | +50 -16 |

Verbatim proof for every host-style move (commits 9-18): each module's lines, reverse-substituted
(`host.m(` → `this.m(`, `host.approvalDigest()` → `this.approvalControllerDigest`, `state.x` →
`this.delivery.x`), were matched against the parent commit's delegations.ts. The only unmatched lines are
headers, imports and signatures, plus: two type-only `!` (dispatch `digest: host.approvalDigest()!`,
decideApproval's digest argument — a call result is not narrowed the way the field read was; argument
order and the live read are unchanged), and three biome reflows where the 1-char-shorter `host.` let two
lines join (revalidationHasNoVerdict, readResult's canAccess refusal, consumeNotifications' guard).

Deviations from the design, each for a reason:
- `delegation-host.ts` (types only) is a 16th module: the host contract cannot live in delegations.ts
  (new modules never import it) and is not the store's job.
- Commit 8 routed only DeliveryState; the host object landed in commit 9 with its first user, so no
  commit added an unused private member. The host grows per commit with the members its moved code calls.
- `acknowledge` (DL:1551-1576, in no design module) moved with the delivery/ACK bookkeeping (commit 9).
- The misplaced ledgerSnapshot JSDoc moved in commit 18 (with the code) instead of commit 19.
- Module functions keep the method names (`kill`, `readResult`, …); delegations.ts imports each module
  as a namespace (`Delivery`, `WorkerProcess`, `Dispatch`, `PlanReview`, `PlanRevalidation`,
  `Acceptance`, `OwnerReads`, `OwnerMessaging`, `OwnerApprovals`, `Queries`) so a delegate never
  shadows its target.
- start / startTask / startCouncil, setApprovalController, councilBriefRunOptions and the registry
  privates stay in delegations.ts (design: DL keeps them).

Final sizes (lines): delegations 416, owner-reads 301, dispatch 291, plan-revalidation-dispatch 291,
store 272, views 272, artifacts 265, terminal 251, delivery 231, plan-review 196, result-render 170,
acceptance 167, queries 126, process 95, owner-messaging 81, owner-approvals 78, host 56. Largest
functions: spawnWorker 223, startPlanRevalidation 200, accept 103, readPlanReview 103, readResult 92.

Baselines: silent-catch 485 at every commit (no catch added or lost; every new module 0); hardcoded-ids
OK at every commit; reachability clean at every commit; biome clean on every new module.

Verification: per move commit tsc 0 + scoped vitest 265 files / 2651 tests (1 expected fail);
checkpoints 7, 11, 15: full vitest 1284 files passed / 7 skipped, 12520 tests passed, 1 expected fail
(1282 s, 1181 s, 1151 s) + harness subset 10 files / 16 tests. Final (commit 19 tree): tsc 0; full `bunx vitest run`
(MUONROI_TEST_WORKERS=2, 1177 s) 1284 files passed / 7 skipped, 12520 tests passed, 1 expected fail,
19 skipped, 2 todo; `bun run test:bun` 15 pass / 0 fail (3 files); full harness
(MUONROI_HARNESS_WORKERS=1, MUONROI_HARNESS_RETRY=0, 835 s, includes the 10-spec subset) 100 files
passed / 3 skipped, 349 tests passed, 16 skipped, 3 todo.

**Status: complete** — all 20 steps (0-19) committed; nothing pushed.
