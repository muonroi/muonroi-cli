# Builtin tool registry split — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Every module has ONE job. `createBuiltinTools` (R = src/tools/registry.ts, 2577 lines at
bcec65aa) and `registerWorkspaceFlowTools` (W = src/workflow/workflow-tools.ts, 1137 lines) become an
ordered assembler each, with one builder per tool in per-responsibility modules.

**Architecture:** One builder per tool (`buildBashTool(ctx): Tool`); the ORDERED assignment list and
today's conditionals stay in the assembler, so the provider tool array (insertion order = prompt-cache
prefix) is unchanged. Shared closure state gets an owner first (`BuiltinToolContext`), then leaf
helpers move, then the bash tool, then its preflight guards (the only non-move commit), then the rest.

**Tech Stack:** Bun, TypeScript, AI SDK v6, vitest 4.1.5, coverage-v8.

## Module charters (one job each)

| Module | Job |
|---|---|
| registry.ts | Assemble the builtin tool set: build the context, register tools in the fixed order under today's conditionals, post-process (vision delete, run_gate, gate evidence, arg guards, scoped filter). |
| builtin-types.ts | The `ToolRegistryOpts` contract between hosts and the registry. |
| builtin-context.ts | Per-registry shared state (`BuiltinToolContext`: bash, mode, opts, tools, boundWriteScope, taskContext, fileTracker, gitSafetyKey). |
| builtin-output.ts | Tool-result text shaping: output cap, head/tail truncation, `ToolResult` → text. |
| builtin-shell-state.ts | Process-global bash state: repeat detector map + key, safety-approval map. |
| builtin-shell-exec.ts | Run a bash command under the git effect guard; map a safety refusal to the intercept's failure shape. |
| builtin-shell-preflight.ts | Pre-execution bash guards 4-9 (destructive op, autoCommit:false, hook bypass, staging, push gate, commit LSP gate). |
| builtin-shell-tool.ts | The `bash` tool: empty-command streak, worker refusal, approval override, preflight, background, sleep-poll, repeat reminder, recording. |
| builtin-process-tools.ts | bash_output_get, process_logs, process_stop, process_list. |
| builtin-workspace-read.ts | read_file, grep. |
| builtin-workspace-write.ts | write_file, edit_file. |
| builtin-git-commit.ts | git_commit. |
| builtin-worker-dispatch.ts | task, delegate (+ END_TURN_SCHEMA). |
| builtin-delegation-control.ts | worker_message, consult_parent_session, delegation_send/read/accept/list/kill. |
| builtin-worker-inventory.ts | worker_models, worker_capabilities. |
| builtin-ee-query.ts | ee_query (+ isToolArtifactQuery). |
| builtin-tool-evidence.ts | retrieve_tool_result. |
| builtin-session-history.ts | search_session_history. |
| builtin-turn-control.ts | compact, read_pil_context, todo_write, enter_ideal. |
| builtin-escalation.ts | convene_council (both variants), ask_user. |
| builtin-vision.ts | analyze_image, ask_vision_proxy, vision_done, list_vision_cache. |
| builtin-introspection.ts | list_mcp_servers, list_tools, describe_tool, the published live tool set. |
| builtin-gate-evidence.ts | Feed run_gate / verification_run outcomes to the push-gate ledger. |
| workflow-tools.ts | FLOW tool options type, per-cwd scoping wrapper, ordered flow assembler. |
| workflow-tools-context.ts | `FlowToolContext` (opts, cwd, depth, model, session, runTask, reviewBudget, policy) + json, workspace-mismatch check. |
| workflow-tools-review-policy.ts | Plan-review convergence/settlement/cap policy (8 helpers). |
| workflow-tools-phases.ts | flow_status, flow_discuss, flow_plan, flow_execute, flow_ship. |
| workflow-tools-plan-review.ts | flow_plan_review. |
| workflow-tools-verify.ts | flow_verify (+ verifyRunPerspectiveFn). |
| workflow-tools-diff.ts | Implementation diff for the verify council (flowStateExcludePathspecs, readImplementationDiff). |

## Confirmed coverage (bcec65aa)

Narrow run `bunx vitest run src/tools src/workflow --coverage.enabled
--coverage.include=src/tools/registry.ts --coverage.include=src/workflow/workflow-tools.ts`
(MUONROI_TEST_WORKERS=2): 90 files / 879 tests green, 177 s. registry.ts statements 498/632 (78.8%),
branches 525/722 (72.7%); workflow-tools.ts statements 298/349 (85.4%), branches 349/400 (87.3%).

Wide run (same flags, `src/tools src/workflow src/orchestrator`): 346 files / 3462 tests green
(1 expected fail, 1 skipped), 533 s. registry.ts statements 542/632 (85.8%), branches 568/722
(78.7%); workflow-tools.ts statements 319/349 (91.4%), branches 372/400 (93.0%). (The run overlapped
the one-line in-place mutation checks of commits 2-3; its statement maps total 632/349, the same
as the narrow run, so they are of the unmodified files.)

Design gaps (R/W line numbers at bcec65aa; "uncovered" = a statement on those lines never ran):

| Design gap | Lines | Uncovered stmts | Uncovered branches | Status |
|---|---|---|---|---|
| bash background path + safety block | R:994-997 | 0/3 | 1/6 | covered (registry-bash-safety-block); golden pins block-not-recorded in commit 3 |
| bash approval override (once/session) | R:855-867 | 0/9 | 3/12 | partly (registry-git-safety); goldens in commit 3 |
| bash sleep-poll refusal | R:1001-1004 | 0/3 | 0/4 | covered |
| bash worker preview/retain truncation | R:1016-1031 | 0/4 | 0/10 | covered |
| bash push-gate warning (log + footer) | R:945-949 | 1/2 | 1/2 | gap — golden in commit 3 |
| bash empty-command strikes 2-3 | R:823-839 | 2/4 | 2/4 | gap — golden in commit 3 |
| recordGateEvidence | R:286-324 | 1/21 | 4/20 | partly — goldens in commit 3 |
| vision tools execute (cwd capture) | R:2209-2238 | 2/3 | 0/0 | gap — golden in commit 3 |
| vision deletion (includeVisionTools:false) | R:2346-2348 | 0/3 | 0/2 | covered; manifest config 5 pins it |
| list_tools / describe_tool visible-set precedence | R:2460-2461 | 0/1 | 0/6 | covered; golden pins all three arms |
| worker_models paging | R:2357-2365 | 0/3 | 3/6 | partly — golden in commit 3 |
| search_session_history bare * | R:2045-2046 | 0/2 | 0/4 | covered |
| flow degradedCapResponse | W:286-299 | 0/3 | 1/2 | covered |
| flow settlement toast | W:242-267 | 2/7 | 0/2 | gap — golden in commit 3 |
| flow settledResponse (exhausted review) | W:268-281 | 2/3 | 0/0 | gap — golden in commit 3 |
| flow_status orchestrator projection | W:351-370 | 0/5 | 0/6 | covered; golden pins it |

Uncovered beyond the design list, pinned in commit 3 because a builder's parameters are the one
non-verbatim part of each move: delegation_send/read/accept/list/kill, consult_parent_session,
read_pil_context, worker_message wiring (R:1470-1471, 1576-1588, 1608, 1623-1624, 1642-1643),
process_logs/stop (R:1127-1128, 1144-1145), flow_discuss (W:381-391). Still uncovered and moved
verbatim with no wiring risk: list_mcp_servers body, list_vision_cache/vision_done bodies,
git_commit failure details, ee_query health/rehydrate fallbacks, retrieve_tool_result tier errors.

## Global Constraints

- The tool MANIFEST golden (`src/tools/__tests__/registry-manifest-golden.test.ts` +
  `registry-manifest.golden.json`: ordered keys, description, `asSchema().jsonSchema`, strict,
  toModelOutput presence; 6 builtin + 4 flow configs) lands first and NEVER changes afterwards.
- Behaviour goldens for the gaps land before the bash/preflight extraction, each test commit with
  ≥1 mutation check.
- Keep record-then-block (`recordCommandOutcome`/`recordBashRun` before `bashSafetyBlock`), the
  background branch (block, no record) and the override path (skips every gate and the block)
  exactly. Keep registration-time captures (vision `cwd`, `isUnattendedTurn()` for ask_user and
  skills, `cwd: bash.getCwd()` for native/flow, `runTaskFn`/`runDelegationFn`, captured
  `opts.x` locals). `tools` stays one object mutated in place. Wrapper order run_gate →
  recordGateEvidence → installArgGuards → scoped filter.
- No builtin-* module imports registry.ts; registry.ts imports only `registerFlowWorkflowTools`
  from workflow-tools.js (nested-council-stall.test.ts mocks the whole module).
- Moves are verbatim except the declared substitution: builder wrappers whose parameters
  destructure `ctx` (and, where the assembler's conditional narrows or captures a value, take that
  value as a parameter), import/export lines. Prove with `git diff --color-moved=dimmed-zebra
  --color-moved-ws=allow-indentation-change`; record moved vs non-moved per commit.
- Commit 8 (preflight extraction) is the only non-move; guarded by git-safety, native-git-guards,
  autocommit, effect-guard specs + harness push-test-gate.
- New modules: one-job header, functions ≤300 lines, 0 silent catches, 0 hardcoded ids (R/W have
  no baseline entries). `lint:reachability --rev HEAD` after each commit.
- Per commit: `bunx tsc --noEmit`, the goldens + the moved code's specs; full `src/tools
  src/workflow src/orchestrator` at commits 8, 15 and the end; harness subset push-test-gate,
  askcard, bash-output-get-tui, flow-hard-gate, plan-review-convergence (MUONROI_HARNESS_RETRY=0)
  at 8, 15, 18. Load: MUONROI_TEST_WORKERS=2, MUONROI_HARNESS_WORKERS=1.

## Tasks

- [x] 1 docs: this plan.
- [x] 2 test: manifest golden + fixture.
- [x] 3 test: behaviour goldens for the gaps (registry + flow).
- [x] 4 output helpers → builtin-output.ts.
- [x] 5 types + context in place (declared substitution: gitSafetyKey hoist).
- [x] 6 shell state + shell exec.
- [x] 7 bash tool → builtin-shell-tool.ts.
- [x] 8 preflight extraction (non-move).
- [x] 9 process tools.
- [x] 10 workspace read/write + git_commit.
- [x] 11 dispatch / delegation control / inventory (+ repoint the worker_message source pin in
  background-jobs.test.ts: the sentence moves in this commit, not 15).
- [x] 12 ee_query / tool evidence / session history.
- [x] 13 turn control / escalation.
- [x] 14 vision / introspection / gate evidence.
- [x] 15 registry assembler.
- [x] 16 flow context + review policy.
- [x] 17 flow_plan_review + flow_verify + diff.
- [x] 18 flow phases + workflow-tools assembler.
- [x] 19 docs pointers (PROMPT-BUDGET, REPO_DEEP_MAP).
- [x] 20 plan status (sizes, baselines).

## Status (2026-12-20: all 20 tasks done)

Shape now: `createBuiltinTools` (registry.ts) builds `BuiltinToolContext`, assigns every tool from a
`build<Name>Tool` builder in today's order under today's conditions, then vision gate → run_gate →
recordGateEvidence → installArgGuards → scoped filter. `registerWorkspaceFlowTools` (workflow-tools.ts)
builds `FlowToolContext` (+ `createFlowReviewPolicy`) once per cwd and assigns the 7 flow tools.
The manifest golden fixture is byte-identical to commit 2 (never regenerated).

Moved vs non-moved (+/- lines outside dimmed-zebra moved blocks; moved counts both sides):

| # | Commit | Moved | Non-moved +/- |
|---|---|---|---|
| 4 | 90e5c9f8 output helpers | 72 | +13 / -3 |
| 5 | d054a365 types + context | 261 | +49 / -13 |
| 6 | 35066963 shell state + exec | 178 | +23 / -9 |
| 7 | 665ab038 bash tool | 662 | +23 / -7 |
| 8 | ffedeffc preflight (non-move) | 242 | +22 / -6 |
| 9 | 441236f7 process tools | 160 | +40 / -7 |
| 10 | 6526edbe workspace read/write + git_commit | 485 | +65 / -12 |
| 11 | 35f9b381 dispatch / delegation / inventory | 692 | +113 / -25 |
| 12 | bfbbcdc2 ee_query / evidence / history | 964 | +51 / -7 |
| 13 | 61680b66 turn control / escalation | 432 | +64 / -9 |
| 14 | e8bf3373 vision / introspection / gate evidence | 664 | +75 / -12 |
| 15 | ba2264a4 registry assembler tidy | 6 | +8 / -27 |
| 16 | 17053e29 flow context + review policy | 334 | +75 / -7 |
| 17 | 3468c94d plan review / verify / diff | 1450 | +62 / -15 |
| 18 | d8d6c7b6 flow phases + assembler | 332 | +57 / -15 |

Non-moved lines are module headers, imports, builder signatures + ctx destructures,
`return dynamicTool({` / `return { ...x, strict: false }`, assembler calls, and biome reflow of
expressions that fit after a dedent (e.g. the task/delegate `endTurn` spread, 3 lines → 1).

Deviations from the design, with reasons:
- Preflight = guards 4-9 only (destructive → commit LSP gate). Worker refusal and the approval
  override stay in the bash tool before the call, so the preflight never runs a command and the
  override still visibly skips every guard and bashSafetyBlock.
- Builders take what the assembler's condition narrowed or captured as extra parameters (narrowed
  `opts`, `runTaskFn`/`runDelegationFn`, `askUser`, `enterIdeal`, vision `cwd`, ...): keeps
  registration-time captures and needs no `!`/`as`.
- The background-jobs.test.ts worker_message pin moved in commit 11 (where the sentence moved),
  not 15.
- flow_plan_review's input-schema expression moved into `planReviewInputSchema(opts)` so its
  builder is 279 lines.
- Not met: `buildFlowVerifyTool` is 326 lines. Its execute closure alone is 307 lines
  (W:785-1091 at bcec65aa); shortening it needs a behaviour-touching extraction, not a move.
- Commit 5 also dropped `stagingWarning` (unused import at bcec65aa); commit 13 dropped the
  registry's `fileTracker` binding (unused since commit 10; biome's default 20-diagnostic cap hid it).

Sizes: registry.ts 2577 → 273 (createBuiltinTools 202); workflow-tools.ts 1137 → 91. Tools
modules: builtin-shell-tool 227, -tool-evidence 225, -introspection 202, -worker-dispatch 190,
-delegation-control 185, -ee-query 176, -shell-preflight 138, -escalation 136, -vision 134,
-turn-control 128, -types 124, -session-history 124, -workspace-write 111, -process-tools 110,
-workspace-read 103, -git-commit 84, -worker-inventory 59, -shell-exec 56, -gate-evidence 54,
-shell-state 53, -output 47, -context 47. Flow modules: -verify 361, -plan-review 337,
-review-policy 174, -phases 199, -diff 76, -context 52. Longest functions: buildFlowVerifyTool 326,
buildFlowPlanReviewTool 279, buildRetrieveToolResultTool 212, buildBashTool 207.

Baselines: silent-catch 485 = develop (every new module 0; the check fails a new file with any);
hardcoded-ids OK, no new entries; biome on the split files 49 noExplicitAny (= the two base files),
1 noUnusedVariables (`verifyCapLastVerdict`, pre-existing), 0 unused imports (base 1);
`lint:reachability --rev HEAD` clean after every commit.

Verification at HEAD (79a56854, code-final): tsc 0; `bunx vitest run` 1280 files passed, 7 skipped /
12449 tests passed, 1 expected fail (MUONROI_TEST_WORKERS=2, 1154 s; same totals at commits 8 and
15); `bun run test:bun` 15 pass / 0 fail; `bun run test:harness` (MUONROI_HARNESS_WORKERS=1)
100 files passed, 3 skipped / 349 tests passed, 16 skipped, 3 todo (801 s). Harness subset
push-test-gate, askcard, bash-output-get-tui, flow-hard-gate, plan-review-convergence
(MUONROI_HARNESS_RETRY=0): 5 files / 10 tests green at commits 8, 15 and 18.

Findings (not fixed here):
- `verifyCapLastVerdict` in flow_verify is declared (W:826) and assigned (W:870 at bcec65aa) but never read.
- `verification-run.test.ts` "requires selection when installed runners are ambiguous" failed once
  in a `src/tools` run at commit 9 (2122 ms); passed alone and on rerun; error text not captured.
- PROMPT-BUDGET.md's flow pointers did not match their claims when written (85e17262).
- `src/council/research-mode.ts:22` still points at `src/tools/registry.ts:226` (src/council/** is
  another branch's).
