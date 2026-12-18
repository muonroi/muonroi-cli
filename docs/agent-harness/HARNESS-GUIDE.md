# Agent harness guide — verifying TUI features end-to-end

> Moved out of `CLAUDE.md` (2026-11-06) so it is read on demand instead of being sent on every model call.
> Project rules and the short checklists live in `AGENTS.md`. Related: `docs/agent-harness/PROTOCOL.md`, `docs/agent-harness/TRANSPORTS.md`, `docs/cost/METERED-GATE.md`, `docs/architecture/FLOW-PIPELINE.md`.

> Project context lives in `AGENTS.md`. This file is the **operating manual** for verifying TUI features end-to-end via the agent harness (`packages/agent-harness-core/`, in-repo shim at `src/agent-harness/index.ts`, MCP server at `packages/agent-harness-core/src/mcp-server.ts`).
> If you are a new agent session starting work on `muonroi-cli`, read this top-to-bottom before writing E2E tests or debugging harness failures.

## TL;DR

```powershell
# Primary path — run natively on Windows (no WSL required):
bunx vitest -c vitest.harness.config.ts run tests/harness/
```

## Self-QA workflow (UI / harness changes — IMPORTANT)

> Unit tests cover function-level logic. They DO NOT cover modal lifecycle,
> slash-menu navigation, askcard flow, focus chain, or toast levels. When you
> modify any of these surfaces you MUST also run `self-verify`.

**Watched surfaces** (pre-push hook auto-triggers Tier 1 on these):
- `src/ui/**/*.tsx`, `src/ui/**/*.ts`
- `src/self-qa/**/*.ts`
- `src/agent-harness/**/*.ts`
- `packages/agent-harness-opentui/**/*.ts`

**Tier 1 — heuristic, free, fast (~30s)**:
```powershell
bun run src/index.ts self-verify --since HEAD~1 --max 4
```
Reads git diff, finds touched Semantic IDs, drives the inner CLI through
template scenarios (textbox/button/dialog/menu/list), judges pass/fail with
rules. Emits `tests/harness/auto/*.spec.ts` for every passing scenario —
those become permanent regression specs.

**Tier 2 — LLM-in-the-loop, ~$0.01, ~30s-2min**:
```powershell
bun run src/index.ts self-verify --agentic `
  --goal "<narrate the user-visible flow you just changed>" `
  --llm "deepseek-v4-flash" --turns 8
```
Outer LLM reads the semantic tree + event tail every turn, decides next
action (type / press / wait_for / done), observes outcome. Catches
intent-vs-reality mismatches that scripted tests cannot express.

**Pre-push gate**: `.husky/pre-push` runs Tier 1 automatically when a
push touches watched surfaces. Skip with `git push --no-verify` or
`SELF_VERIFY_PRE_PUSH=0 git push`.

**PostToolUse hook (Claude Code only — other CLIs, including muonroi-cli itself, do not run it)**: `.claude/settings.json` wires
`.claude/hooks/self-qa-post-edit.cjs` to fire AFTER every Edit/Write/MultiEdit
on a watched surface — even during an interactive Claude session, before any
commit. The hook spawns Tier 1 detached so the agent doesn't block; result
lands at `.claude/self-qa-last.json` (~30s later). 60s throttle prevents
spam during rapid edits. Disable: `$env:SELF_QA_POST_EDIT="0"` or delete the
hook file. The agent can read the result file at any time to see whether its
recent edit broke a scenario.

**Tier 3 — sprint pipeline gate (default ON in local dev)**: when `/ideal`
runs, after the verification recipe PASSES, sprint-runner auto-fires Tier 1
self-verify against UI/harness surfaces touched in this sprint. A
self-verify failure downgrades the sprint verdict to FAIL so the loop
iterates again with the failure context in `verifyResult.error`.
Auto-disabled when `CI=true` or `NODE_ENV=ci`. Disable locally with
`$env:MUONROI_SPRINT_SELF_VERIFY="0"` (PowerShell) or
`MUONROI_SPRINT_SELF_VERIFY=0 bun run src/index.ts ...` (POSIX).
Module: `src/product-loop/sprint-self-verify.ts`. Hook point:
`src/product-loop/sprint-runner.ts` (after `parseVerifyResult`).

**Parallel with TUI**: self-verify spawns its own child via unique
named-pipe per pid+uuid — no conflict with a live TUI session. Run it
in a second terminal while you develop.

**EE behavioral rule**: `docs/self-qa/ee-rule-seed.json` — ingest into
`muonroi-cli-behavioral` collection so every agent (Claude / Codex /
Gemini) gets a high-confidence reminder when they touch a watched
surface.

When in doubt: if your change affects what a user SEES or CLICKS,
self-verify covers blind spots vitest cannot reach.

---

```bash
# Fallback / CI verification — run from WSL (POSIX fd 3/4 path):
wsl -d Ubuntu -- bash -lc 'cd ~/muonroi-cli && git pull && bunx vitest -c vitest.harness.config.ts run tests/harness/'
# vitest.harness.config.ts runs spec files on min(4, cpus/2) workers; if simultaneous TUI spawns hit
# idle-timeout contention under WSL, set MUONROI_HARNESS_WORKERS=1 to run them one at a time.
```

## Why this exists

The agent harness lets external CLIs (`claude`, `codex`, `gemini`) drive the TUI as a real user via structured JSON — no screenshots, no OCR.

**Transport**: POSIX uses `fd 3`/`fd 4` sidechannels; Windows uses named pipes (`\\.\pipe\muonroi-harness-{pid}-{uuid}-{in|out}`). Both paths are verified by `tests/harness/**`. The helper in `src/agent-harness/test-spawn.ts` selects the right transport automatically; spec files have no platform guards.

The WSL workflow remains documented below as a fallback for CI environments that don't support named pipes or for comparing POSIX vs Windows behaviour.

Core components (post Phase 6 multi-package split — see "Multi-framework package layout" below):
- `packages/agent-harness-core/src/protocol.ts` — `LiveFrame` / `LiveEvent` / `UINode` / `DesignSpec` (protocol v0.4.0)
- `packages/agent-harness-core/src/selector.ts` — `parseSelector`, `matchSelector` (CSS-like grammar)
- `packages/agent-harness-core/src/predicate.ts` — Zod-typed predicate evaluator
- `packages/agent-harness-core/src/driver.ts` — in-process `Driver` API
- `packages/agent-harness-core/src/mcp-server.ts` — `createMcpHarnessServer`, 16 `tui.*` tools over stdio MCP (Windows + POSIX)
- `packages/agent-harness-opentui/src/semantic.tsx` — `<Semantic id="..." role="...">` React wrapper
- `packages/agent-harness-opentui/src/reconciler-hook.ts` — `SemanticRegistry`, snapshot to `LiveFrame`
- `packages/agent-harness-opentui/src/agent-mode.ts` — Windows named-pipe + POSIX fd 3/4 transport
- `src/agent-harness/test-spawn.ts` — cross-platform spawn helper used by spec files
- `src/agent-harness/mock-model.ts` — `MockLanguageModelV3` install hook for provider-layer tests
- `src/index.ts:1905` (`.command("mcp-driver")`) — CLI wiring for `mcp-driver` subcommand
- `tests/harness/` — E2E specs (no platform guards — run on Windows and POSIX via `test-spawn.ts`)
- `tests/harness/helpers.ts` — shared `spawnHarness()` helper used by all spawn-based specs
- Imports inside this repo go through the in-repo shim `src/agent-harness/index.ts` which re-exports from `@muonroi/agent-harness-core` + `@muonroi/agent-harness-opentui`


## Workflow: verify a new TUI feature

When you add a new TUI component or behavior and want to verify it as a real user would experience it:

### 1. Add semantic instrumentation
Wrap user-visible elements with `<Semantic>`:

```tsx
import { Semantic } from "../agent-harness/semantic.js";

<Semantic id="my-feature-modal" role="dialog" name="Project picker" isModal>
  <ProjectPickerModal ... />
</Semantic>
```

Required fields: `id` (unique), `role` (from `Role` union in `protocol.ts`). Optional: `name`, `value`, `focus`, `selected`, `disabled`, `state`, `props`, `isModal`.

**Semantic is invisible** — it renders only React Context, no OpenTUI element. Zero layout/runtime cost when `agentRuntime` is unset (normal user mode).

Already wired (Phase 7, commit `8f55bbb`):
- `id="composer"` `role="textbox"` (PromptBox textarea)
- `id="status"` `role="statusbar"` (StatusBar)
- `id="log"` `role="log"` (messages scrollbox)
- `id="msg-{i}"` `role="listitem"` (each MessageView)
- `id="slash-menu"` `role="menu"` `isModal` (SlashInlineMenu)
- `toast` events on LLM error (via `agentRuntime.emitEvent`)

### 2. Write a fixture for the mock-LLM (if your feature talks to a model)

```json
// tests/harness/fixtures/llm/my-feature.json
{
  "responses": [
    { "match": "build a counter", "text": "Here is a counter:\n```ts\nlet n = 0\n```" },
    { "match": "*", "text": "Default reply" }
  ]
}
```

Match priority: exact substring first, then `*` wildcard.

### 3. Write an E2E spec following the composer pattern

Use the shared `spawnHarness()` helper (`tests/harness/helpers.ts`). It picks the
transport per platform (named pipes on Windows, fd 3/4 on POSIX — via
`src/agent-harness/test-spawn.ts`), wires frame/idle/event ingestion, seeds mock
provider keys, and gives each run a temp HOME. Specs need **no platform guard**.
Reference spec: `tests/harness/composer.spec.ts`.

```ts
// tests/harness/my-feature.spec.ts
import type { ChildProcess } from "node:child_process";
import type { Driver } from "@muonroi/agent-harness-core/driver";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnHarness } from "./helpers.js";

describe("my-feature E2E", () => {
  let proc: ChildProcess;
  let driver: Driver;
  let cleanup: () => void;

  beforeAll(async () => {
    // Options: extraArgs, env, fixturesDir, cwd (pass a fresh temp dir for
    // council/ideal specs so discovery does not scan the real repo).
    const ctx = await spawnHarness({ extraArgs: ["-k", "FAKE_KEY_FOR_TESTS", "-m", "deepseek-v4-flash"] });
    proc = ctx.proc;
    driver = ctx.driver;
    cleanup = ctx.cleanup;
    await driver.wait_for({ idle: true, timeoutMs: 15_000 });
    await driver.wait_for({ selector: "role=textbox", timeoutMs: 5_000 });
  }, 120_000);

  afterAll(() => {
    proc?.kill();
    cleanup?.();
  });

  it("renders my feature", async () => {
    driver.type("/my-feature");
    driver.press("Enter");
    await driver.wait_for({ selector: "id=my-feature-modal", timeoutMs: 5000 });
    expect(driver.query("id=my-feature-modal")?.name).toBe("Project picker");
  });
});
```

### 4. Run it

Natively on Windows (primary path) or any POSIX host:

```bash
bunx vitest -c vitest.harness.config.ts run tests/harness/my-feature.spec.ts
```

Optional POSIX cross-check from WSL (see "WSL setup" below):

```bash
wsl -d Ubuntu -- bash -lc 'cd ~/muonroi-cli && git pull && bunx vitest -c vitest.harness.config.ts run tests/harness/my-feature.spec.ts'
```

If it passes locally but the CI pipeline differs, also test on actual Linux/macOS in the matrix.

## Driver API cheat sheet

```ts
driver.snapshot()                       // current LiveFrame or null
driver.query("role=textbox")            // single UINode or null; throws if >1 match
driver.queryAll("role=listitem")        // UINode[]
driver.count("role=listitem")           // number
driver.expect("id=foo", { field: "value", op: "eq", rhs: "bar" })  // boolean
driver.press("Enter")                   // single key
driver.press_sequence(["Down", "Down", "Enter"])
driver.type("hello")                    // literal text
driver.focus("id=composer")             // dispatches __focus__:<id>; throws on ambiguous (does NOT verify)
await driver.focus_verified("id=x")     // dispatches AND verifies; {ok:false, reason:"not_focusable"|"no_match"|"ambiguous"}
                                        // `tui.focus` uses this and returns isError when focus did not actually move.
                                        // Most surfaces reject programmatic focus — drive them with press()/press_sequence().
await driver.wait_for({ idle: true, timeoutMs: 5000 })
await driver.wait_for({ selector: "role=toast", timeoutMs: 3000 })
await driver.wait_for({ all: [{ selector: "id=log" }, { idle: true }], timeoutMs: 5000 })
                                        // TUI exit / transport close: pending AND later wait_for calls reject at once
                                        // with Error("Driver transport closed") (not a timeout); a `disconnect` event
                                        // is buffered first. Pinned by tests/harness/disconnect.spec.ts.
driver.last_event("toast")              // most recent event of kind
driver.render_text()                    // ASCII debug render
```

## Event-driven E2E pattern

Instead of polling `driver.query()` in a sleep loop, subscribe to the event stream.
The canonical example is `tests/harness/events.spec.ts`.

### Core concept

The TUI emits discrete `LiveEvent` objects on the sidechannel whenever a
lifecycle boundary is crossed (route decided, council phase changed, askcard
opened, sprint stage entered, etc.). The driver buffers these in a ring (cap
1000) and delivers them to `events()` subscribers.

**Subscribe BEFORE dispatching the command** so no events are missed — though
`events()` replays all buffered events on subscribe anyway, so late-subscribe
also works.

### Reacting to modal lifecycle

```ts
// Subscribe before dispatching the command so no events are missed.
const events = driver.events(
  (e) => e.kind === "askcard-open" || e.kind === "sprint-halt"
);
driver.type("/ideal --force-council build X");
driver.press("Enter");

for await (const e of events) {
  if (e.kind === "askcard-open") {
    await driver.wait_for({ selector: "id=askcard", timeoutMs: 5_000 });
    driver.press("Enter"); // accept default
    continue;
  }
  if (e.kind === "sprint-halt") break;
}
await driver.wait_for({ selector: "id=ideal-halt-card", timeoutMs: 15_000 });
```

### Wait for a specific council phase to complete

```ts
await driver.wait_for({
  event: "council-step",
  match: (e) => e.kind === "council-step" && e.phaseKind === "synthesis" && e.state === "done",
  timeoutMs: 60_000,
});
```

### One-shot last_event check (after wait_for)

```ts
await driver.wait_for({ event: "route-decision", timeoutMs: 10_000 });
const e = driver.last_event("route-decision");
expect(e?.path).toBe("hot-path");
```

### `driver.events()` late-subscribe note

The iterator replays all events already in the buffer (cap 1000, FIFO eviction)
before streaming new ones. Subscribing after a fast event fires still captures
it — no event is lost between `spawnHarness()` and the `events()` call.

### `MUONROI_HARNESS_EVENTS` quick reference

Controls which event kinds are emitted on the sidechannel.

| Value | Effect |
|---|---|
| unset (default) | lifecycle preset — all kinds except `llm-token` |
| `lifecycle` | same as default |
| `*` or `all` | all kinds including high-volume `llm-token` |
| `llm-token,council-step` | exact comma-separated allowlist |

`llm-token` is off by default because DeepSeek Flash emits 80–120 tokens/sec —
opt in with `MUONROI_HARNESS_EVENTS=llm-token` only when you need token-level
correlation.

### `MUONROI_HARNESS_SCROLL_GEOM=1` — scroll geometry on `id=log`

Adds four props to the transcript log node, sampled outside the render pass
(agent-mode only, opt-in — it costs a timer and extra frames, so no spec that
does not ask for it is affected):

| prop | meaning |
|---|---|
| `viewportH` | scrollbox viewport height |
| `scrollHeight` | laid-out content height |
| `overflows` | `scrollHeight > viewportH` — **is there anything to scroll?** |
| `manualScroll` | opentui's `_hasManualScroll` |

**Reach for this before debugging any scroll assertion.** Without it, "the lock
did not engage" and "the transcript never overflowed" are indistinguishable, and
you will fix the wrong thing (that is exactly what happened: scroll-lock.spec was
written off as a viewport flake for weeks).

`wait_for({idle:true})` means **the agent turn finished, NOT that the UI has been
laid out**. Measured at the instant idle fired: `scrollHeight` 27 == `viewportH`
27 (`overflows:false`), with the layout only catching up ~700ms–3s later
(`scrollHeight` 91 → 175). Keys pressed in that window hit an un-laid-out box and
do nothing. Gate scroll input on the real condition instead:

```ts
await driver.wait_for({ selector: "id=log props.overflows=true", timeoutMs: 15_000 });
driver.press("PageUp");
```

### Observing a live run — DO NOT hand-roll a poller

If you are driving the TUI from an MCP client, these two calls replace every
watcher you might be tempted to write. Reach for them FIRST:

| Need | Call |
|---|---|
| Is it waiting on a human? | `tui.last_event {kind: "askcard-open"}` |
| What stage is it in? | `tui.last_event {kind: "sprint-stage"}` |
| Did it fail? | `tui.last_event {kind: "sprint-halt"}` / `{kind: "toast"}` |
| Block until X happens | `tui.wait_for {event\|selector\|idle, timeoutMs}` |
| Did it END, and how? | `tui.wait_for {event: "run-finished"}` → `tui.last_event {kind: "run-finished"}` (`outcome` names the exit) |
| Is the UI quiet? | `tui.wait_for {idle: true}` — idle means the TUI settled, NOT that the run succeeded |

`tui.last_event` reads the driver's event ring and returns the FULL payload —
the entire askcard question, not the truncated `name` that `tui.query` exposes.
`tui.wait_for` blocks server-side on the same stream; it accepts `selector`,
`idle`, or `event` (any `LiveEvent` kind), plus `all: [...]`, with `timeoutMs`
up to 600_000.

**The DB cannot answer any of the above.** `askcard-open` writes no
`interaction_logs` row, so "waiting for a human" and "hung" are the same
observation to a DB poller — a `/ideal` run once sat on an approve card for 17
minutes while a watcher reported nothing. No silence threshold fixes this:
sprint planning legitimately runs ~12 minutes writing zero rows, so a poller
tuned to catch the modal false-positives on normal work. Use the DB for
post-hoc forensics (per-speaker `duration_ms`, usage), never for liveness.

`askcard-open` covers permission approvals too: in `--permission safe` the main
agent's read_file/grep (and any worker approval) opens the "Tool approval" card and
emits `askcard-open` with `source: "tool-approval" | "worker-approval"`, `toolName`
and `preview`. A driver that answers `askcard-open` with Enter (default = Allow once,
e.g. `scripts/bench/replay-tcis.ts`) therefore proceeds instead of sitting on the card.

`/ideal` reliably stops at the **"Approve discussion plan"** askcard between
scoping and sprint 1. That is a fixed human-wait point, not a hang.

### `MUONROI_HARNESS_EVENT_LOG` — event JSONL sink (wake-at-milestone)

**On by default.** The harness appends every `LiveEvent` as one JSONL line
(`{ts, kind, event}`) to `<tmpdir>/muonroi-harness-events-<pid>.jsonl`. Set the
var on the **MCP server process** to a path to choose your own, or to `0` /
`off` / `false` / `no` to disable. `tui.capabilities` reports the resolved path
as `eventLogPath` — read it rather than recomputing the rule.

Ephemeral kinds (`toast`, `disconnect`, `stream-retry`, `model-fallback`,
`ee-timeout`, `ee-error`, `grounding-flag`) additionally carry a `visualText` snapshot
captured at emit time, so flash events aren't lost before an agent wakes.
Wiring: `event-tee.ts` + `makeLineHandler` in `mcp-server.ts`.

**This is NOT the tool for an agent driving the TUI over MCP** — that agent has
`tui.last_event` / `tui.wait_for` above and should use them. The log exists only
for watchers in a SEPARATE process, which cannot reach the in-process driver.
Reach for it for unattended long runs, not to answer "what is it doing now":

```bash
# Wakes on ANY of the requested kinds — including modal pauses (askcard-open)
# that never write a DB row, which a DB-poll monitor is blind to.
bun scripts/harness-watch.mjs "$(<path from tui.capabilities>)" \
    --kinds askcard-open,council-step,sprint-halt --max-polls 30 --poll-ms 10000
```

Run it via a background task; on a MILESTONE match it prints the event (and the
`visualText` for ephemeral kinds), on timeout a HEARTBEAT. Persistent states
(askcard, post-debate card) stay put — render them fresh on demand; only
ephemeral flashes need the embedded snapshot.

### All LiveEvent kinds (protocol version 0.4.0)

See authoritative schema in `docs/agent-harness/PROTOCOL.md` and https://docs.muonroi.com (covers 18+ kinds + `usage`, idle sentinel etc).

Commonly used: `route-decision`, `council-step` / `council-speaker`, `askcard-*`, `sprint-stage` / `sprint-halt` / `sprint-plan-committed`, `run-finished`, `toast`, `ee-timeout` / `ee-error`, `steer-inject`, `llm-done`. `llm-token` is opt-in only (very high volume).

**`run-finished` is the terminal event of a `/ideal` run — wait on it rather than
guessing.** A failing run announces itself (`sprint-halt reason=…`); before this
kind existed a run that finished FINE emitted nothing, so "approved" and "hung"
were the same observation. It fires exactly once per run, from the choke point
every subcommand returns through, and names the exit in `outcome`:
`approved` | `halted` | `error` | `threw` | `abandoned` (the consumer stopped
iterating), alongside `runId`, `subcommand`, `success`, `reason`, `sprintsRun`,
`shipped`. Block on it with `tui.wait_for {event: "run-finished"}`; read the
outcome with `tui.last_event {kind: "run-finished"}`.

For an orchestrator-role `/ideal` (the TUI main agent) the run is driven by the
host autopilot: it starts follow-up turns itself, announces each one as
`ideal-autopilot action=continue` (no human message), and ends with
`ideal-autopilot action=stop reason=…` followed by `run-finished`
(`complete` → `approved`; budget/no-progress/user/askcard stops → `halted`; a hard
error → `error`; `reason` is the stop code). Typing, Esc or `/ideal abort`
stops it (`user_*`). `/ideal status` shows the `Autopilot:` line. Specs that script
a do-nothing orchestrator and assert call counts set `MUONROI_IDEAL_AUTOPILOT=0`;
`tests/harness/ideal-autopilot.spec.ts` is the reference for driving it.

## Selector grammar quick reference

```
role=textbox                    # exact match
name~="Council"                 # case-insensitive substring
name*="Co.*l$"                  # regex
focus                           # flag (also: selected, disabled)
[index=0]                       # positional within siblings
role=dialog >> role=button      # child combinator
role=listitem name="OK"         # multiple terms AND together
```

Field names: `id`, `role`, `name`, `value`, `state`, `props.<key>` (dotted nested access). Plus flags: `focus`, `selected`, `disabled`.

## MCP path (external agent driving the TUI)

```bash
bun run src/index.ts mcp-driver         # boots stdio MCP server, advertises 16 tools (incl. changes_since)
```

Add to your MCP client config (Claude Desktop / Cursor / etc.):
```json
{
  "mcpServers": {
    "muonroi-harness": {
      "command": "bun",
      "args": ["run", "/path/to/muonroi-cli/src/index.ts", "mcp-driver"]
    }
  }
}
```

Then drive via tool calls: `tui.start`, `tui.snapshot`, `tui.press`, `tui.type`, `tui.query`, `tui.wait_for`, `tui.expect`, `tui.last_event`, `tui.stop`.

`tui.start` security boundary (enforced before any spawn):
- argv allowlist: `--agent-<name>[=<v>]`, `--mock-llm[=<dir>]`, `--profile=<id>`, `--session=<id>`. Matching is **per-token and whole**, so a flag's value never rides in the next `args` element — `["--mock-llm", "<dir>"]` is rejected on `<dir>`; write `--mock-llm=<dir>` or pass the `mockLlmDir` input. Anything else → `{error: "argv_rejected", bad, index, message, allowed, callExamples}`. **Do not restate the rule anywhere**: it is declared once in `packages/agent-harness-core/src/argv-contract.ts`, the enforced regex is assembled from it, and `tui.capabilities` publishes it as `argv` so an agent with no repo access can build a valid call. Drift is pinned by `packages/agent-harness-core/__tests__/argv-contract.spec.ts`.
- env strip: `NODE_OPTIONS`, `BUN_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, `LD_AUDIT`, `NODE_PATH` removed
- cwd containment: `realpathSync` against `homedir()` or repo root
- cwd extra roots (opt-in, default-deny preserved): set env `MUONROI_HARNESS_EXTRA_ROOTS` (OS-path-list or comma-separated) **or** create `.muonroi-harness-roots.json` (`{ "roots": [...] }`, gitignored) at repo root to also allow dogfooding sibling ecosystem repos (e.g. `D:\sources\Core\*`). Clean checkouts have neither → identical to home+repo-only. Implemented in `packages/agent-harness-core/src/mcp-server.ts` (`loadExtraRoots`)
- mock-llm path: must resolve inside repo root
- Windows: **supported** via named-pipe transport (`packages/agent-harness-opentui/src/agent-mode.ts:80`, the `win32` named-pipe branch); the legacy `windows_unsupported` guard is no longer emitted
- Permission modes (safe / auto-edit / yolo) + shuru sandbox now emit mandatory audit events (yolo-override, permission-override, shuru wraps with redacted cmd) to decision-log; review via `usage security-audit --since 7d`. See AGENTS.md "Permission Mode Threat Model" and 01-security-hardening-PLAN.md:134-150.

## WSL setup (one-time)

See the one-time WSL + bun install steps in `docs/agent-harness` notes or the spike docs. Key points:

- Install bun *inside* WSL (user-local via npm prefix).
- Clone a Linux-side checkout (`~/muonroi-cli`) — do **not** run harness tests over `/mnt/d` bind mount (wrong native modules).
- Always `git pull` before harness runs in WSL.

Full commands are in git history / previous Claude sessions or `scripts/wsl-test-harness.sh`.

## Known caveats (read before debugging "test failures")

1. **`composer.spec.ts` asserting `query("focus")`** can fail on a fresh WSL clone because the API-key modal grabs focus when no key is configured. The composer Semantic is correctly wired but reports `focus: undefined`. Either pre-seed a key (`bun run src/index.ts -k FAKE -m gpt-4o-mini --smoke-boot-only` won't persist it; need keychain) or relax the test to assert role only. (The api-key modal spec itself is fully un-skipped — see commit `62ec65a` wiring `MUONROI_TEST_NO_KEYCHAIN=1`.)

2. **`council-flow.spec.ts`, `askcard.spec.ts`, `ideal.spec.ts` council/loop E2E — NOW UN-SKIPPED (2026-06-15).** The old blocker was misattributed to "orchestrator rejects mock JSON". The real cause was that these specs spawned in the **repo root**, so the `/ideal` discover phase (and `/council` conversationContext snapshot) scanned the large muonroi-cli repo — a slow, highly-variable cost (28s..>40s) that raced the 30s timeout. Fix: spawn in a **fresh greenfield temp cwd** (`spawnHarness({ cwd })`) so the scan is instant; the `council_question` / `product_status_card` / `council_phase` chunks then surface in <1s, deterministically (measured 463/476/476ms across 3 runs). `/ideal` specs also pass `--force-council` to force the council/loop path (greenfield + low-complexity otherwise routes to hot-path). Secondary: `createMockModel` now implements `doGenerate` (`src/agent-harness/mock-model.ts`) so the debate-planner's `generateObject` no longer throws "Not implemented" — it returns `{}` by default → debate-planner falls through to its fallback plan; supply a `generate` fixture field for the happy path.

3. **`scroll.spec.ts`, `modal-focus.spec.ts`** have `it.todo` stubs documenting features the TUI doesn't yet expose (props.scrollTop on a scrollable listbox, modal focus restore). `error-states.spec.ts` was un-skipped in commit `96ae341` and is now active.

4. **`cost-leak-f1-tui.spec.ts:47` is `it.skip`** — the `openai.promptCacheKey` branch in `src/orchestrator/orchestrator.ts` is not exercised because the mock-llm path uses a deepseek model id. Fix requires threading a provider-id override through `--mock-llm` so the mock claims the openai provider while still being routed through `resolveModelRuntime`.

5. **Frame timing**: `addPostProcessFn` fires at targetFps (~60Hz) even without React changes. The harness dedupes via hash. If you see suspiciously many duplicate `LiveFrame` lines in fd3, the dedup may have broken — see spike-0a-findings.md.

6. **Windows native fd3/4**: bun's `spawn` accepts `stdio: [..., "pipe", "pipe"]` on Linux/macOS but fails on Windows. The harness now uses **named pipes** (`\\.\pipe\muonroi-harness-{pid}-{uuid}-{in|out}`) on Windows transparently — `tui.start` no longer returns `windows_unsupported`. Implementation: `packages/agent-harness-opentui/src/agent-mode.ts:80` (child side) + `src/agent-harness/test-spawn.ts` (parent side).

7. **Skip ratio policing**: `bun run lint:harness-skips` audits every `.skip` / `.todo` in `tests/harness/**` against `scripts/.harness-skips-allow.json`. Default threshold 40% (warn-only); `lint:harness-skips:strict` exits non-zero in CI when the ratio is exceeded or a new skip is added without an allowlist entry.

## Headless verification (no TUI, no terminal)

Useful for quick smoke when you don't need to observe the UI:

```bash
# Real LLM headless prompt (needs API key)
bun run src/index.ts -p "Reply: PONG" -m "deepseek-ai/DeepSeek-V4-Flash" -k "$SF_KEY" --format text

# Boot-only smoke (no provider call, no keychain)
bun run src/index.ts --smoke-boot-only

# MCP protocol smoke (Windows-compatible)
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"v","version":"0"}}}\n{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tui.capabilities","arguments":{}}}\n' | bun run src/index.ts mcp-driver
```


## Verifying provider-layer behavior with the mock model (H1)

Use `installMockModel` + `textOnlyStream` / `toolCallStream` from `src/agent-harness/mock-model.ts` + `shouldDropParam` + recording helpers to assert provider call shape *before* real tokens.

See `tests/harness/cost-leak-*.spec.ts` and `tests/harness/recording.ts` for patterns. Always `loadCatalog()` in beforeAll. Prefer `shouldDropParam(runtime, "maxOutputTokens")` over inlining `unsupportedParams`.

Key env caps (and their Phase targets) are documented in `src/orchestrator` and usage forensics. Full coverage table and anti-patterns in git history / previous sessions.


## Multi-framework package layout

Harness is split (Phase 6):

- `@muonroi/agent-harness-core` — protocol, driver, selector, predicate (framework agnostic)
- `@muonroi/agent-harness-opentui` — OpenTUI `Semantic` + reconciler + agent-mode (used here)
- `@muonroi/agent-harness-react` + `-angular` — adapters for other UI frameworks

Shim at `src/agent-harness/` re-exports for in-repo use. See per-pkg READMEs in `packages/`.

## References

- `docs/superpowers/specs/2026-05-14-agent-harness-design.md`
- `docs/superpowers/plans/2026-05-14-agent-harness.md`
- `docs/agent-harness/PROTOCOL.md`, `TRANSPORTS.md`
- Protocol schema: `docs/agent-harness/PROTOCOL.md`, `docs/agent-harness/schema.json`
- Transport spec: `docs/agent-harness/TRANSPORTS.md`
- Spike findings: `docs/agent-harness/spike-0a-findings.md` (OpenTUI hook), `spike-0c-findings.md` (POSIX stdio), `spike-0d-mcp-sdk.md` (MCP SDK API)
