# PROMPT-BUDGET — W0-M BEFORE measurement

Tool: `bun run src/index.ts cost-forensics prompt-breakdown --session <id> [--json] | --latest`
(code: `src/cli/cost-forensics.ts` formatter/runner, `src/cli/forensics-diagnostics.ts` reader, `src/index.ts` registration).
Chars are measured by `createPromptMeasurer` (`src/orchestrator/prompt-breakdown.ts`); tokens ~ chars/4.

## Pin (BEFORE any edit)
- HEAD: `5cc6bfdbfb4d52a5e050da8c599e557ab279548e` (branch develop)
- `git status --porcelain` BEFORE W0-M edits (pre-existing dirty work, not part of this measurement):
  M src/generated/version.ts, src/orchestrator/__tests__/plan-review-loop-budget.test.ts,
  src/orchestrator/__tests__/subagent-ceiling-fit.test.ts, src/orchestrator/__tests__/system-message-fold.test.ts,
  src/orchestrator/delegations.test.ts, src/orchestrator/delegations.ts,
  src/orchestrator/forced-finalize-markup-guard.test.ts, src/orchestrator/scope-ceiling.ts,
  src/orchestrator/subagent-compactor.spec.ts, src/orchestrator/subagent-compactor.ts,
  src/orchestrator/system-message-fold.ts, src/orchestrator/tool-engine.ts,
  src/providers/__tests__/anthropic-thinking-replay.test.ts, src/providers/strategies/anthropic.strategy.ts,
  src/tools/context-load.ts, src/tools/registry-hydration-tools.test.ts, src/tools/registry-task-routing.test.ts,
  src/tools/registry.ts, src/utils/__tests__/file-lock.test.ts, src/utils/file-lock.ts,
  src/workflow/__tests__/paths.test.ts, src/workflow/__tests__/workflow-tools.test.ts,
  src/workflow/async-plan-review.ts, src/workflow/paths.ts, tests/harness/footer-layout.spec.ts;
  ?? .quick-codex-flow/sessions/01a1393f-..., 01a19a34-..., 01a262c1-... ; ?? docs/plans/ ; ?? reports/
- NOTE: tool-engine.ts, registry.ts, context-load.ts, workflow-tools.ts, system-message-fold.ts were already
  dirty (uncommitted) when measured, so the measurement is of HEAD + that working tree, not pure HEAD.
- W0-M edits (prompt-neutral): src/cli/cost-forensics.ts, src/cli/forensics-diagnostics.ts, src/index.ts,
  src/cli/__tests__/prompt-breakdown-format.test.ts, this file.
- Model/config for runs: default configured model (headless); catalog-derived, not named here.

## Frozen block list (PLAN.md Baseline rows)
1. ORCHESTRATOR_CONTRACT  2. AGENTS.md (customSection)  3. Rate-limit block
4. ORCHESTRATOR_NATIVE_CAPABILITIES  5. WORKING_CONTEXT_GUIDANCE
6. Stage text + working-set JSON + handoff (task context)  7. Step mirror  8. Completion scope
9. Tool descriptions+schemas (~30 tools)

## Recording limits (n/a, not invented)
Recorded fields: systemChars, systemContract/Native/Mode/Custom/Skills/SubagentsChars, taskContextChars,
taskHandoffChars, workingContextChars, toolsChars. NOT recorded separately: rate-limit block,
WORKING_CONTEXT_GUIDANCE, step mirror, completion scope. Static prefix / dynamic suffix are DERIVED:
static = sum of the six system*Chars parts; dynamic = systemChars - static (this 1,333 chars holds the
rate-limit block, env block, etc. in unknown split). taskContextChars is carried in the last user message,
not in systemChars.

## Session (a): `list the files in src/pil`, --max-tool-rounds 2 — session 92402542fdb7 (exit 0)
Prepared rows (20, two model calls): call 04d9cf4c rows 96962(s0) 96972(s1) 96993(s2) 97000(s3) 97007(s4)
97018(s5) 97023(s6) 97028(s7) 97033(s8); call d16a6950 rows 97085(s0) 97089(s1) 97092(s2) 97105(s3) 97118(s4)
97126(s5) 97139(s6) 97144(s7) 97152(s8) 97170(s9) 97182(s10).
(--max-tool-rounds 2 did not cap main steps; second call d16a6950 appeared at 03:38:05, ~2.5 min after the
first ended; its origin is unverified - possibly a resume/continuation.)
- Exposed tools, identical in all 20 rows (31): context_load, skill_load, skill_create, read_file, grep, compact,
  read_pil_context, convene_council, ask_user, task, delegate, delegation_send, delegation_read,
  delegation_accept, delegation_list, delegation_kill, ee_query, retrieve_tool_result, integration_status,
  ee_feedback, ee_write, flow_status, flow_discuss, flow_plan, flow_plan_review, flow_execute, flow_verify,
  flow_ship, todo_write, worker_models, worker_capabilities
- Tool total (all rows): 30,383 chars, native 30,383, mcp 0.
- System chars: call 04d9cf4c rows = 14,440 (static 13,107 + dyn 1,333), taskContextChars 956;
  call d16a6950 rows = 14,488 (dyn 1,381), taskContextChars 956 (s0,s1) then 960 (s2+).
- Per-block chars on every row: contract 3,701; native 1,311; mode 324; AGENTS.md 6,896; skills 875;
  subagents 0; taskHandoff 0; workingContext 0.

## Session (b): `what does src/pil/config.ts do?`, --max-tool-rounds 2 — session 6628aae4e22a (exit 0)
Prepared rows (2, one call d907e813): 97044 (s0), 97047 (s1, stage research/observed).
- Exposed tools: same 31 as (a). Tool total 30,383 chars.
- System chars 14,440 (static 13,107 + dyn 1,333); taskContextChars 956 (s0), 960 (s1); other blocks as (a).

## Per-tool chars (desc / schema / total) — identical for every row of (a) and (b)
Top-10 by totalChars: task 347/3589/3940; context_load 926/2780/3718; flow_plan_review 683/1623/2322;
delegate 263/2028/2299; ask_user 922/847/1777; retrieve_tool_result 861/838/1719; read_file 402/1050/1461;
todo_write 293/791/1094; skill_create 603/462/1077; delegation_send 277/673/965.
Rest: delegation_read 333/576/924; flow_verify 621/262/894; ee_query 370/419/797; ee_write 310/321/639;
delegation_accept 342/266/625; ee_feedback 316/285/612; skill_load 286/302/598; convene_council 293/234/542;
grep 206/291/501; flow_ship 152/289/450; flow_status 359/62/432; flow_plan 175/231/415; compact 241/166/414;
read_pil_context 293/33/342; worker_models 250/72/335; integration_status 196/114/328; flow_execute 149/117/278;
delegation_list 197/33/245; worker_capabilities 154/72/245; flow_discuss 95/100/207; delegation_kill 57/116/188.
Full per-row dumps: re-run the subcommand (read-only SQLite; rows persist in interaction_logs).

## Block-share summary (row 96962 / 97044, step 0; per-call fixed overhead = 45,779 chars)
- Tool schemas total   30,383  66.4%
- AGENTS.md (custom)    6,896  15.1%
- ORCHESTRATOR_CONTRACT 3,701   8.1%  (under 4,200 cap)
- Dynamic suffix        1,333   2.9%  (rate-limit block + other dynamic; split n/a)
- Native capabilities   1,311   2.9%
- Skills section          875   1.9%
- Mode prompt             324   0.7%
- Task context (stage/working set/handoff) 956  2.1%  (in user message; 960 after stage change)
- Rate-limit block, WORKING_CONTEXT_GUIDANCE, step mirror, completion scope: n/a (not recorded)
Static prefix 13,107 + dynamic 1,333 = systemChars 14,440; tools are 2.1x all system text.

## Targets (set by main 2026-12-11 after BEFORE; measured with the same two headless commands)
Order: W1 (tools, 66%) before W2 (static text). W0.2 fold fix landed in 232f428 (user-owned).
- W1 tool schemas: 30,383 -> <= 18,000 chars (-40%). Per-tool caps: task <= 2,400; context_load <= 2,000; flow_plan_review <= 1,400; delegate <= 1,400; ask_user <= 900; retrieve_tool_result <= 900; read_file <= 900; every other main tool <= 600. Description text <= 280 chars (<= 450 for task/delegate/context_load/flow_plan_review). ORCHESTRATOR_GUARDRAILS <= 1,200 chars (new, counted in static prefix).
- W2 static prefix (contract + native caps + guidance + rate-limit): 13,107 -> <= 7,500 chars (-43%); ORCHESTRATOR_CONTRACT <= 3,000 (floor test cap lowered from 4,200 in W7); native caps + WORKING_CONTEXT_GUIDANCE merged <= 700; rate-limit block <= 600.
- W3 lightweight turn (session b, step 0): tool total <= 40% of session a full set (<= 7,200 after W1) and no rate-limit/stage/mirror/completion-scope blocks; all 12 always-pinned tools present.
- W7 guard: contract <= achieved AFTER + 5%; guardrails <= 1,200; per-tool caps above; AGENTS.md <= 9,000 chars; always-pinned tools in ORCHESTRATION_TOOLS.
- AFTER table must cite new sha, session ids, prepared-row ids and exposed tool lists for both sessions.

## W1 clause map (part a: registry/native/skill tools)

Destination key: GUARDRAILS = constant created in W1b; enforced/redundant = file:line to be confirmed in W1b.

| tool | clause | destination |
|---|---|---|
| task/delegate | maxToolRounds: "low values (<=20) only for task" | GUARDRAILS |
| task/delegate | maxToolRounds: "do not use task for high values" | GUARDRAILS |
| task | allowedMcpTools: "Not supported by explore, verify-detect or reviewOf" | GUARDRAILS |
| task | allowedMcpTools: "Dispatch/council/workflow tools cannot be granted" | GUARDRAILS |
| task | sharedExecution: "not isolated. Only when writeScope cannot serve" | GUARDRAILS (also asserted by orchestrator-contract.test.ts:72 on policy text) |
| delegate | allowedMcpTools: "nonempty grants are refused" (explore) | GUARDRAILS |
| delegate | cwd: "never inferred from query text" | GUARDRAILS |
| task | reviewOf: "give read-only instructions, never 'run X'" | GUARDRAILS |
| ask_user | "Do NOT use it to narrate or for rhetorical questions" | GUARDRAILS |
| ask_user | "Nothing is auto-decided" | GUARDRAILS |
| retrieve_tool_result | "Worker results and artifacts are read with delegation_read, not this tool" | GUARDRAILS |
| retrieve_tool_result | "A miss is not proof of cache loss" | GUARDRAILS |
| retrieve_tool_result | "never substitutes semantic EE lessons" | GUARDRAILS |
| compact | "do not invent missing results" | GUARDRAILS |
| read_pil_context | "do not poll" | GUARDRAILS |
| convene_council | "Advice is not implementation verification" | GUARDRAILS |
| convene_council | "End the turn while only jobs are pending; do not poll" | GUARDRAILS |
| delegation_send | "do not invent correlation" | GUARDRAILS |
| delegation_send | "Does not change workspace/tools/approvals or undo earlier writes" | GUARDRAILS |
| delegation_send | writeScope: "it never undoes earlier writes" | GUARDRAILS |
| delegation_accept | "Any failed verification_run blocks acceptance" | GUARDRAILS |
| delegation_accept | "ACK and council advice do not accept work" | GUARDRAILS |
| delegation_read | "A running job returns no content" | GUARDRAILS |
| todo_write | "Always emit the FULL list, not just the changed items" | GUARDRAILS |
| todo_write | status: "Only ONE item should be in_progress at any time" | GUARDRAILS |
| ee_query | "Lessons are not evidence and never replace a tool result" | GUARDRAILS |
| skill_create | "Never overwrites silently" (overwrite=true + user confirm) | redundant: src/tools/skill-tools.ts:125 (exists -> ERROR unless overwrite) |

## W1 clause map (part b: context_load + flow_*)

| tool | clause | destination |
|---|---|---|
| context_load | host refuses rewriting root_goal once pinned | enforced: src/orchestrator/working-context.ts:324 |
| context_load | root_status=complete refused while open_items remain / no passing FLOW verification | enforced: src/orchestrator/working-context.ts:380 |
| context_load | reset keeps an open root_goal unless release_root_reason is given | enforced: src/orchestrator/working-context.ts:312 |
| context_load | release_root_reason only with action=reset | enforced: src/orchestrator/working-context.ts:317 |
| context_load | replace_checkpoint refused while jobs unacknowledged | enforced: src/orchestrator/working-context.ts:449 |
| context_load | Use at task/stage boundaries or after noisy work, not every step | GUARDRAILS |
| context_load | topic "stage" accepts only stage, expected_revision, handoff | GUARDRAILS |
| context_load | goal is the current wave, never the whole-task record | redundant: src/orchestrator/working-context.ts:326 (refusal text) |
| flow_plan_review | Stale/failed verification never unlocks the gate | enforced: src/workflow/async-plan-review.ts:87 |
| flow_plan_review | never create a new request to reset the council allowance | enforced: src/workflow/workflow-tools-plan-review.ts:149 (carried-over non-converging loop buys no council) |
| flow_plan_review | End the turn when only background work remains; no polling | GUARDRAILS |
| flow_plan_review | Exhaustion permits unchanged bound completion only | redundant: src/workflow/workflow-tools-review-policy.ts:160 (exhaustion message) |
| flow_verify | your own reading is not evidence | GUARDRAILS |
| flow_verify | verify council verdict overrides passed | enforced: src/workflow/workflow-tools-verify.ts:233 |
| flow_verify | transform goals need source-vs-output sampled comparison, not counts | redundant: src/workflow/verify-gate-vocabulary.ts:75 |
| flow_execute | Runs no code | GUARDRAILS |
| flow_ship | commits and pushes nothing | GUARDRAILS |
| flow_status | Pure read; plan approval is not implementation completion | GUARDRAILS |

## W1 AFTER (sha 22a20678 + uncommitted W1 edits, session 884356953aa8, rows 98011 98022)
Command: `bun run src/index.ts --prompt "list the files in src/pil" --max-tool-rounds 2`, then `bun run src/index.ts cost-forensics prompt-breakdown --latest` (the `--latest` CLI parse was fixed in src/index.ts). Exposed tools: 31; the 12 pinned (task, delegate, ask_user, delegation_read, delegation_accept, flow_status, flow_execute, flow_verify, flow_ship, context_load, read_file, grep) are all present.
- toolsChars: 30,383 -> 18,080 (-40.5%); target <= 18,000 missed by +80 (live-model enum, see parity cause).
- static prefix: 13,107 -> 14,305 (+1,198; GUARDRAILS 1,196 chars included; W2 owns reduction). dynamic 1,333; systemChars 15,638.
- task total 2,167 vs cap 2,400 (OK). Parity cause: tool-engine.ts:1176-1182 passes liveWorkerModelIds so task/delegate modelId is an enum (orchestration-policy.ts:179-188); the caps test stubs 12 ids and allows total <= cap + ENUM_CHARS (sum of id.length+3).
- Top-10: task 2167, context_load 1994, delegate 1239, flow_plan_review 1238, ask_user 886, read_file 798, retrieve_tool_result 730, skill_create 563, flow_verify 534, delegation_accept 507.
- Caps test + guardrails-once + orchestrator-contract + orchestration-runtime + prompt-breakdown-format: 5 files / 26 tests green.

| tool | BEFORE | AFTER | cap |
|---|---|---|---|
| task | 3940 | 2167 | 2400 |
| context_load | 3718 | 1994 | 2000 |
| flow_plan_review | 2322 | 1238 | 1400 |
| delegate | 2299 | 1239 | 1400 |
| ask_user | 1777 | 886 | 900 |
| retrieve_tool_result | 1719 | 730 | 900 |
| read_file | 1461 | 798 | 900 |
| todo_write | 1094 | 496 | 600 |
| skill_create | 1077 | 563 | 600 |
| delegation_send | 965 | 486 | 600 |
| delegation_read | 924 | 469 | 600 |
| flow_verify | 894 | 534 | 600 |
| ee_query | 797 | 488 | 600 |
| ee_write | 639 | 439 | 600 |
| delegation_accept | 625 | 507 | 600 |
| ee_feedback | 612 | 497 | 600 |
| skill_load | 598 | 501 | 600 |
| convene_council | 542 | 416 | 600 |
| grep | 501 | 325 | 600 |
| flow_ship | 450 | 417 | 600 |
| flow_status | 432 | 213 | 600 |
| flow_plan | 415 | 415 | 600 |
| compact | 414 | 268 | 600 |
| read_pil_context | 342 | 187 | 600 |
| worker_models | 335 | 335 | 600 |
| integration_status | 328 | 328 | 600 |
| flow_execute | 278 | 259 | 600 |
| delegation_list | 245 | 245 | 600 |
| worker_capabilities | 245 | 245 | 600 |
| flow_discuss | 207 | 207 | 600 |
| delegation_kill | 188 | 188 | 600 |


Row -> GUARDRAILS sentence coverage (clause map above; spot-checked against orchestration-policy.ts GUARDRAILS text: 3 sharedExecution->(3), 11 ask_user->(11), 21,22 delegation_accept->(7), 24,25 todo_write->(12), flow_verify->(8) all match):
part a: 1,2->(1); 3,4->(2); 5->(3); 6->(2); 7->(4); 8->(5); 9,10->(11); 11,12,13->(9); 14->(9); 15->(10); 16->(8); 17->(10); 18,19,20->(6); 21,22->(7); 23->(10); 24,25->(12); 26->(8).
part b: context_load rows->(13); flow_plan_review->(10); flow_verify->(8); flow_execute/flow_ship/flow_status->(14).
