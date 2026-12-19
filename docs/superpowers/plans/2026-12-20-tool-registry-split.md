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
- [ ] 2 test: manifest golden + fixture.
- [ ] 3 test: behaviour goldens for the gaps (registry + flow).
- [ ] 4 output helpers → builtin-output.ts.
- [ ] 5 types + context in place (declared substitution: gitSafetyKey hoist).
- [ ] 6 shell state + shell exec.
- [ ] 7 bash tool → builtin-shell-tool.ts.
- [ ] 8 preflight extraction (non-move).
- [ ] 9 process tools.
- [ ] 10 workspace read/write + git_commit.
- [ ] 11 dispatch / delegation control / inventory (+ repoint the worker_message source pin in
  background-jobs.test.ts: the sentence moves in this commit, not 15).
- [ ] 12 ee_query / tool evidence / session history.
- [ ] 13 turn control / escalation.
- [ ] 14 vision / introspection / gate evidence.
- [ ] 15 registry assembler.
- [ ] 16 flow context + review policy.
- [ ] 17 flow_plan_review + flow_verify + diff.
- [ ] 18 flow phases + workflow-tools assembler.
- [ ] 19 docs pointers (PROMPT-BUDGET, REPO_DEEP_MAP).
- [ ] 20 plan status (sizes, baselines).

## Status

Not started.
