# HTTP 400 repair handoff

## Status

The repairs are implemented in `D:\sources\Core\muonroi-cli`. The original
handoff file was absent from this checkout and has been recreated from the
supplied plan and available evidence. The full unit and harness suites passed
for the original two repairs. The later Anthropic thinking recovery passed
focused offline verification, independent review, typecheck and build.

## OpenAI Responses function-call replay

Session `5bc8e7fc1bc0` has two worker manifests, `quiet-amber-fox` and
`lively-silver-wolf`, with HTTP 400 errors for a `function_call` whose required
`reasoning` item was missing. `debug.log` also records this error. The manifests
and log do not expose the original requests, so the exact transformation that
caused the historical errors remains unverified.

The old compactor reproducibly removed provider reasoning while retaining its
function call. The local mock reproduced that payload through AI SDK `6.0.169`
and `@ai-sdk/openai` `3.0.54` in both stored and stateless modes. The shared
filter in `src/orchestrator/subagent-compactor.ts` now preserves the reasoning
part, its position and its metadata when it carries a replay item ID,
encrypted content, a signature or redacted data. The old-turn path and both
tail modes use this filter. Reasoning without replay metadata remains eligible
for removal.

The existing ceiling fitter still reports `fitted: false` when a history with
protected reasoning exceeds its budget. The hard-ceiling regression wraps a
mock model with the production gate and confirms that transport is never
invoked above the hard threshold. That assertion uses the existing token
estimator. Opaque replay metadata is checked separately for preservation and
wire serialization. [OpenAI function-calling guide](https://developers.openai.com/api/docs/guides/function-calling)

## Anthropic tool input schema

The supplied report names `tools.9`. Worker `brisk-copper-sparrow` reported the
same rejection at `tools.8` and captured no tool calls. The outbound tool-index
mapping was unavailable. A local regression enumerated the instantiated native
registry and identified root `anyOf` on `task`, `delegate`, and
`retrieve_tool_result`. Those schemas now rely on the existing execution-time
checks for the cross-field requirements. The nested `read_file` union and
normal required fields remain in the registry. [Claude custom tool schema constraints](https://platform.claude.com/docs/en/managed-agents/self-hosted-sandboxes-custom-tools)

## Anthropic thinking prefix mismatch in session `13460c6efe2c`

The stored session uses Claude Fable. The read-only transcript inspection shows
signed thinking at sequences 4 and 6, followed by an errored user turn at
sequence 7. The reported provider error names `messages.3.content.0` and says
the replayed thinking was bound to different system and earlier messages. The
original outbound requests were unavailable for comparison.

The normal Anthropic CLI transport now handles this precise HTTP 400 by
retrying once with the named thinking block and any dependent thinking removed.
If the returned position cannot be mapped to the outgoing block array, the
corrected request omits all thinking blocks. The retry preserves text, tool
calls and tool results. Stored messages remain intact, so a later request may
need the same recovery. Other signature errors and a failed retry surface to
the caller. The regression uses the real SDK stream with a fake HTTP transport.
[Claude thinking prefix recovery](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation)

## Offline verification

| Command or check | Result |
|---|---|
| Registry routing, hydration and storage regressions | Baseline exit 1 with all three incompatible roots identified. Patched run exit 0, 44 passed. |
| Compaction, ceiling and Responses wire regressions | Baseline exit 1, 5 failing regressions. The wire fixture showed the function call and output surviving without the required reasoning item in both storage modes. |
| `bunx vitest run src/orchestrator/subagent-compactor.spec.ts src/orchestrator/__tests__/subagent-ceiling-fit.test.ts src/providers/__tests__/anthropic-thinking-replay.test.ts src/tools/registry-task-routing.test.ts src/tools/registry-hydration-tools.test.ts src/storage/__tests__/tool-evidence-index.test.ts` | Exit 0, 92 passed. |
| `bun run typecheck` | Exit 0 after the final provider change. |
| `bun run build` | Exit 0 with all three production fixes. |
| `bun dist/src/index.js --version` with an isolated `MUONROI_CLI_HOME` | Exit 0, version `1.11.1`. The compiled files contain both edits. |
| `bun run lint:semantic` | Exit 0. |
| `bun run lint:harness-skips` | Exit 0. Reports two existing unallowlisted skip sites in `plan-resume-halt.spec.ts`. |
| `bunx vitest run` | Native retry exit 0. 10,687 passed, 14 skipped, 2 todo across 1,114 files. Initial sandbox run interrupted after TUI startup failures. |
| `bunx vitest -c vitest.harness.config.ts run tests/harness/` | First native run exit 1. 333 passed, 2 failed, 16 skipped, 3 todo. Both failures were selector timeouts in `scroll-lock.spec.ts`. |
| `bunx vitest -c vitest.harness.config.ts run tests/harness/scroll-lock.spec.ts` | Exit 0 on both a clean `5cc6bfdb` snapshot and the patched workspace, 2 passed each. The full-suite timeouts did not reproduce in isolation. |
| `bunx vitest -c vitest.harness.config.ts run tests/harness/ --reporter=verbose` | Exit 0 before the later Anthropic prefix recovery. 335 passed, 16 skipped, 3 todo. Both scroll-lock tests passed. |
| `bunx vitest run src/providers/__tests__/anthropic-thinking-replay.test.ts` before prefix recovery | Exit 1. Missing recovery reproduced in two of seven tests; unrelated signature rejection behaved as expected. |
| Final focused provider, compactor, registry and storage test selection | Exit 0, 114 passed across 8 files, including streaming prefix recovery and the ambiguous-position case. |
| Independent review | No blocking findings. Original fixes had 88 independent focused passes. The prefix-recovery review had 15 focused passes before the ambiguous-position test was added. |

The initial sandbox runs were interrupted after Bun failed to load the OpenTUI
native module with `EPERM`, before its TUI child could connect to the harness.
The native runs accessed that dependency with live provider mode disabled.

## Restart and resume

The workspace build contains all three fixes. Launch the built CLI with
`bun D:\sources\Core\muonroi-cli\dist\src\index.js --session 13460c6efe2c`.
Use the session's usual working directory when resuming it. The `muonroi-cli.exe`
found on `PATH` points to the separate Bun global install.

Live provider acceptance and session resume are unverified. Test a new
multi-step tool sequence that reaches compaction and exercise the ceiling path
in a controlled run. Histories that already lack a required reasoning item
remain affected. The patch preserves existing reasoning during new compaction
passes and cannot reconstruct missing provider data.
