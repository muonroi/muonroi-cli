# B4 budget: $-weighted simulation (2026-12-16)

Cost-control plan Phase D, Task 5. This is a measurement only: no production code changed. The question is
whether a redesigned top-level B4 compactor (no 30-message slice, boundary that holds across turns) saves enough
orchestrator $ to justify its own implementation plan.

- Script: `scripts/bench/b4-budget-sim.ts` (deterministic; two runs gave byte-identical output)
- Run: `bun scripts/bench/b4-budget-sim.ts [--sessions 63b5a05fece7,98472786f4b8] [--db <path>] [--catalog-dir <dir>] [--json out.json]`
- Data: `~/.muonroi-cli/muonroi.db`, opened `{ readonly: true }`. Tables used: `messages`, `interaction_logs`
  (`prompt_breakdown`), `usage_events` (`source='message'`), `sessions`. Prices come from `~/.muonroi-cli/catalog/*.json`.
  All 5 catalog files carry identical gpt-6-astra prices; the script fails if they disagree. No price is hardcoded.

## Verdict

**Formal verdict: INCONCLUSIVE.** The brief's cache model (M1: longest common prefix with the previous request)
calibrates to **−42.3 %** on 63b5a05fece7 and **−79.2 %** on 98472786f4b8 against real `usage_events` cost. Both are
over the 15 % limit. As instructed, the model was not tuned to fit.

**The data does not support GO.** This is weaker than a NO-GO: the lever is not closed by this simulation. It falls
short of GO for these reasons, each with its limits:

1. **No model shows 63b5 reaching the 15 % bar.** The no-slice stable-boundary arm changes cost by +3.7 % / +6.1 %
   under M1 (200K / 320K), so it costs more. Under M2 it saves 0.2 % at 200K and costs 2.0 % more at 320K.
   - **Limit:** M1 is not calibrated.
   - **Limit:** M2 was introduced after M1 failed to calibrate. It replays the recorded cache reach, so it is a
     replay by construction, not independent evidence.
2. **98472786f4b8 reaches 10 % only under M2 (11.7 % / 10.2 %), in a session whose recorded cache hit was 9.7 %.**
   - 66 of 76 calls cached exactly 7,093 tokens.
   - 75 of 76 cache values are not multiples of 128; in 63b5 all 91 of 91 are.
   - Under M1, which assumes a working cache, the same arm saves 0.3 % at 200K and costs 4.7 % more at 320K.
3. **Current-rules bound, not a bound on a redesigned B4.** With the current stub rules and the reconstructable keep-set,
   no-slice B4 sheds only **10.6 %** (63b5) and **11.1 %** (98472786f4b8) of billed input tokens. Unique net chars
   stubbed: −16,952 and −36,504.
   - Most bytes are exempt under the current rules: `isHighValueToolResult` (IMPORTANT_TOOL_NAMES with
     error/plan/`src/` previews, `delegation_read` ≤ 12K) and the current turn's results.
   - Other bytes are not tool results at all: folded system notices, assistant text, user messages.
   - **Limit:** this is the limit of the CURRENT rules, measured on two sessions with an incomplete keep-set (A5).
     A redesign with different stub rules, or one that also compacts non-tool content, is not measured here.
4. **Production B4 never fires in either session.** The largest request was 409,654 / 645,603 chars. The effective
   threshold on this 1.05M-token reasoning model is 1,260,000 chars (min(1.05M×4×0.35, 1.05M×0.3×4)).

**The 98472786f4b8 cache gap is a larger open item.** M1 prices that session at **$13.16** against **$63.29** billed.

- Envelope test: system + tools are 32,612 chars ≈ **8,528 tokens** at that session's tokens/char (per-call range
  7,080–8,751). The dominant cached value, 7,093, is **at or below** the envelope estimate.
- So the recorded cache reach never went past the system+tools envelope. On those calls, something at or before that
  point (inside the envelope, or the first message right after it) differed from the cached prefix.
- The tokens/char estimate cannot say which; `systemChars`/`toolsChars` are constant across calls, but equal length
  does not mean equal bytes.
- The request option shape was identical in both sessions (`instructions, store, reasoningEffort, promptCacheKey`).
- **The cause is unknown. Next step: check whether the 7,093-token cap still occurs on current builds.**

## Method

1. **Per-step history (brief Step 1).** For each billed call, the script rebuilds the request from the `messages` table.
   It takes every row up to `usage_events.message_seq` (the turn's user seq), then 2 × `prompt_breakdown.stepNumber`
   further non-system rows.
   - **Pairing.** Requests are paired to usage rows by time: a usage row recorded after the request and before the next
     one. One request in 98472786f4b8 had no usage row (it was not billed) and is skipped.
   - **Turn key.** A turn is identified by `prompt_breakdown.callId`, which is per `streamText` call.
   - **Residual.** The rebuilt history explains `prompt_breakdown.messagesChars` up to a residual of 2,492–8,086 chars
     (63b5) and 2,492–20,224 chars (98472786f4b8); see assumption A1.
   - **Check against `messagesCount`** (fix round 1). For every call the script compares the rebuilt non-system row
     count with `prompt_breakdown.messagesCount`. It also tries the alternative rebuild: the row prefix whose count
     equals `messagesCount`.
     - It adopts the alternative only if that keeps the char residual more continuous with the previous call
       (by > 512 chars). This happened on **0 calls**.
     - Each mismatch is classified and printed:

     | Category | 63b5 calls | 98472786f4b8 calls |
     |---|---|---|
     | match | 47 | 25 |
     | step-0 +1 | 30 | 1 |
     | count contradicted by chars | 14 (d ∈ {−2, +2}) | 46 (d ∈ {−6..−1}) |
     | rows not persisted | 0 | 4 (d ∈ {2..8}) |

     - **Step-0 +1.** The request had one more message than the stored rows. This is consistent with the trailing
       system reminder that `attachReminderToMessages` pushes when the tail is a user message (scope-reminder.ts:274).
     - **Count contradicted by chars.** Rebuilding to the count would drop or add rows worth up to 18,166 chars (63b5)
       or 37,719 chars (98472786f4b8). The recorded `messagesChars` shows that content was sent.
       - Example: 63b5 call 18. `messagesCount` stayed at 35 between steps 1 and 2, while `messagesChars` grew by
         +18,221, which is the chars of rows 39–40 (18,166).
       - The 98472786f4b8 calls with d = −1 or −2 overlap the working-set pruning window
         (`contextPrunedTurns` = 1, `contextPrunedChars` = 249). There the count is right, but the pruned 249 chars are
         not the last rows, so the rebuild over-counts by ≤ 249 chars.
     - **Rows not persisted.** These are the last 4 calls of 98472786f4b8: the session ended mid-turn and those step
       rows are missing from `messages`. Their content is carried in the per-call tail residual (up to 20,224 chars).
     - Arm results are byte-identical to the run before this check was added.
2. **Arms (Step 3).**
   - **A0 no-change.**
   - **B4 + slice at 200K / 320K.** These call the **real** `compactSubAgentMessages` and `applyCompactionHysteresis`
     with the `compactOptsBase()` options from tool-engine.ts:2602-2617. Hysteresis state resets every turn, as at
     tool-engine.ts:1848.
   - **B4 no-slice with a cross-turn-stable boundary at 200K / 320K.** This is the same compactor minus the slice.
     Hysteresis is never reset per turn. Every stubbed or stripped message is frozen by seq, so it is terminal.
     - The no-slice compactor is a mirror of subagent-compactor.ts:795-876.
     - It was checked **byte-for-byte against the real function** on the sliced input at every compaction the slice arms
       performed: **49 / 49 self-checks passed**.
   - **Record-time cap at 10K tokens (the Codex reference) and 2.5K tokens (sensitivity).** Each tool result is truncated
     once, head + tail, when recorded, and never rewritten afterwards.
   - **Cross-turn replay.** It is off in every arm, as in reality: `requestHistory.clear()` runs at tool-engine.ts:1881
     while working context is active, and `requestHistoryReusedChars` was 0 on 91/91 and 76/76 calls.
3. **Wire assembly.**
   - The residual blob is folded into the last user message (projectTaskContext). Mid-conversation system messages are
     then folded with the real `foldMidConversationSystemMessages`. This matches the order at tool-engine.ts:2471-2495.
   - **M1 cache.** Cached input is the LCP with the previous billed request, in chars, converted to tokens with that
     call's real tokens/char.
   - **M2 cache.** Additionally capped at the message position the provider **actually** reached on the recorded request
     (`cache_read_tokens`), mapped into the arm's request by seq.
4. **Pricing.** Each call is priced on fresh and cached input plus real output tokens, using catalog prices with the
   long-context multiplier above 272K input tokens (no call crossed it). Pricing real tokens this way reproduces the
   recorded cost exactly: $14.38 vs $14.38 and $63.29 vs $63.29.

### Why M1 cannot be calibrated without fitting

M1 is a strict upper bound here. Real cached tokens exceeded M1's prediction on **0/91** (63b5) and **1/76**
(98472786f4b8) calls.

Most of the shortfall is on **in-turn** calls:

| Session | M1 − real cached tokens, step ≥ 1 | M1 − real cached tokens, step 0 |
|---|---|---|
| 63b5a05fece7 | 515,609 | 167,020 |
| 98472786f4b8 | 4,631,639 | 941,240 |

In-turn requests are pure appends of the previous request in the rebuilt history. Two examples from 63b5:

- Call 37 cached 21,376 tokens, although call 36 was a 48,247-token prefix of it.
- Cached values recur as old checkpoints (21,376, 32,256, …).

The misses are **not explained by the rebuilt request; their cause is unknown.** "Pure append" holds only inside the
rebuild, and the rebuild has three blind spots:

- it carries an opaque 2.5–20K-char residual;
- it assumes a byte-stable envelope (A3);
- it cannot see early-prefix variation in the real wire request.

Content changes and provider-side behaviour cannot be told apart from this data.

- In 98472786f4b8 the envelope test above places the recorded cache reach at or below the system+tools envelope.
- Separating the two causes would need wire-level request logs.

Without them, closing the gap would take a fitted hit-rate parameter, which the calibration rule rules out. M2 instead
substitutes the measured per-call cache reach. It was introduced after M1 failed, and it is a replay, not a
calibration: its A0 is within 0.4 % / 0.0 % of real by construction.

## Results

The script output is reproduced verbatim below.

### Session 63b5a05fece7 (gpt-6-astra)

- Billed orchestrator calls: 91 in 32 turns; real cost $14.38. Real input 4,965,757 tokens, of which 4,025,728 cached (81.1 %).
- **Calibration (M1): modelled $8.29 vs real $14.38 → error −42.3 % (exceeds 15 %).** M1 cached 94.7 % vs real 81.1 %.

| Arm | M1 $ | M1 Δ vs A0 | M2 $ | M2 Δ vs A0 | input tok | compactions | arm-induced cache breaks (per turn) | re-billed chars | calls w/ slice drops (max msgs dropped) | calls missing 1st user msg | billed chars removed |
|---|---|---|---|---|---|---|---|---|---|---|---|
| A0 no-change (recorded) | $8.29 | +0.0% | $14.44 | +0.0% | 4,971,293 | 0 | 0 (0.00) | 0 | 0 (0) | 0 | 0 |
| B4 200K + slice (prod semantics) | $7.56 | -8.8% | $14.14 | -2.1% | 3,080,766 | 21 | 20 (0.63) | 729,418 | 51 (164) | 51 | 7,536,207 |
| B4 320K + slice (prod semantics) | $8.16 | -1.7% | $14.27 | -1.2% | 4,306,479 | 5 | 5 (0.16) | 441,470 | 14 (164) | 14 | 2,606,658 |
| B4 200K no-slice, stable boundary | $8.60 | +3.7% | $14.41 | -0.2% | 4,445,624 | 5 | 5 (0.16) | 424,319 | 0 (0) | 0 | 2,101,481 |
| B4 320K no-slice, stable boundary | $8.80 | +6.1% | $14.72 | +2.0% | 4,788,847 | 2 | 2 (0.06) | 353,304 | 0 (0) | 0 | 717,185 |
| record-time cap 10K tok (head+tail) | $8.29 | +0.0% | $14.44 | +0.0% | 4,971,293 | 0 | 0 (0.00) | 0 | 0 (0) | 0 | 0 |
| record-time cap 2.5K tok (head+tail) | $8.10 | -2.3% | $14.12 | -2.2% | 4,814,599 | 0 | 0 (0.00) | 0 | 0 (0) | 0 | 635,344 |

Stubbed or truncated bytes by tool, counting each tool result once (original → replacement chars):

- **B4 200K + slice:** task ×7 3,895→2,515; delegation_send ×6 1,743→1,896; delegate ×4 1,638→1,440; read_file ×1 191→321; grep ×1 43→172; ask_user ×1 40→173.
  - The slice's removal comes from dropping whole messages, not stubs: up to 164 messages per call, including the
    session's first user message on 51/91 calls.
- **B4 no-slice, stable boundary (200K and 320K, net −16,952 chars):** worker_capabilities ×1 11,071→384; task ×9 4,802→3,220; worker_models ×1 3,596→387; delegate ×7 2,876→2,520; skill_load ×1 2,552→385; delegation_send ×7 2,269→2,263; read_file ×1 191→321; context_load ×1 152→290.
- **Record-time cap 10K tokens:** none. The largest tool message is 18,278 chars, under the 40K-char cap.
- **Record-time cap 2.5K tokens (net −8,595 chars):** read_file ×1 18,027→10,151; worker_capabilities ×1 11,071→10,352.

### Session 98472786f4b8 (gpt-6-astra)

- Billed orchestrator calls: 76 in 16 turns; real cost $63.29. Real input 6,738,760 tokens, of which 654,983 cached (9.7 %).
- **Calibration (M1): modelled $13.16 vs real $63.29 → error −79.2 % (exceeds 15 %).** M1 cached 92.4 % vs real 9.7 %.

| Arm | M1 $ | M1 Δ vs A0 | M2 $ | M2 Δ vs A0 | input tok | compactions | arm-induced cache breaks (per turn) | re-billed chars | calls w/ slice drops (max msgs dropped) | calls missing 1st user msg | billed chars removed |
|---|---|---|---|---|---|---|---|---|---|---|---|
| A0 no-change (recorded) | $13.16 | +0.0% | $63.31 | +0.0% | 6,740,576 | 0 | 0 (0.00) | 0 | 0 (0) | 0 | 0 |
| B4 200K + slice (prod semantics) | $10.95 | -16.8% | $28.42 | -55.1% | 3,221,864 | 13 | 12 (0.75) | 965,251 | 53 (118) | 53 | 13,311,974 |
| B4 320K + slice (prod semantics) | $11.00 | -16.4% | $30.41 | -52.0% | 3,450,276 | 10 | 10 (0.63) | 886,507 | 42 (118) | 42 | 12,416,943 |
| B4 200K no-slice, stable boundary | $13.12 | -0.3% | $55.91 | -11.7% | 5,992,636 | 7 | 7 (0.44) | 382,214 | 0 (0) | 0 | 2,839,127 |
| B4 320K no-slice, stable boundary | $13.78 | +4.7% | $56.87 | -10.2% | 6,096,683 | 5 | 5 (0.31) | 631,983 | 0 (0) | 0 | 2,430,738 |
| record-time cap 10K tok (head+tail) | $13.16 | +0.0% | $63.31 | +0.0% | 6,740,576 | 0 | 0 (0.00) | 0 | 0 (0) | 0 | 0 |
| record-time cap 2.5K tok (head+tail) | $12.86 | -2.2% | $61.85 | -2.3% | 6,593,961 | 0 | 0 (0.00) | 0 | 0 (0) | 0 | 555,933 |

Stubbed or truncated bytes by tool, counting each tool result once (original → replacement chars):

- **B4 200K + slice (net −27,249 chars):** delegation_read ×1 19,634→4,488; skill_load ×2 13,306→764; task ×6 2,528→2,134; todo_write ×6 468→1,278; …
  - The slice also drops up to 118 messages per call, including the first user message on 53/76 calls.
- **B4 no-slice, stable boundary at 200K (net −36,504 chars):** delegation_read ×1 19,634→4,488; skill_load ×1 10,428→380; worker_capabilities ×1 9,315→383; task ×9 3,762→3,200; worker_models ×1 3,596→387; delegate ×2 812→720; todo_write ×8 624→1,704; context_load ×2 290→566.
- **Record-time cap 10K tokens:** none. The largest tool message is 26,365 chars.
- **Record-time cap 2.5K tokens (net −18,522 chars):** read_file ×3 42,080→31,255; delegation_read ×1 19,634→12,103; skill_load ×1 10,428→10,262.

### Go/no-go table (script output)

| Arm | 63b5a05fece7 (need ≥ 15 %) | 98472786f4b8 (need ≥ 10 %) |
|---|---|---|
| B4 200K no-slice, stable boundary | M1 −3.7 % (cal err −42.3 %) → INCONCLUSIVE; M2 +0.2 % | M1 +0.3 % (cal err −79.2 %) → INCONCLUSIVE; M2 +11.7 % |
| B4 320K no-slice, stable boundary | M1 −6.1 % → INCONCLUSIVE; M2 −2.0 % | M1 −4.7 % → INCONCLUSIVE; M2 +10.2 % |

In this table a positive number is a saving.

## Assumptions (each one is a modelling choice, not a measurement)

- **A1. Residual blob.** The residual is `messagesChars` minus the rebuilt chars: the task-context block, reminders,
  and the unpersisted tail of the last turn. Its content is unknown, so it is modelled as opaque text of the measured
  size.
  - The turn's first-step residual sits in the last user message. Its identity key is
    `callId + taskContextChars + size`, so it changes when the task block changes.
  - Any growth beyond that within the turn is a per-call unique tail and is never cached.
- **A2. Token conversion.** Arm chars become tokens through that call's real ratio,
  `input_tokens / (systemChars + toolsChars + messagesChars)`. This assumes stubbed content has the same token density
  as the content it replaced.
- **A3. Stable envelope.** System + tools (32,612 chars) are assumed byte-identical across calls. The 98472786f4b8
  7,093-token cap suggests something inside this prefix varied in that session; M1 cannot represent that.
- **A4. No behavioural change.** Output tokens are the recorded ones in every arm. Re-reads or `retrieve_tool_result`
  calls after a stub are **not** modelled, so compaction-arm savings are upper bounds.
- **A5. Keep-set.** `keepToolIds` holds only the current turn's tool ids. Three inputs cannot be reconstructed from the
  DB and are absent:
  - `KEEP_TOOL_IDS` / `PRESERVE_FULL_CONTEXT` from reasoning;
  - working-context retained ids;
  - the compaction focus note and the meta-prompt `+2` to keepLast.

  All of them make production stub less than the sim, not more.
- **A6. Settings.** Non-`/ideal` values: keepLast 5, tail budget 50,000 chars, hysteresis 1.15, reasoning fill ratio
  0.3. Thresholds are compared on rebuilt history + envelope, which excludes the A1 residual, as production `currChars`
  does.
- **A7. Partial-message LCP.** Inside the first differing message, the shared length is the serialized common prefix
  scaled by chars ÷ serialized length.
- **A8. No quantization in M1.** The 1,024-token minimum and 128-token cache increments are not applied.
- **A9. Record-time cap conversion.** Token caps become chars at `CHARS_PER_TOKEN` = 4 (subagent-compactor.ts:186).
- **A10. Re-compaction rule for the stable arm.** It re-compacts when raw chars exceed 1.15 × the last trigger and never
  resets per turn.
- **A11. M2 cache reach is exogenous.** M2 treats the position the provider's cache reached as independent of request
  content, mapped by message seq.

## Concerns and side findings

- **Calibration failed in both sessions, so there is no calibrated verdict.** "The data does not support GO" rests on:
  - an uncalibrated M1;
  - a post-hoc replay (M2);
  - a bound that holds only for the current stub rules.

  None of these closes the lever. A calibrated GO/NO-GO needs a session recorded with the wire-debug request log, so
  cache misses can be attributed to content or to the provider.
- **98472786f4b8 is not representative of a healthy cache.** Its only M2 pass comes from the ~fresh-only billing regime.
- **Stubs make small results bigger.** `rewriteOlderToolMessage` (subagent-compactor.ts:674-698) has no minimum-size
  gate, so stubbing small results grows them. Examples: todo_write ×8 624→1,704 chars, grep 43→172, read_file 191→321.
  Args elision already has such a gate (MIN_ELIDE_ARGS_CHARS = 256). The effect is small but always negative.
- **A record-time cap at the Codex ~10K-token reference has zero effect on these sessions,** because no tool result
  exceeds ~26K chars. A 2.5K-token cap gives −2.2 % with zero cache breaks under both models. It is cache-safe but
  small.
- **The slice arms confirm the safety concern quantitatively.** They drop up to 164 messages per call, including the
  session's first user message on 51/91 and 53/76 calls. Even so, they save only 1–9 % on 63b5.
