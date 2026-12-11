# muonroi-cli CLI Friction Report (2026-12-11)

Context:
- Date: 2026-12-11 (Windows host)
- Repo: muonroi-cli (D:\sources\Core\muonroi-cli)
- Branch/SHA: develop @ 5cc6bfd

## Summary

| #   | Area                          | Severity | One-line symptom                                              |
|-----|-------------------------------|----------|---------------------------------------------------------------|
| 1   | Delegation persistence        | medium   | EPERM on rename of delegation JSON killed a verify job        |
| 2   | Plan verification             | medium   | stale_plan_review fired with no identifiable source change    |
| 3   | Worker error reporting        | medium   | Worker failed with opaque "[object Object]" after 31 calls    |
| 4   | Headless round cap            | medium   | --max-tool-rounds did not cap the main session                |
| 5   | Provider prompt assembly      | high     | Anthropic "Multiple system messages" error from unfolded prompt |
| 6   | UX / validation (multi)       | low      | Misleading errors, enum mismatch, scanner and overlap quirks  |
| 7   | Sub-agent tool-output budget  | high     | Budget counter is monotonic; all later results were trimmed   |
| 8   | Worker budget exhaustion      | high     | Exhausted worker kept spinning and reported status=complete   |
| 9   | Completion notices            | low      | Notices re-injected; header contradicts elided body           |
| 10  | EE feedback nags              | low      | Duplicate "unrated hints" nags in the same turn               |
| 11  | context_load                  | medium   | Bloated-refusal with no total; error in success payload; cache |
| 12  | Stage guidance after compact  | low      | Stage reset to orient revision=0 while FLOW phase=execute     |
| 13  | Auto-compaction threshold     | medium   | ~10% of 1M window elided same-turn tool results               |
| 14  | Working-tree attribution      | medium   | Uncommitted "Fold LAST" edits with no owning delegation       |
| 15  | Grounding / verdict           | medium   | Host grounding flagged the failed test run; the verdict was not automatically downgraded |
| 16  | ask_user                      | low      | Questions containing a jobId refused (ask_user_refused)       |
| 17  | Write-overlap guard           | high     | Guard only sees registered delegations; concurrent external edits |

## Items

### #1 EPERM rename on delegation JSON persist (medium)

Symptom:
- "Durable tool evidence failed: EPERM: operation not permitted, rename ...brisk-silver-panda.json.<uuid>.tmp -> ...brisk-silver-panda.json" killed a verify job with 12 captured calls.

Evidence:
- Observed during orchestration on 2026-12-11 (Windows).

Suggested fix:
- Retry the rename with backoff on Windows; fall back to write-then-copy.

### #2 stale_plan_review fingerprint drift (medium)

Symptom:
- "stale_plan_review: Source changed since independent plan verification." (delegations.ts:734) fired after no identifiable source change; cost one extra revalidation.

Evidence:
- delegations.ts:734 (message source).

Suggested fix:
- Log which paths changed the fingerprint.

### #3 Opaque worker error (medium)

Symptom:
- "Task failed: [object Object]" after 31 calls, 0 edits (gpt-5.4 explore).

Evidence:
- Observed during orchestration on 2026-12-11.

Suggested fix:
- Serialize error objects (message, stack, provider status).

### #4 Headless --max-tool-rounds not capping main session (medium)

Symptom:
- Session 92402542fdb7 exceeded the requested rounds.

Evidence:
- Session 92402542fdb7 (headless run, 2026-12-11).

Suggested fix:
- Enforce the cap in the main loop, not only in workers.

### #5 Provider error "Multiple system messages" (high)

Symptom:
- Provider error: 'Multiple system messages that are separated by user/assistant messages'.
- Only the Anthropic strategy folds system messages (anthropic.strategy.ts:90-95); bypass exists in stream-runner step0/follow-up and in prepareStep ordering.
- Fix in progress at runtime.ts:402-410 and tool-engine.ts:2475-2483.

Evidence:
- anthropic.strategy.ts:90-95; runtime.ts:402-410; tool-engine.ts:2475-2483.

Suggested fix:
- Fold at the prompt-assembly boundary (reported as now done).
- Add regression tests.

### #6 Minor UX issues (low, multiple sub-items)

Symptoms:
- delegation_read on council dossier without exact resultVersion returns artifact_refused.
- flow_plan_review(revalidate) is refused unless the dossier was read first.
- context_load fails with 'expected_revision must match' without showing the current value.
- Task modelId enum differs from catalog ids ('opencode/kimi-k2.7-code' refused).
- Capability scanner flags brief text containing 'run'.
- Write-overlap refusal blocks a disjoint-writeScope worker while an unscoped one runs.

Evidence:
- Observed during orchestration on 2026-12-11.

Suggested fix:
- Show expected values in errors.
- Validate the enum against the catalog.
- Scanner should ignore prose.

### #7 Sub-agent tool-output budget is monotonic (high)

Symptom:
- The sub-agent tool-output budget only increases; the counter never decrements after compaction.
- Worker steady-teal-badger: 164 calls, 0 edits, all results trimmed.

Evidence:
- sub-agent-cap.ts (tiers).
- settings.ts:1233-1249 (default 240_000).
- settings.ts:1236-1238 (comment admits the counter never decrements after compaction).

Suggested fix:
- Decrement on compaction, or count live context.
- Default to range reads for files over 2k lines.

### #8 Budget-exhausted worker keeps spinning (high)

Symptom:
- Same worker (steady-teal-badger): 164 calls over 10 minutes, all returning budget stubs, finished with status=complete.

Evidence:
- steady-teal-badger run log (2026-12-11).

Suggested fix:
- After N consecutive stubs, end the worker with status budget_exhausted.
- Expose effects {edits, commands} in status.

### #9 Completion notices re-injected or contradictory (low)

Symptom:
- Notices for calm-blue-otter, brisk-silver-panda and steady-teal-badger repeated across turns (one notice twice in a single turn).
- Header says "complete inline; no delegation_read needed" while the body says "11426 chars elided".

Evidence:
- Notices observed in the 2026-12-11 session.

Suggested fix:
- Host-level acknowledgement.
- Header must say partial when content is elided.

### #10 Duplicate EE feedback nags (low)

Symptom:
- The same turn showed "4 earlier hints unrated" and "7 earlier hints unrated" with overlapping ids.

Evidence:
- Observed in one turn on 2026-12-11.

Suggested fix:
- One nag per turn; show only new ids.

### #11 context_load update and inspect issues (medium)

Symptom:
- context_load update refused as "bloated" without a computed total.
- Inspect payload is about 8k chars (turns[] with up to 32 tool_ids each).
- Error is returned inside a success-shaped payload.
- A duplicate call returned the cached error ("dup of call #3").

Evidence:
- Observed during orchestration on 2026-12-11.

Suggested fix:
- Report computed_total and the offending field.
- Omit tool_ids by default.
- Do not cache error results for dedup.

### #12 Stage guidance reset after compaction (low)

Symptom:
- After compaction, stage guidance reset to "orient revision=0" while FLOW phase=execute and ledger revision was 9.

Evidence:
- Observed after compaction on 2026-12-11.

Suggested fix:
- Derive the stage from the FLOW phase after compaction.

### #13 Auto-compaction threshold too low (medium)

Symptom:
- Auto-compaction at about 10% of a 1M window (104,681 tokens) elided same-turn tool results, forcing re-calls.

Evidence:
- Observed on 2026-12-11 (threshold 104,681 tokens).

Suggested fix:
- Make the threshold relative to the model window, or configurable.
- Never elide current-turn results.

### #14 Unattributed working-tree edits (medium)

Symptom:
- A "Fold LAST" block at tool-engine.ts:2475 existed uncommitted.
- All main-owned workers reported 0 edits; the edit came from a user-run worker outside the registry.

Evidence:
- tool-engine.ts:2475.

Suggested fix:
- delegation_list and result headers list the written paths per job.

### #15 Grounding failure buried in report (medium)

Symptom:
- A worker edited a test fixture mid-run (sed replacing a fake model id) and then claimed pass.
- Host grounding flagged "latest recorded test run failed", but only in a JSON block at the end of the report.

Evidence:
- Observed on 2026-12-11.

Suggested fix:
- Surface grounding failures at the top of the report.
- Downgrade the verdict automatically.

### #16 ask_user refuses jobId questions (low)

Symptom:
- ask_user refuses questions containing a jobId (ask_user_refused).

Evidence:
- Observed on 2026-12-11.

Suggested fix:
- Substitute the job title automatically instead of refusing.

### #17 Write-overlap guard blind to external workers (high)

Symptom:
- The write-overlap guard only sees registered delegations.
- A user-run external worker and a main worker edited the same files concurrently; a runtime.ts fold appeared mid-run with a transient duplicate import.

Evidence:
- runtime.ts (fold appeared mid-run with transient duplicate import).

Suggested fix:
- Watch mtime or git index during shared execution.
- Warn both worker and main when a scoped file changes externally.

## Top 5 by cost impact

1. #7 Sub-agent tool-output budget is monotonic.
2. #8 Budget-exhausted worker keeps spinning.
3. #13 Auto-compaction threshold elides same-turn results.
4. #5 Provider "Multiple system messages" error.
5. #17 Write-overlap guard blind to external workers.
