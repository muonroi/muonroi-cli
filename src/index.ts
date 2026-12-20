#!/usr/bin/env bun
// Install diagnostics before loading any CLI feature.
import "./utils/logging-bootstrap.js";

import { readFileSync } from "node:fs";
import { InvalidArgumentError, program } from "commander";
import { createInterface } from "readline";

// Version is generated at build time by scripts/sync-version.cjs from
// package.json. Inlining as a constant avoids three failure modes:
//   - Node ESM rejecting `import pkg from "../package.json"` without assertion
//   - bun --compile virtual fs not resolving readFileSync paths
//   - Stripping package.json from published files list
import { PACKAGE_DESCRIPTION, PACKAGE_VERSION } from "./generated/version.js";
import { appendCrashLog } from "./utils/crash-log.js";
import { formatRejection } from "./utils/format-rejection.js";
import { installStderrMirror, restoreStderrMirror } from "./utils/stderr-mirror.js";

const packageJson = { version: PACKAGE_VERSION, description: PACKAGE_DESCRIPTION };

import { hydrateChatEnvFromKeychain } from "./chat/chat-keychain.js";
import { breadcrumb, getLastBreadcrumb } from "./council/crash-breadcrumb.js";
import { bootstrapBackgroundWorkerEE } from "./ee/intercept.js";
import { setRenderSink } from "./ee/render.js";
import {
  type CouncilAnswersFile,
  type CouncilAutoAnswerer,
  createHeadlessCouncilAutoAnswerer,
  handleCouncilChunk,
  parseCouncilAnswersFile,
} from "./headless/council-answers";
import {
  createHeadlessJsonlEmitter,
  createHeadlessTextEmitter,
  type HeadlessOutputFormat,
  isHeadlessOutputFormat,
  renderHeadlessPrelude,
} from "./headless/output";
import { executeEventHooks } from "./hooks/index.js";
import { normalizeModelId } from "./models/registry.js";
// Plan 00-07: boot-order modules — AbortContext + PendingCallsLog (TUI-01, TUI-03, TUI-04).
import { createAbortContext } from "./orchestrator/abort.js";
import {
  completeDelegation,
  delegationFailureKind,
  failDelegation,
  loadDelegation,
  noteDelegationProgress,
} from "./orchestrator/delegations";
import { Agent } from "./orchestrator/orchestrator";
import { createPendingCallsLog } from "./orchestrator/pending-calls.js";
import { withStreamRetry } from "./orchestrator/retry-stream.js";
import { resolveWorkerCacheSeedMode, workerPromptCacheSeed } from "./orchestrator/worker-cache-seed.js";
import { loadKeyForProvider, setKeyForProvider } from "./providers/keychain.js";
import { hasOAuthForModel, resolveKeyForModel, resolveStartupApiKey } from "./providers/model-auth.js";
import { detectProviderForModel } from "./providers/runtime.js";
import type { ProviderId } from "./providers/types.js";
import { loadConfig } from "./storage/config.js";
import { loadUsage } from "./storage/usage-cap.js";
import { startScheduleDaemon } from "./tools/schedule";
import type { StreamChunk } from "./types/index.js";
import { setCostLogAttribution } from "./usage/cost-log.js";
import { processAtMentions } from "./utils/at-mentions.js";
import { runScriptManagedUninstall } from "./utils/install-manager";
import { setLogHostContext } from "./utils/log-context.js";
import { forwardToTerminal, logger } from "./utils/logger.js";
import { installConsoleLogging } from "./utils/logging-host.js";
import { type PermissionMode, parsePermissionMode } from "./utils/permission-mode.js";
import {
  formatSkippedModelPinNotice,
  getApiKey,
  getBaseURL,
  getCurrentModel,
  loadUserSettings,
  takeSkippedModelPin,
} from "./utils/settings";
import { runUpdate } from "./utils/update-checker";
import { reportRetryNotice, setRetryReporter } from "./utils/visible-retry.js";
import { buildVerifyPrompt, getVerifyCliError } from "./verify/entrypoint";

// Hydrate chat secrets (no-op now: secrets live in the environment/env-store)
await hydrateChatEnvFromKeychain();

const exitCleanlyOnSigterm = () => {
  process.exit(0);
};

process.on("SIGTERM", exitCleanlyOnSigterm);

// Set true while the interactive TUI owns the terminal (raw mode + alternate
// screen). When it is mounted, writing to stdout/stderr corrupts OpenTUI's
// framebuffer and a process.exit(1) tears the whole UI down — surfacing to the
// user as "kicked out of the TUI". A single stray unhandledRejection (e.g. a
// slash handler whose DB read throws and rejects with no .catch) must not be
// allowed to do that; while _tuiActive is set we record a crash event and keep the
// process alive. Headless / CLI paths keep the original fail-fast behaviour.
let _tuiActive = false;

// ── B5 (G4) — capture stderr while the TUI owns the terminal ────────────────
// Implementation + the precise limits of what a JS-level tee can and cannot see
// (it does NOT see a native V8/JSC fatal) live in src/utils/stderr-mirror.ts.
export function setTuiActive(active: boolean): void {
  _tuiActive = active;
  (globalThis as Record<string, unknown>).__muonroiTuiActive = active;
  try {
    installConsoleLogging();
    restoreStderrMirror();
    installStderrMirror(active ? "tui" : "headless");
    logger.file("info", "cli", active ? "tui.start" : "tui.end");
  } catch (err) {
    // Diagnostics must never take the TUI down.
    appendCrashLog(
      "STDERR_MIRROR",
      `[index] setTuiActive mirror toggle failed: ${(err as Error)?.message ?? String(err)}`,
    );
  }
}

// Moved to src/utils/crash-log.ts so the sink can be covered by a test that
// reads the written bytes back — importing THIS file runs `program.parse()`.
// Re-exported so existing importers (src/ui/app.tsx, src/ui/slash/export.ts)
// keep resolving it from here.
export { appendCrashLog };

/**
 * Arm the event-loop freeze diagnostics for this TUI session.
 *
 * Every existing hang guard in this codebase (provider stall watchdog, turn
 * watchdog) is driven by a timer, so all of them are blind to a blocked event
 * loop — a timer cannot fire while the JS thread is stuck. Measured live
 * 2026-07-16 (session 90c3ff533826): the TUI froze 304.5s, input replayed on
 * recovery, and the 120s stall watchdog only rescued the turn 6.7s AFTER the
 * loop came back. This closes that blind spot: the monitor reports the block
 * once the loop frees up, and — when armed — the CPU profiler supplies the
 * stack captured DURING it.
 *
 * Best-effort: never let diagnostics break the CLI.
 */
async function startFreezeDiagnostics(): Promise<void> {
  try {
    const { getLoopBlockThresholdMs, isLoopProfileEnabled } = await import("./utils/settings.js");
    const { startEventLoopMonitor } = await import("./utils/event-loop-monitor.js");
    const { logger } = await import("./utils/logger.js");

    const thresholdMs = getLoopBlockThresholdMs();
    if (thresholdMs <= 0) return;

    const profiler = isLoopProfileEnabled()
      ? await (await import("./utils/loop-profiler.js")).createLoopProfiler()
      : null;

    if (profiler) {
      // Bound segment size. Loop-driven ON PURPOSE: it cannot rotate during a
      // block, so the segment covering a freeze survives to be captured.
      const rotateTimer = setInterval(() => profiler.rotate(), 30_000);
      (rotateTimer as unknown as { unref?: () => void }).unref?.();
    }

    logger.info("cli", `[freeze] diagnostics armed (threshold ${thresholdMs}ms)`, {
      thresholdMs,
      profiler: profiler ? "on" : "off",
    });

    startEventLoopMonitor({
      thresholdMs,
      onBlock: (block) => {
        logger.warn(
          "cli",
          `[freeze] event loop blocked for ${block.blockedMs}ms — UI was frozen and no timer could fire`,
          {
            blockedMs: block.blockedMs,
            breadcrumb: block.breadcrumb,
            detectedAt: block.detectedAt,
            profiler: profiler ? "armed" : "off (set MUONROI_LOOP_PROFILE=1 for the culprit stack)",
          },
        );
        if (!profiler) return;
        void profiler
          .capture(block.breadcrumb ?? "unknown")
          .then((res) => {
            if (res) {
              // The leaf is usually a native primitive (`now`, a regex step) —
              // true but useless as a headline. Lead with the first frame that
              // has a file:line, i.e. OUR code.
              const suspect = res.hotStack.find((f) => !f.endsWith("(native)")) ?? res.hotStack[0];
              logger.warn("cli", `[freeze] blocked in: ${suspect ?? "(unattributed)"}`, {
                hotStack: res.hotStack,
                file: res.file,
                blockedMs: block.blockedMs,
              });
            }
          })
          .catch((err) => {
            logger.error("cli", `[freeze] profile capture failed: ${(err as Error)?.message}`, { error: err });
          });
      },
    });
  } catch (err) {
    // Diagnostics must never take the CLI down with them.
    appendCrashLog("FREEZE_DIAG", err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
}

process.on("uncaughtException", (err) => {
  appendCrashLog("UNCAUGHT", err.stack || err.message);
  forwardToTerminal(() => console.error("Fatal:", err.message));
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  const msg = formatRejection(reason);
  appendCrashLog("REJECTION", msg);
  // TUI mounted → do NOT corrupt the framebuffer with console.error and do NOT
  // exit. The rejection is logged; the renderer stays up so the user keeps
  // their session (see slash-dispatch .catch handlers in app.tsx, which also
  // surface the failure in-band).
  if (_tuiActive) {
    return;
  }
  forwardToTerminal(() => console.error("Unhandled rejection:", msg));
  process.exit(1);
});

// ── B4 (G3) — record that the process ENDED ─────────────────────────────────
// The measured crash left no exit record of any kind: the old crash log
// has no entry for the day, consistent with neither `uncaughtException` nor
// `unhandledRejection` having fired. Only sync work is legal in an `exit`
// handler, which is exactly what a breadcrumb append is.
//
// CAVEAT, already known in this file (see the mock-recording dump wiring
// further down): on Windows + bun, `process.on("exit")` callbacks have been
// observed NOT to run when `process.exit()` is called from deep async chains.
// So this record is confirmatory, not the primary evidence — the always-on
// breadcrumb trail is. An exit record that is MISSING while breadcrumbs exist
// is itself a signal: the process did not leave through a JS exit path.
process.on("exit", (code) => {
  const last = getLastBreadcrumb();
  breadcrumb("process.exit", {
    exitCode: code,
    tuiActive: _tuiActive,
    lastMarker: last?.marker ?? null,
    lastMarkerAtMs: last?.tMs ?? null,
    lastMarkerPhase: (last?.phase as string | undefined) ?? null,
  });
});

// Signal handlers. IMPORTANT: attaching ANY listener for a signal suppresses
// the runtime's default terminate action for it. To keep behaviour byte-identical
// we re-raise the signal after removing ourselves WHEN WE ARE THE ONLY LISTENER
// — i.e. when nobody else has deliberately taken the signal over. With the TUI
// mounted, the abort-only SIGINT handler registered before mountTUI is a second
// listener, so we correctly leave it alone and the session survives Ctrl+C.
// Conventional 128+signum exit codes; the mock-recording wiring further down
// this file already uses 130/143 for SIGINT/SIGTERM, so this matches.
const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGQUIT: 131,
  SIGTERM: 143,
  SIGBREAK: 149,
};

const SIGNALS_FOR_PLATFORM: NodeJS.Signals[] =
  process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

for (const sig of SIGNALS_FOR_PLATFORM) {
  const handler = (): void => {
    const last = getLastBreadcrumb();
    breadcrumb("process.signal", {
      signal: sig,
      tuiActive: _tuiActive,
      otherListeners: Math.max(0, process.listenerCount(sig) - 1),
      lastMarker: last?.marker ?? null,
      lastMarkerAtMs: last?.tMs ?? null,
    });
    if (process.listenerCount(sig) === 1) {
      // We are the ONLY listener, so we are the reason the runtime's default
      // terminate did not happen — a diagnostic must never turn a killable CLI
      // into an unkillable one. Exit with the conventional 128+signum code.
      // (Re-raising via `process.kill(self, sig)` was measured on Windows to
      // TerminateProcess immediately without even delivering to the listener,
      // so it is not a faithful "restore the default" either.)
      process.exit(SIGNAL_EXIT_CODES[sig] ?? 1);
    }
  };
  try {
    process.on(sig, handler);
  } catch (err) {
    // Not every signal name is valid on every platform; a rejected registration
    // must not stop the CLI from booting.
    appendCrashLog("SIGNAL_REGISTER", `[index] cannot listen for ${sig}: ${(err as Error)?.message ?? String(err)}`);
  }
}

// ── EE render sink wiring (CQ-16a) ─────────────────────────────────────────
// Single-orchestrator-at-a-time invariant holds (no multi-session concurrency in v1.6).
// Sink routes experience_warning chunks into the active orchestrator's chat stream.
// When no active stream (headless / idle): drop silently — never leak to stderr in TUI.
let _activeEeYield: ((chunk: StreamChunk) => void) | null = null;

export function setActiveEeYield(fn: ((chunk: StreamChunk) => void) | null): void {
  _activeEeYield = fn;
}

setRenderSink((lineOrChunk) => {
  if (!_activeEeYield) return; // drop silently when no TUI active
  const chunk: StreamChunk =
    typeof lineOrChunk === "string"
      ? { type: "experience_warning" as StreamChunk["type"], content: lineOrChunk }
      : lineOrChunk;
  _activeEeYield(chunk);
});

/**
 * First-run wizard: prompts for API key interactively when none is configured.
 * Output goes to stderr so it doesn't pollute piped stdout.
 * Returns the trimmed key or null if user cancels / stdin is not a TTY.
 */
// Provider console URLs are sourced from providers/capabilities.ts via ProviderCapabilities.consoleSignupURL().

async function startInteractive(
  apiKey: string | undefined,
  baseURL: string,
  model: string | undefined,
  maxToolRounds: number,
  batchApi: boolean,
  session?: string,
  initialMessage?: string,
  permissionMode: PermissionMode = "safe",
  injectHalt = false,
  injectHaltSprint = false,
) {
  // ── Plan 00-07 boot order ──────────────────────────────────────────────────
  // 1. redactor.installGlobalPatches() — already at top of file (line 6).
  // 2. loadConfig + loadUsage (validates storage paths, logs usage cap state).
  const [config, usage] = await Promise.all([loadConfig(), loadUsage()]);
  void config; // Phase 0: plumbed but not yet surfaced in TUI status bar (TUI-05, Phase 1).
  void usage; // Phase 0: same — cap guard will gate on this in plan 00-06+ / Phase 1.

  // 3. Load API key for the active provider — enrolls into redactor.
  let activeModel: string;
  try {
    activeModel = getCurrentModel();
  } catch (err) {
    exitBootError(err);
  }
  const activeProvider = detectProviderForModel(activeModel);
  const providerKey = await loadKeyForProvider(activeProvider).catch(() => undefined);
  void providerKey; // Agent also loads key internally; this run is for early redactor enrollment.

  // Web-research migration prompt — runs once per install for existing users
  // who never saw the first-run wizard's research step. Skip in non-interactive
  // mode (--prompt, --verify, headless harnesses).
  if (process.stdin.isTTY) {
    try {
      const { loadUserSettings } = await import("./utils/settings.js");
      if (loadUserSettings().webResearchPrompted !== true) {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        const ask = (q: string): Promise<string> => new Promise((resolve) => rl.question(q, (a) => resolve(a)));
        try {
          const { runResearchMigrationPrompt } = await import("./mcp/research-onboarding.js");
          await runResearchMigrationPrompt({
            askChoice: ask,
            askText: ask,
            log: (m) => process.stderr.write(m),
          });
        } finally {
          rl.close();
        }
      }
    } catch (err) {
      console.warn(`\nWarning: research migration prompt failed: ${(err as Error).message}`);
    }
  }

  // 5-6. createPendingCallsLog + createAbortContext — wired before Agent so
  //       the Agent receives them via AgentOptions (Pitfall 9, TUI-04).
  //   Session ID is not available until Agent opens SQLite; use a stable
  //   pre-session sentinel "pre-session" for the pending-calls log.
  //   After Agent is constructed we promote to the real session ID.
  const orchestratorAbort = createAbortContext();

  // 7. SIGINT handler — must be registered BEFORE mountTUI so Ctrl+C fires
  //    abort before OpenTUI's own handler chains.  The handler is non-blocking:
  //    it only sets the abort signal; OpenTUI's teardown flushes terminal state
  //    on its own reconciler path.
  process.on("SIGINT", () => {
    orchestratorAbort.abort("SIGINT");
    // OpenTUI will receive its own SIGINT / Ctrl+C via exitOnCtrlC:false;
    // onExit below handles the cleanup sequence.
  });

  // ── Construct Agent (opens SQLite, loads transcript, wires abort + pending) ─
  // PendingCallsLog: use session selector as provisional ID; Agent will have
  // the real session ID after construction.
  const provisionalSessionId = session ?? "latest";
  const pendingCalls = createPendingCallsLog(provisionalSessionId);
  // Reconcile any orphaned .tmp files from a prior crash (Pitfall 9).
  const reconciled = await pendingCalls.reconcile();
  if (reconciled.abandoned > 0) {
    console.warn(`[muonroi-cli] reconciled ${reconciled.abandoned} abandoned tool calls from prior session`);
  }

  const { warmMcpClients } = await import("./mcp/client-pool.js");
  const { loadMcpServers } = await import("./utils/settings.js");
  await warmMcpClients(loadMcpServers(), !session);

  // Register a factory for every credentialed provider, not just the session's.
  // A model resolved for another provider (compaction, classify, a sub-agent,
  // a mode-specific model) can then be routed to ITS OWN endpoint instead of
  // being POSTed to the session provider's — the 404 in session 0c6728ba1a25
  // (`gpt-5.4` → api.x.ai) existed only because the openai factory this
  // redirect needs had never been built. Best-effort: never blocks boot.
  const { warmProviderFactories } = await import("./providers/warm.js");
  await warmProviderFactories();

  let agent: Agent;
  try {
    agent = new Agent(apiKey, baseURL, model, maxToolRounds, {
      session,
      batchApi,
      abortContext: orchestratorAbort,
      pendingCalls,
      permissionMode,
      // The TUI's primary agent owns the status bar's session total (not Telegram agents).
      ownsSessionCost: true,
      // Only this agent is re-woken by the TUI background-job poll, so only it may end a turn after a dispatch.
      hasWakePoll: true,
    });
  } catch (err) {
    exitBootError(err);
  }
  // ── /Plan 00-07 boot order ────────────────────────────────────────────────

  const { createCliRenderer } = await import("@opentui/core");
  const { createRoot } = await import("@opentui/react");
  const { createElement } = await import("react");
  const { App } = await import("./ui/app");
  const { relaunchWithSession } = await import("./ui/utils/relaunch");

  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    // On-demand renders (requestRender) are already capped by maxFps (default
    // 60). targetFps (default 30) only sets the cadence of OpenTUI's live loop,
    // which runs while a live renderable or a requestAnimationFrame callback is
    // active; 60 keeps those frames in step with the 16 ms stream tick
    // (STREAM_TICK_MS).
    targetFps: 60,
    // OpenTUI defaults openConsoleOnError:true — its process-level
    // unhandledRejection/uncaughtException handler then calls console.show(),
    // which focuses the debug console overlay and captures ALL keypresses.
    // The overlay's keybindings have no hide/close action, so a stray rejection
    // (e.g. a provider dropping a streaming socket) traps the user in a console
    // they cannot dismiss. We surface errors in-band instead — keep it off.
    // Toggle it deliberately with F12 (wired below).
    openConsoleOnError: false,
    // We manage SIGINT ourselves (orchestrator abort → agent cleanup → renderer destroy).
    // Prevent OpenTUI from registering its own SIGINT/SIGTERM handler which would
    // call renderer.destroy() prematurely and race with our orderly shutdown.
    exitSignals: [],
    // Lets terminals (Kitty, iTerm2, WezTerm, …) report Command as `super` on KeyEvent — needed for ⌘C in the TUI.
    useKittyKeyboard: {
      disambiguate: true,
      alternateKeys: true,
    },
  });

  // Agent-mode: hand the renderer to the harness so it can snapshot the ACTUAL
  // rendered cell grid (colors + attributes) via VisualFrame, not just the
  // semantic tree. No-op outside agent-mode (runtime undefined).
  {
    const agentRt = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { attachRenderer?: (r: unknown) => void }
      | undefined;
    agentRt?.attachRenderer?.(renderer);
  }

  // The TUI now owns the terminal — route fatal-handler behaviour away from
  // process.exit(1) (see the unhandledRejection handler above). Cleared in
  // restoreTerminalSync() the moment we begin tearing the terminal back down.
  setTuiActive(true);

  // Armed only once the TUI owns the terminal: this hunts a freeze of the
  // interactive session, and the logger only routes to the application log (instead of
  // stdout, which would corrupt the framebuffer) once the TUI is active.
  await startFreezeDiagnostics();

  // Deliberate debug-console toggle. With openConsoleOnError:false the overlay
  // never auto-pops, so F12 is the ONLY way in — and, crucially, back out:
  // console.toggle() hides it when it is visible+focused, so it can never trap.
  try {
    renderer.keyInput?.on("keypress", (key: { name?: string }) => {
      if (key?.name === "f12") renderer.console.toggle();
    });
  } catch {
    /* keyInput/console are best-effort dev affordances — never block boot */
  }

  /**
   * Restore terminal to main-screen mode before the process exits.
   *
   * On some terminals (WezTerm, especially under MINGW64/Git Bash), the native
   * destroyRenderer() call inside renderer.destroy() does not reliably flush
   * the Kitty-keyboard-disable and alternate-screen-exit escape sequences
   * before process.exit() kills the runtime.  This leaves the terminal in a
   * half-restored state where subsequent shell output is interpreted as raw
   * escape codes, producing the "jumping numbers" effect.
   *
   * The fix explicitly writes the restore sequences from JS and adds a brief
   * flush delay before process.exit().
   */
  function restoreTerminalSync(): void {
    // Terminal is being handed back — restore fail-fast crash behaviour so a
    // throw during/after teardown still exits cleanly instead of hanging.
    setTuiActive(false);
    try {
      // 1. Disable Kitty keyboard protocol if enabled.
      if (typeof (renderer as any).disableKittyKeyboard === "function") {
        (renderer as any).disableKittyKeyboard();
      }
      // 2. Restore terminal modes (bracketed paste, cursor, etc.).
      if (typeof (renderer as any).lib?.restoreTerminalModes === "function") {
        (renderer as any).lib.restoreTerminalModes((renderer as any).rendererPtr);
      }
    } catch {
      // best-effort — terminal restore must never throw
    }
  }

  // WezTerm closes the pane/window when the foreground process exits.
  // Detect WezTerm via env vars and hold the process open briefly so the
  // user can see the terminal before the window disappears.
  const isWezTerm =
    !!process.env.WEZTERM_PANE ||
    !!process.env.WEZTERM_EXECUTABLE ||
    !!process.env.WEZTERM_CONFIG_FILE ||
    !!process.env.WEZTERM_UNIX_SOCKET ||
    process.env.TERM_PROGRAM === "WezTerm" ||
    process.env.TERM_PROGRAM === "wezterm" ||
    process.env.MUONROI_FORCE_SHELL_HOLD === "1";

  // Restore the terminal to a clean main-screen state: undo Kitty keyboard,
  // raw mode, mouse tracking, bracketed paste, and alt-screen. Shared by the
  // /exit path AND the session-resume relaunch — a relaunch that skips this
  // leaves the child (and, once the parent exits, the shell) with a terminal
  // still in mouse-tracking/alt-screen mode, so stray escape bytes get parsed
  // by the shell as a bogus command ("'…' is not recognized … operable
  // program or batch file").
  function restoreTerminalForHandoff(): void {
    // Restore terminal state from JS before the native destroyRenderer runs
    restoreTerminalSync();

    renderer.destroy();

    // Use synchronous writes to stdout's underlying fd so escape codes flush
    // before the child inherits stdin — async process.stdout.write() can buffer
    // past the spawn() boundary, leaving the terminal in mouse-tracking mode.
    const writeSync = (seq: string) => {
      try {
        const fs = require("node:fs") as typeof import("node:fs");
        fs.writeSync(1, seq);
      } catch {
        /* fall back to async */
        try {
          process.stdout.write(seq);
        } catch {
          /* noop */
        }
      }
    };
    try {
      // 1. Take stdin out of raw mode + pause it so no buffered keystrokes
      //    (or in-flight mouse-event bytes) hit the child.
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
        try {
          process.stdin.setRawMode(false);
        } catch {
          /* noop */
        }
      }
      try {
        process.stdin.pause();
      } catch {
        /* noop */
      }
      try {
        (process.stdin as unknown as { unref?: () => void }).unref?.();
      } catch {
        /* noop */
      }
      // 2. Disable extended-coords first (1006/1015/1005), then the basic
      //    tracking modes (1003→1002→1000). Wrong order leaves the terminal
      //    emitting SGR-formatted events after the base modes are off.
      writeSync("\x1B[?1006l\x1B[?1015l\x1B[?1005l");
      writeSync("\x1B[?1003l\x1B[?1002l\x1B[?1000l");
      writeSync("\x1B[?2004l\x1B[?25h"); // bracketed paste off, cursor on
      writeSync("\x1B[?1049l\x1B[0m\x1B[!p"); // exit alt-screen, reset SGR, soft reset
    } catch {
      // best-effort
    }
  }

  // Resume a different session by restarting the CLI bound to --session <id>.
  // Routes through the SAME teardown as /exit, then supervises the child so the
  // shell never reclaims the foreground mid-restart (which corrupted the
  // terminal and dropped the user back to a broken prompt).
  const onRelaunch = (sessionId: string) => {
    // Under the harness (agent-mode), a relaunch spawns a NEW process that
    // cannot inherit the fd3/4 (POSIX) / named-pipe (Windows) harness transport,
    // so it strands the MCP driver — every subsequent tui.* call returns
    // no_driver, and the driving client sees the server go dead. Suppress the
    // relaunch: keep THIS process + driver alive and emit a resume-request event
    // (plus a toast) so the driving agent resumes via tui.stop →
    // tui.start({ args: ["--session=<id>"] }). No-op teardown, no process.exit.
    const agentRt = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { emitEvent?: (e: unknown) => void; attachRenderer?: (r: unknown) => void }
      | undefined;
    // Normal interactive sessions install an emitEvent-only toast fallback.
    // Only a real renderer-backed harness owns a driver that must be retained.
    if (typeof agentRt?.attachRenderer === "function") {
      try {
        agentRt.emitEvent?.({ t: "event", kind: "resume-request", sessionId, ts: Date.now() });
        agentRt.emitEvent?.({
          t: "event",
          kind: "toast",
          level: "info",
          text: `Resume under harness: driver held. Use tui.stop then tui.start --session=${sessionId}`,
        });
      } catch {
        /* best-effort — never let a telemetry failure strand the resume */
      }
      return;
    }
    void agent.cleanup().finally(() => {
      restoreTerminalForHandoff();
      // Let the terminal process the restore sequences before the child takes
      // over stdin (mirrors the /exit shell-hold timing).
      setTimeout(() => {
        try {
          relaunchWithSession(sessionId, { supervise: true });
        } catch (err) {
          console.error(`[relaunch] failed: ${(err as Error)?.message ?? err}`);
          process.exit(1);
        }
      }, 80);
    });
  };

  const onExit = () => {
    void agent.cleanup().finally(() => {
      restoreTerminalForHandoff();
      const writeSync = (seq: string) => {
        try {
          (require("node:fs") as typeof import("node:fs")).writeSync(1, seq);
        } catch {
          try {
            process.stdout.write(seq);
          } catch {
            /* noop */
          }
        }
      };

      // WezTerm (and similar single-pane terminals) closes the window when
      // the foreground process exits. To keep the pane usable after `/exit`,
      // we hand control over to an interactive shell instead of exiting.
      // Disable with MUONROI_NO_SHELL_HOLD=1.
      const holdMode = process.env.MUONROI_NO_SHELL_HOLD === "1" ? "exit" : isWezTerm ? "shell" : "exit";
      if (holdMode === "shell") {
        // Defer spawn so the disable sequences are processed by the terminal
        // BEFORE the child shell takes over stdin. Without this, the child
        // can race with the in-flight disable codes and inherit a still-
        // mouse-tracking terminal (visible as "35;145;26M" garbage at the
        // shell prompt when the user moves the mouse).
        setTimeout(() => {
          try {
            const { spawn } = require("node:child_process") as typeof import("node:child_process");
            const isWin = process.platform === "win32";
            const shellCmd =
              process.env.MUONROI_EXIT_SHELL ||
              process.env.SHELL ||
              (isWin ? process.env.COMSPEC || "cmd.exe" : "/bin/bash");
            writeSync("\nSession ended. Returning to shell — type `exit` to close this pane.\n\n");
            const child = spawn(shellCmd, [], { stdio: "inherit", shell: false });
            child.on("exit", (code) => process.exit(code ?? 0));
            child.on("error", () => process.exit(0));
          } catch {
            setTimeout(() => process.exit(0), 16);
          }
        }, 80);
      } else {
        // Give the OS a tick to flush stdout before we exit.
        setTimeout(() => process.exit(0), 16);
      }
    });
  };

  createRoot(renderer).render(
    createElement(App, {
      agent,
      startupConfig: {
        apiKey,
        baseURL,
        model: agent.getModel(),
        sandboxMode: "off",
        sandboxSettings: {},
        maxToolRounds,
        version: packageJson.version,
        injectHalt,
        injectHaltSprint,
      },
      initialMessage,
      onExit,
      onRelaunch,
    }),
  );
}

async function runHeadless(
  prompt: string,
  apiKey: string,
  baseURL: string,
  model: string | undefined,
  maxToolRounds: number,
  batchApi: boolean,
  format: HeadlessOutputFormat,
  session?: string,
  permissionMode: PermissionMode = "safe",
  councilAutoAnswer?: CouncilAutoAnswerer | null,
  explicitStepLimit?: number,
) {
  let agent: Agent;
  try {
    agent = new Agent(apiKey, baseURL, model, maxToolRounds, {
      session,
      batchApi,
      permissionMode,
      explicitStepLimit,
      ownsSessionCost: true,
    });
  } catch (err) {
    exitBootError(err);
  }
  // A disabled ambient pin (MUONROI_MODEL / project / mode / defaultModel) was skipped: say so once.
  const skippedPin = takeSkippedModelPin();
  if (skippedPin) process.stderr.write(`[muonroi-cli] ${formatSkippedModelPinNotice(skippedPin, agent.getModel())}\n`);
  const prelude = renderHeadlessPrelude(format, agent.getSessionId() || undefined);
  if (prelude.stdout) process.stdout.write(prelude.stdout);
  if (prelude.stderr) process.stderr.write(prelude.stderr);

  function writeSafe(stream: NodeJS.WriteStream, data: string): void {
    try {
      stream.write(data);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code === "EPIPE") process.exit(0);
      throw e;
    }
  }

  // Council askcards have no TUI to render them in headless mode. When
  // auto-answer is enabled, resolve the responder promises with either the
  // scripted answer or `defaultIndex` — otherwise the process hangs forever.
  const councilSink = {
    respondToQuestion: (id: string, a: string) => agent.respondToCouncilQuestion(id, a),
    respondToPreflight: (id: string, ok: boolean) => agent.respondToCouncilPreflight(id, ok),
  };
  function maybeAutoAnswer(chunk: {
    type: string;
    councilQuestion?: import("./types/index.js").CouncilQuestionData;
    councilPreflight?: { preflightId: string };
  }): void {
    const auditLine = handleCouncilChunk(chunk, councilAutoAnswer ?? null, councilSink);
    if (auditLine) writeSafe(process.stderr, `${auditLine}\n`);
  }

  try {
    const { enhancedMessage } = processAtMentions(prompt, process.cwd());

    if (format === "json") {
      const { observer, consumeChunk, flush } = createHeadlessJsonlEmitter(agent.getSessionId() || undefined);
      for await (const chunk of agent.processMessage(enhancedMessage, observer)) {
        maybeAutoAnswer(chunk);
        const writes = consumeChunk(chunk);
        if (writes.stdout) writeSafe(process.stdout, writes.stdout);
        if (writes.stderr) writeSafe(process.stderr, writes.stderr ?? "");
      }
      const tail = flush();
      if (tail.stdout) writeSafe(process.stdout, tail.stdout);
      if (tail.stderr) writeSafe(process.stderr, tail.stderr ?? "");
      return;
    }

    const textEmitter = createHeadlessTextEmitter();
    for await (const chunk of agent.processMessage(enhancedMessage)) {
      maybeAutoAnswer(chunk);
      const writes = textEmitter.consumeChunk(chunk);
      if (writes.stdout) writeSafe(process.stdout, writes.stdout);
      if (writes.stderr) writeSafe(process.stderr, writes.stderr);
    }
    const textTail = textEmitter.flush();
    if (textTail.stdout) writeSafe(process.stdout, textTail.stdout);
    if (textTail.stderr) writeSafe(process.stderr, textTail.stderr ?? "");
  } finally {
    await agent.cleanup();
  }
}

function loadCouncilAnswersOrExit(filePath: string): CouncilAnswersFile {
  try {
    const raw = readFileSync(filePath, "utf8");
    return parseCouncilAnswersFile(raw);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Cannot load --council-answers file "${filePath}": ${msg}`);
    process.exit(1);
  }
}

function changeDirectoryOrExit(directory: string | undefined) {
  if (!directory) {
    return;
  }

  try {
    process.chdir(directory);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Cannot change to directory ${directory}: ${msg}`);
    process.exit(1);
  }
}

type CliOptions = Record<string, string | boolean | undefined>;

function stringOption(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function collect(value: string, prev: string[]): string[] {
  return [...prev, value];
}

function exitBootError(error: unknown): never {
  // The console gets one line; the crash log keeps the full stack, which the boot wraps took away from
  // the unhandledRejection handler (any Agent-constructor failure: SQLite, openSession, MCP setup).
  appendCrashLog("BOOT", error instanceof Error ? (error.stack ?? error.message) : String(error));
  console.error(`[muonroi-cli] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// The catalog loads the env-store and resolves aliases before provider selection.
async function loadMainCatalog(): Promise<void> {
  // Custom providers declared with `models: "discover"` need their rows before the catalog is built.
  // Never throws: a failing provider only logs a warning and contributes no rows.
  const { discoverThenLoadCatalog } = await import("./providers/custom/discover.js");
  await discoverThenLoadCatalog();
  try {
    const { migrateLegacyKeysToEnv } = await import("./providers/keychain.js");
    await migrateLegacyKeysToEnv();
  } catch (err) {
    console.error(`[muonroi-cli] env-store migration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function logEEConfigLoadFailure(where: string, err: unknown): void {
  logger.warn("ee", `EE config load failed (${where}); EE calls use the default endpoint`, {
    error: err instanceof Error ? err.message : String(err),
  });
}

async function runBackgroundDelegation(jobPath: string, options: CliOptions) {
  let output = "";
  let agent: Agent | undefined;
  let nativeTask: Awaited<ReturnType<typeof loadDelegation>> | undefined;
  let success = false;

  // The child is detached with stdio ignored, so a `[retry] …` notice (the
  // metered gate's provider rate-limit backoff, or the retry below) written to
  // stderr would vanish and a backing-off worker would look exactly like a hung
  // one. Route every notice into the job record instead — `delegation_list` and
  // `/jobs` then show what the worker is waiting on.
  setRetryReporter((message) => {
    noteDelegationProgress(jobPath, message).catch((err: unknown) => {
      console.error(
        `[delegation] failed to record progress in ${jobPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  });

  try {
    // Before anything can call getDefaultEEClient(): this branch skips the main boot's
    // EE config load and the Orchestrator's _initFlow bootstrap (persistSession:false).
    await bootstrapBackgroundWorkerEE();
    const delegation = await loadDelegation(jobPath);
    // Worker spend reaches only the cost log (persistSession=false); tag it so
    // `usage flow-metrics` attributes it exactly instead of by time window.
    setLogHostContext({ parentSessionId: delegation.parentSessionId, delegationId: delegation.id });
    setCostLogAttribution({ parentSessionId: delegation.parentSessionId, delegationId: delegation.id });
    // Record catalog failures on the job because detached workers have no stderr.
    await loadMainCatalog();
    if (delegation.kind === "task") {
      nativeTask = delegation;
      await executeEventHooks(
        {
          hook_event_name: "SubagentStart",
          agent_type: delegation.agent,
          description: delegation.description,
          session_id: delegation.parentSessionId,
          cwd: delegation.cwd,
        },
        delegation.cwd,
      ).catch((err: unknown) => {
        logger.warn("orchestrator", "Background SubagentStart hook failed", { error: String(err), jobPath });
      });
    }

    const explicitModel = delegation.modelId || stringOption(options.model) || delegation.model;
    const model = explicitModel ? normalizeModelId(explicitModel) : undefined;
    if (!model) throw new Error("Background worker model is missing; relaunch with an explicit catalog modelId.");
    const workerProviderId = detectProviderForModel(model);
    const baseURL = loadUserSettings().providers?.[workerProviderId]?.baseURL;

    // Resolve API key: explicit flag > legacy env/settings.apiKey > per-provider keychain
    // (matches the foreground flow — delegations were previously broken when the user
    // only had a per-provider key in the environment, e.g. deepseek.)
    let apiKey =
      process.env.MUONROI_BACKGROUND_PROVIDER === workerProviderId
        ? process.env.MUONROI_BACKGROUND_API_KEY || undefined
        : undefined;
    if (!apiKey) {
      const modelForResolve = model;
      const keychainKey = await resolveKeyForModel(modelForResolve);
      if (keychainKey) {
        apiKey = keychainKey;
      } else if (await hasOAuthForModel(modelForResolve)) {
        apiKey = "oauth";
      }
    }
    if (!apiKey) {
      throw new Error(
        "API key required. Set MUONROI_API_KEY, use --api-key, save it to ~/.muonroi-cli/user-settings.json, " +
          "or run 'muonroi-cli keys login <provider>' for subscription OAuth.",
      );
    }
    const maxToolRounds =
      parseInt(stringOption(options.maxToolRounds) || String(delegation.maxToolRounds), 10) || delegation.maxToolRounds;
    agent = new Agent(apiKey, baseURL, model, maxToolRounds, {
      persistSession: false,
      // No session to hash for the OpenAI promptCacheKey: stand in a host seed (kill switch: =off).
      promptCacheSeed: workerPromptCacheSeed({
        mode: resolveWorkerCacheSeedMode(process.env.MUONROI_WORKER_CACHE_SEED),
        parentSessionId: delegation.parentSessionId,
        model,
        delegationId: delegation.id,
      }),
      batchApi: Boolean(delegation.batchApi ?? options.batchApi === true),
      sandboxMode: delegation.sandboxMode,
      sandboxSettings: delegation.sandboxSettings,
      executionRole: delegation.kind === "council" ? "infrastructure" : "worker",
      authMode:
        process.env.MUONROI_BACKGROUND_PROVIDER === workerProviderId &&
        process.env.MUONROI_BACKGROUND_AUTH_MODE === "api-key"
          ? "api-key"
          : undefined,
      reasoningEffort: delegation.reasoningEffort,
      permissionMode: delegation.permissionMode ?? "safe",
    });
    const childAgent = agent;
    if (delegation.kind === "council") {
      if (!delegation.council) throw new Error("Background council is missing its explicit brief.");
      const brief = delegation.council;
      const { councilBriefRunOptions } = await import("./orchestrator/delegations.js");
      let councilError = "";
      let evidenceError: unknown;
      for await (const chunk of childAgent.runCouncilV2(
        `${brief.topic}\n\nReason: ${brief.reason}\n\nContext:\n${brief.context}`,
        {
          infrastructure: true,
          skipClarification: true,
          skipPil: true,
          suppressPreDebateCards: true,
          suppressPostDebate: true,
          returnOnly: true,
          ...councilBriefRunOptions(brief),
          onCouncilRecord: async (record) => {
            try {
              const { saveDelegationCouncilTrace } = await import("./orchestrator/delegations.js");
              await saveDelegationCouncilTrace(jobPath, record);
            } catch (err) {
              evidenceError = err;
              logger.error("orchestrator", "Failed to persist detached council participant trace", {
                jobPath,
                error: String(err),
              });
              throw err;
            }
          },
          onCouncilToolResult: async (result) => {
            try {
              const { saveDelegationToolResult } = await import("./orchestrator/delegations.js");
              await saveDelegationToolResult(jobPath, result.toolCallId, result.toolName, result.input, result.output, {
                modelId: result.modelId,
                phase: result.phase,
              });
            } catch (err) {
              evidenceError = err;
              logger.error("orchestrator", "Failed to persist detached council tool evidence", {
                jobPath,
                toolCallId: result.toolCallId,
                error: String(err),
              });
              throw err;
            }
          },
        },
      )) {
        if (chunk.type === "error") councilError = chunk.content ?? "Council failed.";
      }
      output = childAgent.getCouncilSynthesis()?.trim() ?? "";
      if (evidenceError) throw evidenceError;
      if (councilError || !output)
        throw new Error(councilError || "Council returned an empty synthesis; no advice was saved as successful.");
      await completeDelegation(jobPath, output);
      success = true;
      return;
    }
    // Same retry wrapper the foreground `task` tool uses (orchestrator runTask).
    // The child used to call runTaskRequest bare, so the transient errors it
    // re-throws (a 429 or a dropped socket before any output) ended the job on
    // the FIRST occurrence. Rate limits get the long, time-budgeted schedule;
    // one the metered gate already waited out is non-transient and not stacked.
    let provider: string | undefined;
    try {
      provider = detectProviderForModel(childAgent.getModel());
    } catch {
      provider = undefined; // Only names the account in the exhausted error text.
    }
    const result = await withStreamRetry(
      () =>
        childAgent.runTaskRequest(
          {
            agent: delegation.agent,
            description: delegation.description,
            prompt: delegation.prompt,
            maxToolRounds: delegation.maxToolRounds,
            modelId: delegation.modelId,
            reasoningEffort: delegation.reasoningEffort,
            allowedMcpTools: delegation.allowedMcpTools,
            writeScope: delegation.writeScope,
            reviewOf: delegation.reviewOf,
            artifactJobPath: jobPath,
          },
          (detail) => {
            noteDelegationProgress(jobPath, detail).catch((err: unknown) => {
              logger.warn("orchestrator", "Background task progress write failed", { error: String(err), jobPath });
            });
          },
        ),
      {
        provider,
        onRetry: (info) =>
          reportRetryNotice(
            `[retry] ${info.errorMessage.slice(0, 80)} — waiting ${Math.ceil(info.nextDelayMs / 1000)}s before ` +
              `attempt ${info.attempt + 1}/${info.maxAttempts}`,
          ),
      },
    );

    output = (result.output || "").trim();

    if (!result.success) {
      const failure = result.output || result.error || "Background delegation failed.";
      await failDelegation(jobPath, failure, output, {
        failureKind: result.failureKind ?? delegationFailureKind(failure),
      });
      return;
    }

    await completeDelegation(jobPath, output, result.task?.summary, result.reviewEvidence);
    success = true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await failDelegation(jobPath, msg, output, { failureKind: delegationFailureKind(err) });
    } catch (persistError: unknown) {
      logger.error("orchestrator", "Failed to persist background task failure", {
        jobPath,
        error: String(persistError),
      });
    }
    process.exitCode = 1;
  } finally {
    if (nativeTask) {
      for (const hook_event_name of ["SubagentStop", "TaskCompleted"] as const) {
        await executeEventHooks(
          {
            hook_event_name,
            agent_type: nativeTask.agent,
            description: nativeTask.description,
            success,
            session_id: nativeTask.parentSessionId,
            cwd: nativeTask.cwd,
          },
          nativeTask.cwd,
        ).catch((err: unknown) => {
          logger.warn("orchestrator", "Background task completion hook failed", {
            error: String(err),
            jobPath,
            hook_event_name,
          });
        });
      }
    }
    setRetryReporter(null);
    await agent?.cleanup();
  }
}

async function persistApiKeyToKeychain(rawKey: string, modelHint?: string): Promise<boolean> {
  const provider = detectProviderForModel(modelHint ?? getCurrentModel("agent"));
  try {
    return await setKeyForProvider(provider, rawKey);
  } catch {
    return false;
  }
}

function resolveConfig(options: CliOptions) {
  const apiKey = stringOption(options.apiKey) || getApiKey();
  const baseURL = stringOption(options.baseUrl) || getBaseURL();
  const explicitModel = stringOption(options.model);
  const model = explicitModel ? normalizeModelId(explicitModel) : undefined;
  // PIL-L6 v2 — default cap lowered 400 → 100 after session 127140a47b56
  // (a single debug turn ran 275 LLM calls over 21 min, $0.63 cost, never
  // converged). 100 rounds still covers legitimate multi-file refactor/debug
  // work; runaway loops abort with the "Reached max tool rounds" error
  // surface so the user can adjust scope. Override via --max-tool-rounds CLI
  // flag or MUONROI_MAX_TOOL_ROUNDS env.
  const maxToolRounds = parseInt(stringOption(options.maxToolRounds) || "100", 10) || 100;

  if (typeof options.apiKey === "string" && process.env.MUONROI_TEST_NO_PERSIST !== "1") {
    // Persist to the env-store (per-provider) instead of plaintext settings.json.
    // Fire-and-forget: env-store write is sync; the key is also set in process.env so it
    // works for this run via `apiKey` above and the user can re-supply it next invocation.
    void persistApiKeyToKeychain(options.apiKey, stringOption(options.model)).catch((err: unknown) => {
      logger.warn("cli", "persisting the --api-key to the env-store failed; it still applies to this run", {
        operation: "persistApiKeyToKeychain",
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  // `-m/--model` applies to THIS run only. It used to be written to the user's
  // defaultModel, so a one-off probe (`-p ... -m <model>`, 2026-11-09) silently
  // switched the default to a model on a disabled provider and every later start
  // in a repo without a project pin crashed. The persistent default is changed
  // with /model in the TUI.

  return { apiKey, baseURL, model, maxToolRounds };
}

function requireApiKey(apiKey: string | undefined): string {
  if (!apiKey) {
    console.error(
      "Error: API key required. Set MUONROI_API_KEY env var, use --api-key, or save to ~/.muonroi-cli/user-settings.json",
    );
    process.exit(1);
  }

  return apiKey;
}

function parseHeadlessOutputFormat(value: string): HeadlessOutputFormat {
  if (isHeadlessOutputFormat(value)) {
    return value;
  }

  throw new InvalidArgumentError(`Invalid headless format "${value}". Expected "text" or "json".`);
}

program
  .name("muonroi-cli")
  .description("AI coding agent — built with Bun and OpenTUI")
  .version(packageJson.version)
  .argument("[message...]", "Initial message to send")
  .addHelpText(
    "after",
    "\nIn-session features: /council and /ideal. Run `muonroi-cli features [council|ideal]` for entry points. Positional words are prompt text, not command discovery.",
  )
  .option("-k, --api-key <key>", "API key")
  .option("-u, --base-url <url>", "API base URL")
  .option("-m, --model <model>", "Model to use for this run (not saved; change the default with /model)")
  .option("-d, --directory <dir>", "Working directory", process.cwd())
  .option("-p, --prompt <prompt>", "Run a single prompt headlessly")
  .option("--verify", "Run the built-in verify flow headlessly")
  .option("--format <format>", "Headless output format: text or json", parseHeadlessOutputFormat, "text")
  .option("-s, --session <id>", "Continue a saved session by id, or use 'latest'")
  .option("--background-task-file <path>", "Run a persisted background delegation")
  .option("--max-tool-rounds <n>", "Main-agent step limit in headless streaming mode (interactive soft cap)", "120")
  .option("--batch-api", "Use xAI Batch API for model calls (async, lower cost)")
  .option(
    "--permission <mode>",
    "Permission mode: safe, auto (auto-edit), yolo; overrides the saved user choice",
    parsePermissionMode,
  )
  .option("-y, --yes", "Headless: auto-answer council askcards with their default option and approve preflights")
  .option("--council-answers <file>", "Headless: JSON file with scripted council answers per phase (FIFO)")
  .option("--update", "Update muonroi-cli to the latest version and exit")
  .option("--smoke-boot-only", "CI smoke: validate loadConfig + loadUsage and exit 0 — no keychain access")
  .option("--agent-mode", "Enable agent harness mode (JSONL sidechannel)")
  .option("--agent-cols <n>", "Terminal columns in agent-mode", (v) => parseInt(v, 10), 120)
  .option("--agent-rows <n>", "Terminal rows in agent-mode", (v) => parseInt(v, 10), 40)
  .option("--agent-idle-ms <n>", "Idle quiescence window (ms)", (v) => parseInt(v, 10), 50)
  .option("--agent-fake-clock", "Use deterministic frame-counter clock")
  .option("--mock-llm <dir>", "Use fixture-based mock LLM from <dir> instead of real provider (E2E testing)")
  .option("--inject-halt", "TEST SEAM: render a synthetic halt recovery card after boot (harness E2E only)")
  .option(
    "--inject-halt-sprint",
    "TEST SEAM: render a synthetic sprint-failed recovery card after boot (harness E2E only)",
  )
  .action(async (message: string[], options) => {
    const { loadUserSettings: permissionSettings } = await import("./utils/settings.js");
    options.permission = parsePermissionMode(options.permission ?? permissionSettings().permissionMode ?? "safe");
    // Agent-mode: start the sidechannel runtime BEFORE any TUI or model work.
    // The runtime is exposed on globalThis so the renderer wiring (Task 1.6c)
    // can pick it up without a direct import dependency.
    if (options.agentMode) {
      const { startAgentMode } = await import("@muonroi/agent-harness-opentui");
      const runtime = await startAgentMode({
        cols: options.agentCols as number,
        rows: options.agentRows as number,
        idleMs: options.agentIdleMs as number,
        fakeClock: !!options.agentFakeClock,
      });
      (globalThis as Record<string, unknown>).__muonroiAgentRuntime = runtime;
    }

    // Mock-LLM: load fixture directory and inject into globalThis BEFORE any
    // provider call. Dynamic import keeps startup lean when flag is absent.
    if (typeof options.mockLlm === "string") {
      const { createMockLlm } = await import("@muonroi/agent-harness-core/mock-llm");
      (globalThis as Record<string, unknown>).__muonroiMockLlm = createMockLlm({ dir: options.mockLlm });

      // Phase H1: AI-SDK-level mock. If any fixture declares a `model` block
      // it is installed so `resolveModelRuntime` returns it instead of the
      // real provider model. This enables cost-leak verification (G1, F1,
      // B3/B4, C1) through the orchestrator's streamText path.
      //
      // Failure mode (silent until 2026-05-26): the original
      // `.catch(() => null)` swallowed every load error — directory
      // missing, JSON parse fail, no `model` block in any file — and
      // the orchestrator silently fell back to the real provider, which
      // failed because tests use a FAKE_KEY. The dump file then contained
      // `[]`, producing the cryptic "expected 0 to be greater than or
      // equal to 3" failures in cost-leak-b3/b4 TUI specs. Logging every
      // failure path makes the root cause visible in CI stderr.
      const { loadMockModelFromDir } = await import("./agent-harness/mock-model.js");
      const modelHandle = await loadMockModelFromDir(options.mockLlm).catch((err) => {
        process.stderr.write(
          `[muonroi-cli] mock-llm: loadMockModelFromDir(${options.mockLlm}) threw: ${
            err instanceof Error ? `${err.name}: ${err.message}` : String(err)
          }\n`,
        );
        return null;
      });
      if (!modelHandle) {
        // The user explicitly passed `--mock-llm <dir>` — they EXPECT the
        // mock to be installed. Silent fallback to the real provider is the
        // wrong default for test environments. Refuse to continue so the
        // failure is loud, not a dump full of zero calls.
        process.stderr.write(
          `[muonroi-cli] mock-llm: no fixture in ${options.mockLlm} declared a {model:...} block — refusing to fall back to real provider. ` +
            `Verify the fixture JSON has a top-level "model" key with a "stream" array.\n`,
        );
        // Exit code chosen to differ from the AI SDK's typical 1/2 so test
        // harnesses can distinguish "mock didn't install" from "test
        // assertion failed". 78 = EX_CONFIG per BSD sysexits.
        process.exit(78);
      }
      if (modelHandle) {
        // Install all three globals atomically so the runtime sees a
        // consistent picture: model + the OAuth-registry-equivalent
        // unsupportedParams / defaultProviderOptions parsed from the fixture.
        const g = globalThis as Record<string, unknown>;
        g.__muonroiMockModel = modelHandle.model;
        g.__muonroiMockUnsupportedParams = modelHandle.unsupportedParams;
        g.__muonroiMockDefaultProviderOptions = modelHandle.defaultProviderOptions;

        // Phase H3 — exfiltrate recordings to a file at exit so the parent
        // vitest spec can assert across the child-process boundary. Activated
        // only when MUONROI_MOCK_MODEL_DUMP is set; otherwise no-op.
        const dumpBase = process.env.MUONROI_MOCK_MODEL_DUMP;
        if (typeof dumpBase === "string" && dumpBase.length > 0) {
          const { dumpRecordings, resolveMockDumpPath } = await import("./agent-harness/mock-model.js");
          // A background worker inherits the parent's dump env; give it its own
          // sibling file so it never overwrites the orchestrator's recording.
          const dumpPath = resolveMockDumpPath(dumpBase, process.env, process.pid);
          let dumped = false;
          const doDump = (): void => {
            if (dumped) return;
            dumped = true;
            try {
              dumpRecordings(dumpPath, modelHandle.model);
            } catch (err) {
              // Last-ditch: surface on stderr so the parent test can see why.
              process.stderr.write(`[muonroi-cli] dumpRecordings failed: ${String(err)}\n`);
            }
          };
          // Continuous dump: write after every streamText completes so tests
          // can read the dump without relying on a graceful exit handler. On
          // Windows + Bun + named pipes, `process.on("exit")` handlers may
          // not fire when process.exit() is called from deep async chains
          // (observed empirically — exit event reaches the parent, but the
          // exit-handler callbacks in the child never run). Patching
          // doStream guarantees the dump exists after at least one call.
          //
          // A failed write must be retried, not dropped. On Windows the rename
          // inside dumpRecordings fails EPERM whenever the parent spec has the
          // dump open for its poll (measured: 309 of 889 renames of a 5 MB file
          // under a 20 ms reader). Dropping it left the dump one call behind
          // until the NEXT model call, so a spec waiting on the LAST call of a
          // phase timed out (compaction-reasoning-collapse.spec, 2026-12-19).
          // The retry re-dumps the then-current recordings, so it can only
          // bring the file forward.
          let dumpRetry: ReturnType<typeof setTimeout> | null = null;
          const writeDumpAlways = (attempt = 0): void => {
            try {
              dumpRecordings(dumpPath, modelHandle.model);
            } catch (err) {
              process.stderr.write(
                `[muonroi-cli] mock dump write failed (attempt ${attempt + 1}, ${dumpPath}): ${String(err)}\n`,
              );
              if (dumpRetry || attempt >= 40) return;
              dumpRetry = setTimeout(
                () => {
                  dumpRetry = null;
                  writeDumpAlways(attempt + 1);
                },
                Math.min(50 * 2 ** attempt, 500),
              );
            }
          };
          const origDoStream = modelHandle.model.doStream.bind(modelHandle.model);
          modelHandle.model.doStream = async (options: unknown) => {
            // biome-ignore lint/suspicious/noExplicitAny: AI SDK call options
            const r = await origDoStream(options as any);
            writeDumpAlways();
            return r;
          };
          process.on("exit", doDump);
          process.on("SIGINT", () => {
            doDump();
            process.exit(130);
          });
          process.on("SIGTERM", () => {
            doDump();
            process.exit(143);
          });
        }
      }
    }

    // CI smoke affordance — exit cleanly WITHOUT invoking the provider.
    // Deliberately exits BEFORE provider key loading — CI runners have no keychain configured.
    if (options.smokeBootOnly) {
      const [_cfg, _usg] = await Promise.all([loadConfig(), loadUsage()]);
      console.log("[muonroi-cli] smoke-boot-only — config + usage loaded; exiting 0.");
      process.exit(0);
    }

    if (options.update) {
      console.log("Checking for updates...");
      const result = await runUpdate(packageJson.version);
      console.log(result.output);
      process.exitCode = result.success ? 0 : 1;
      return;
    }

    changeDirectoryOrExit(options.directory);

    if (options.backgroundTaskFile) {
      await runBackgroundDelegation(options.backgroundTaskFile, options);
      return;
    }

    await loadMainCatalog().catch(exitBootError);
    const config = resolveConfig(options);

    // One auth mode per provider (OAuth XOR API key): if the resolved model's
    // provider has an OAuth token, OAuth wins OUTRIGHT — a stored API key
    // (env/flag/settings) is ignored, never blended. Only when there is no
    // OAuth token do we fall back to the provider's env API key. The "oauth"
    // sentinel satisfies downstream gating (which only checks for a truthy
    // apiKey); the runtime injects Bearer headers.
    {
      let modelForResolve: string;
      try {
        modelForResolve = config.model ?? getCurrentModel("agent");
      } catch (err) {
        exitBootError(err);
      }
      const startupKey = await resolveStartupApiKey(modelForResolve, config.apiKey);
      if (startupKey) config.apiKey = startupKey;
    }

    // First run with no credentials does NOT block: boot straight into the TUI.
    // The in-chat provider picker (/providers) handles auth on demand.
    // Headless (`--prompt`/`--verify`) with no key still fails via requireApiKey.
    const isInteractive = !options.prompt && !options.verify && process.stdin.isTTY;

    // Bootstrap EE auth (loads serverBaseUrl + token from ~/.experience/config.json)
    const { loadEEAuthToken, getCachedServerBaseUrl } = await import("./ee/auth.js");
    await loadEEAuthToken().catch((err: unknown) => logEEConfigLoadFailure("boot", err));

    // First-run EE setup (interactive, once per install): if no EE server is
    // configured, offer to connect one + write ~/.experience/config.json so the
    // agent's record/recall/feedback loop has a brain. One-time, flag-gated.
    if (isInteractive) {
      try {
        const { loadUserSettings, saveUserSettings } = await import("./utils/settings.js");
        if (loadUserSettings().eeSetupPrompted !== true && !getCachedServerBaseUrl()) {
          const { firstRunEESetup } = await import("./ee/ee-onboarding.js");
          const wrote = await firstRunEESetup();
          if (wrote) await loadEEAuthToken().catch((err: unknown) => logEEConfigLoadFailure("first-run setup", err));
          saveUserSettings({ eeSetupPrompted: true });
          // Skipping is a SNOOZE, not a permanent opt-out: the in-TUI connect
          // card re-offers after a few sessions (see src/ee/ee-connect.ts).
          const { recordEeConnected, snoozeEeConnect } = await import("./ee/ee-connect.js");
          if (wrote) recordEeConnected();
          else snoozeEeConnect();
        } else {
          // Already prompted once (or config existed before): if EE is still
          // unconfigured, no local brain answers, and the snooze has run out,
          // surface the inline connect card. Fire-and-forget — publishes on the
          // ee-connect bus (buffered until the TUI mounts), never blocks boot.
          const { maybeOfferEeConnect } = await import("./ee/ee-connect.js");
          void maybeOfferEeConnect().catch((err) =>
            logger.warn("cli", `[startup] EE connect offer failed: ${(err as Error)?.message}`, { error: err }),
          );
        }
      } catch (err) {
        if (process.env.MUONROI_DEBUG)
          console.error(`[muonroi-cli] EE first-run setup skipped: ${(err as Error)?.message}`);
      }

      // First-run LSP language onboarding: offer the multi-select language
      // picker when it was never completed, isn't snoozed, and the project's
      // detected languages aren't already covered by installed servers. Same
      // fire-and-forget bus pattern as the EE connect nudge above — publishes
      // on the lsp-setup bus (buffered until the TUI mounts), never blocks boot.
      try {
        const { maybeOfferLspSetup } = await import("./lsp/lsp-setup-onboarding.js");
        void maybeOfferLspSetup().catch((err) =>
          logger.warn("cli", `[startup] LSP setup offer failed: ${(err as Error)?.message}`, { error: err }),
        );
      } catch (err) {
        if (process.env.MUONROI_DEBUG)
          console.error(`[muonroi-cli] LSP first-run setup skipped: ${(err as Error)?.message}`);
      }
    }

    // Auto-detect EE client mode (thin / thin-degraded / fat / disabled).
    // Result is cached for downstream callsites (PIL layers, bridge.searchByText)
    // so each request doesn't re-probe.
    const { detectEEClientMode, describeMode } = await import("./ee/client-mode.js");
    detectEEClientMode()
      .then(async (info) => {
        if (process.env.MUONROI_EE_DEBUG === "1") {
          console.error(`[muonroi-cli] ${describeMode(info)}`);
        }
        // WhoAmI thin-client fallback: once the mode is cached, derive the working-style
        // profile from the behavioral brain and prime the sync cache so the PIL picks it
        // up from the next turn. Fire-and-forget, fail-open — never blocks boot.
        const { warmWhoAmIFromBrain } = await import("./ee/bridge.js");
        await warmWhoAmIFromBrain();
      })
      .catch(() => {});

    // Patch zod-to-json-schema for Zod v4 compat (fixes tool calls for DeepSeek etc.)
    const { patchZodToJsonSchema } = await import("./providers/patch-zod-schema.js");
    patchZodToJsonSchema();

    // Validate the configured model against the populated registry.
    const { MODELS: loadedModels, getModelInfo: lookupModel } = await import("./models/registry.js");
    if (loadedModels.length > 0) {
      const { getCurrentModel } = await import("./utils/settings.js");
      const effectiveModel = config.model || getCurrentModel();
      if (effectiveModel && !lookupModel(effectiveModel)) {
        console.error(
          `\x1b[31mModel "${effectiveModel}" is not available (may be retired or not in your plan).\x1b[0m\n`,
        );
        console.error("Available models:\n");
        for (const m of loadedModels.slice(0, 15)) {
          console.error(`  \x1b[36m${m.id}\x1b[0m — ${m.name}`);
        }
        if (loadedModels.length > 15) {
          console.error(`  ... and ${loadedModels.length - 15} more (run \`muonroi-cli models\` to see all)`);
        }
        console.error(
          "\n\x1b[33mSet your model:\x1b[0m\n" +
            "  muonroi-cli -m MODEL_ID\n" +
            "  # or add to ~/.muonroi-cli/user-settings.json:\n" +
            '  # { "defaultModel": "MODEL_ID" }\n',
        );
        process.exit(1);
      }
    }

    const councilAnswersFile =
      typeof options.councilAnswers === "string" ? loadCouncilAnswersOrExit(options.councilAnswers) : undefined;
    // Headless (`-p` / `--verify`) has no TUI to render council askcards, so the
    // answerer is ALWAYS active (auto-proceeds with the recommended option). This
    // is why a council-triggering prompt no longer hangs without `--yes`. A
    // `--council-answers` file still customizes per-phase answers.
    const councilAutoAnswer = createHeadlessCouncilAutoAnswerer({
      file: councilAnswersFile,
    });
    let explicitStepLimit: number | undefined;
    if ((options.verify || options.prompt) && program.getOptionValueSource("maxToolRounds") === "cli") {
      const rawLimit = stringOption(options.maxToolRounds) ?? "";
      const count = Number(rawLimit);
      if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(count) || count < 1)
        program.error("--max-tool-rounds must be a positive integer.");
      explicitStepLimit = count;
    }

    if (options.verify) {
      const verifyError = getVerifyCliError({ hasPrompt: Boolean(options.prompt), hasMessageArgs: message.length > 0 });
      if (verifyError) {
        console.error(verifyError);
        process.exit(1);
      }

      await runHeadless(
        buildVerifyPrompt(process.cwd()),
        requireApiKey(config.apiKey),
        config.baseURL,
        config.model,
        config.maxToolRounds,
        options.batchApi === true,
        options.format,
        options.session,
        options.permission as PermissionMode,
        councilAutoAnswer,
        explicitStepLimit,
      );
      return;
    }

    if (options.prompt) {
      await runHeadless(
        options.prompt,
        requireApiKey(config.apiKey),
        config.baseURL,
        config.model,
        config.maxToolRounds,
        options.batchApi === true,
        options.format,
        options.session,
        options.permission as PermissionMode,
        councilAutoAnswer,
        explicitStepLimit,
      );
      return;
    }

    const initialMessage = message.length > 0 ? message.join(" ") : undefined;
    await startInteractive(
      config.apiKey,
      config.baseURL,
      config.model,
      config.maxToolRounds,
      options.batchApi === true,
      options.session,
      initialMessage,
      options.permission as PermissionMode,
      options.injectHalt === true,
      options.injectHaltSprint === true,
    );
  });

program
  .command("models")
  .description("List available models")
  .action(async () => {
    const { discoverThenLoadCatalog } = await import("./providers/custom/discover.js");
    await discoverThenLoadCatalog().catch(exitBootError);
    const { MODELS } = await import("./models/registry.js");
    for (const m of MODELS) {
      const tags = [
        m.reasoning ? "reasoning" : "non-reasoning",
        m.multiAgent ? "multi-agent" : null,
        m.responsesOnly ? "responses-only" : null,
      ].filter(Boolean);
      const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
      console.log(`  \x1b[36m${m.id}\x1b[0m — ${m.name}${suffix}`);
      console.log(
        `    ${m.description} | ${formatContext(m.contextWindow)} context | $${m.inputPrice}/$${m.outputPrice} per 1M tokens`,
      );
      if ((m.aliases?.length ?? 0) > 0) {
        console.log(`    aliases: ${(m.aliases ?? []).join(", ")}`);
      }
    }
    console.log();
  });

program
  .command("update")
  .description("Update muonroi-cli to the latest release")
  .action(async () => {
    console.log("Checking for updates...");
    const result = await runUpdate(packageJson.version);
    console.log(result.output);
    process.exitCode = result.success ? 0 : 1;
  });

program
  .command("uninstall")
  .description("Remove a script-installed muonroi-cli binary and optional data")
  .option("--dry-run", "Show what would be removed without removing it")
  .option("--force", "Skip the confirmation prompt")
  .option("--keep-config", "Keep ~/.muonroi-cli config files")
  .option("--keep-data", "Keep ~/.muonroi-cli data files")
  .action(async (options) => {
    const result = await runScriptManagedUninstall({
      dryRun: options.dryRun === true,
      force: options.force === true,
      keepConfig: options.keepConfig === true,
      keepData: options.keepData === true,
    });
    console.log(result.output);
    process.exit(result.success ? 0 : 1);
  });

program
  .command("daemon")
  .description("Start the schedule daemon to run scheduled tasks")
  .option("--background", "Detach and run in the background")
  .action(async (options) => {
    if (options.background) {
      const result = await startScheduleDaemon(process.cwd());
      console.log(
        result.alreadyRunning
          ? `Schedule daemon already running (pid: ${result.status.pid ?? "unknown"}).`
          : `Schedule daemon started in the background (pid: ${result.pid ?? "unknown"}).`,
      );
      return;
    }

    process.off("SIGTERM", exitCleanlyOnSigterm);
    const { SchedulerDaemon } = await import("./daemon/scheduler");
    const daemon = new SchedulerDaemon();
    await daemon.start();
  });

program
  .command("doctor")
  .description("Run health checks for muonroi-cli dependencies and services")
  .action(async () => {
    const { loadEEAuthToken } = await import("./ee/auth.js");
    await loadEEAuthToken().catch((err: unknown) => logEEConfigLoadFailure("doctor", err));
    const { runDoctor, formatDoctorReport } = await import("./ops/doctor.js");
    const results = await runDoctor();
    console.log("\nmuonroi-cli doctor\n");
    console.log(formatDoctorReport(results, packageJson.version));
    const hasFail = results.some((r) => r.status === "fail");
    process.exit(hasFail ? 1 : 0);
  });

program
  .command("bug-report")
  .description("Generate anonymized diagnostic bundle for issue submission")
  .action(async () => {
    const { buildBugReport, formatBugReport } = await import("./ops/bug-report.js");
    const bundle = await buildBugReport();
    console.log(formatBugReport(bundle));
  });

const provider = program
  .command("provider")
  .description("Manage custom (OpenAI/Anthropic-compatible) providers: add, list, remove");

provider
  .command("add <name>")
  .description("Add a custom provider; probes the endpoint, then stores the key (asked for hidden)")
  .requiredOption(
    "--protocol <protocol>",
    "openai-chat | openai-responses | anthropic (anthropic baseURL ends with /v1)",
  )
  // Not --base-url: the root program already owns that flag and commander would hand it to the root.
  .requiredOption("--url <url>", "Endpoint base URL, e.g. https://host/v1")
  .option("--models <list>", 'Comma-separated model ids, or "discover" (default: discover via GET /models)')
  .action(async (name: string, opts: { protocol: string; url: string; models?: string }) => {
    const { runProviderAdd } = await import("./cli/provider.js");
    const code = await runProviderAdd(name, opts);
    process.stdout.write("", () => process.exit(code));
  });

provider
  .command("list")
  .description("List custom providers (key variables shown as set/missing, never the key)")
  .action(async () => {
    // The env-store holds the keys the listing reports as set/missing; discovery fills "discover" lists.
    const { loadEnvFileIntoProcess } = await import("./providers/env-store.js");
    loadEnvFileIntoProcess();
    // The catalog too: an entry colliding with official ids is skipped (and warned) only once it is loaded.
    const { discoverThenLoadCatalog } = await import("./providers/custom/discover.js");
    try {
      await discoverThenLoadCatalog();
    } catch (err) {
      console.warn(`[muonroi-cli] model catalog unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    const { runProviderList } = await import("./cli/provider.js");
    process.exit(runProviderList());
  });

provider
  .command("remove <name>")
  .description("Remove a custom provider and its stored key")
  .action(async (name: string) => {
    const { runProviderRemove } = await import("./cli/provider.js");
    const code = await runProviderRemove(name);
    process.stdout.write("", () => process.exit(code));
  });

const keys = program
  .command("keys")
  .description("Manage provider API keys as environment variables (set, list, delete)");

keys
  .command("set <provider>")
  .description("Prompt for a provider API key and store it as an environment variable")
  .action(async (provider: string) => {
    const { runKeysSet } = await import("./cli/keys.js");
    await runKeysSet(provider);
    // Credentials are fully persisted; drain the confirmation before exiting.
    process.stdout.write("", () => process.exit(0));
  });

keys
  .command("list")
  .description("Show provider keys currently set in the environment (masked)")
  .action(async () => {
    const { runKeysList } = await import("./cli/keys.js");
    await runKeysList();
  });

keys
  .command("delete <provider>")
  .description("Delete a stored provider key from the environment")
  .action(async (provider: string) => {
    const { runKeysDelete } = await import("./cli/keys.js");
    await runKeysDelete(provider);
  });

keys
  .command("login <provider>")
  .description("Log in to a provider via OAuth subscription (supported: openai, xai).")
  .action(async (provider: string) => {
    const { runKeysLogin } = await import("./cli/keys.js");
    await runKeysLogin(provider);
  });

keys
  .command("logout <provider>")
  .description("Log out of an OAuth provider and revoke stored tokens")
  .action(async (provider: string) => {
    const { runKeysLogout } = await import("./cli/keys.js");
    await runKeysLogout(provider);
  });

keys
  .command("export <file>")
  .description("Export all provider keys to an encrypted portable bundle (move between devices)")
  .action(async (file: string) => {
    const { runKeysExport } = await import("./cli/keys.js");
    await runKeysExport(file);
  });

keys
  .command("import <file>")
  .description("Import an encrypted bundle of provider keys (created by 'keys export')")
  .action(async (file: string) => {
    const { runKeysImport } = await import("./cli/keys.js");
    await runKeysImport(file);
  });

keys
  .command("set-chat <id>")
  .description(
    "Set a chat-service secret (discord-token, discord-guild-id, slack-token, slack-team-id) in the environment",
  )
  .action(async (id: string) => {
    const { runChatKeySet } = await import("./cli/keys.js");
    if (!["discord-token", "discord-guild-id", "slack-token", "slack-team-id"].includes(id)) {
      console.error(`Unknown chat secret '${id}'. Valid: discord-token, discord-guild-id, slack-token, slack-team-id`);
      process.exit(1);
    }
    const value = (
      await new Promise<string>((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        rl.question(`Paste ${id} value (hidden): `, (answer) => {
          rl.close();
          resolve(answer);
        });
      })
    ).trim();
    if (!value) {
      console.error("Aborted (empty value).");
      process.exit(1);
    }
    await runChatKeySet(id as any, value);
  });

program
  .command("features")
  .description("Discover TUI slash commands and native features without running them")
  .argument("[feature]", "council | ideal")
  .action(async (feature?: string) => {
    const { featureGuide } = await import("./cli/features.js");
    try {
      console.log(featureGuide(feature));
    } catch (error) {
      program.error(error instanceof Error ? error.message : String(error));
    }
  });

const usage = program
  .command("usage")
  .description("Inspect cost ledger and find spend bloat")
  .action(() => {
    usage.outputHelp();
  });

usage
  .command("report")
  .description("Aggregate per-call cost log + product ledger to find where spend grew")
  .option("--by <dim>", "Group by: callsite | role | phase | model | provider", "callsite")
  .option("--date <yyyy-mm-dd>", "Restrict cost-log to a single UTC date")
  .option("--run <productRunId>", "Restrict product ledger to one runId")
  .option("--source <src>", "cost-log | product | both", "both")
  .option("--breakdown", "Show orchestrator system-prompt / tools / messages breakdown")
  .option("--json", "Emit aggregated rows as JSON")
  .action(
    async (opts: { by: string; date?: string; run?: string; source: string; breakdown?: boolean; json?: boolean }) => {
      const { runUsageReport } = await import("./cli/usage-report.js");
      await runUsageReport({
        by: opts.by as "callsite" | "role" | "phase" | "model" | "provider",
        date: opts.date,
        runId: opts.run,
        source: opts.source as "cost-log" | "product" | "both",
        breakdown: opts.breakdown,
        json: opts.json,
      });
    },
  );

usage
  .command("pil")
  .description("Attribute system-prompt size growth to PIL layers (intent/personality/EE/FLOW/context)")
  .option("--date <yyyy-mm-dd>", "Restrict to a single UTC date")
  .option("--top <n>", "Show top N largest prompts", "5")
  .option("--json", "Emit aggregated rows as JSON")
  .action(async (opts: { date?: string; top: string; json?: boolean }) => {
    const { runPilReport } = await import("./cli/pil-report.js");
    await runPilReport({
      date: opts.date,
      top: parseInt(opts.top, 10) || 5,
      json: opts.json,
    });
  });

usage
  .command("forensics <sessionPrefix>")
  .description(
    "Per-event token + cache breakdown for a session (joins usage_events ∪ interaction_logs). Use to verify Phase A/B/C cost-optimization caps.",
  )
  .option("--json", "Emit summary as JSON")
  .action(async (sessionPrefix: string, opts: { json?: boolean }) => {
    const { runCostForensics } = await import("./cli/cost-forensics.js");
    await runCostForensics({ prefix: sessionPrefix, json: opts.json });
  });
const costForensicsCmd = program
  .command("cost-forensics")
  .description("Cost forensics over recorded CLI telemetry")
  .action(() => {
    costForensicsCmd.outputHelp();
  });

costForensicsCmd
  .command("prompt-breakdown")
  .description("Per prepared-request row: exposed tools, per-tool schema chars, top-10 tools, system block chars")
  .option("--session <id>", "Session id or unique prefix")
  .option("--latest", "Use the most recent session")
  .option("--json", "Emit as JSON")
  .action(async (opts: { session?: string; latest?: boolean; json?: boolean }) => {
    const { runPromptBreakdown } = await import("./cli/cost-forensics.js");
    // Root `-s, --session` shares the flag name and consumes it before this subcommand sees it.
    const rootSession = (program.opts() as { session?: string }).session;
    await runPromptBreakdown({ ...opts, session: opts.session ?? rootSession });
  });

usage
  .command("flow-metrics <sessionPrefixes...>")
  .description(
    "Orchestrator efficiency for a session + its sub-sessions and worker jobs: time to first implementation write, delegations by purpose, plan-review rounds/verdicts, bookkeeping calls, worker failures, compactions, orchestrator vs worker cost. Read-only.",
  )
  .option("--json", "Emit the report as JSON")
  .option("--home <dir>", "muonroi home holding delegations/ and usage/ (default ~/.muonroi-cli)")
  .option("--db <path>", "Session database to read (default <home>/muonroi.db); opened read-only")
  .option("--impl-ext <exts>", "Comma-separated extensions that count as implementation (e.g. .cs,.csproj)")
  .option("--baseline <sessionPrefix>", "Also print a before/after table of each session against this baseline")
  .action(
    async (
      sessionPrefixes: string[],
      opts: { json?: boolean; home?: string; db?: string; implExt?: string; baseline?: string },
    ) => {
      const { runFlowMetrics } = await import("./cli/flow-metrics.js");
      await runFlowMetrics(sessionPrefixes, {
        json: opts.json,
        baseline: opts.baseline,
        home: opts.home,
        db: opts.db,
        implExtensions: opts.implExt
          ?.split(",")
          .map((e) => e.trim())
          .filter(Boolean),
      });
    },
  );

usage
  .command("experience")
  .description(
    "Cross-session anti-mù telemetry: how often compaction elides tool outputs and whether the agent recovers them (gates the deferred auto-protect re-architecture).",
  )
  .option("--limit <n>", "Number of most-recent sessions to aggregate", "100")
  .option("--json", "Emit aggregate as JSON")
  .action(async (opts: { limit: string; json?: boolean }) => {
    const { runExperienceReport } = await import("./cli/experience-report.js");
    await runExperienceReport({ limit: parseInt(opts.limit, 10) || 100, json: opts.json });
  });

usage
  .command("security-audit")
  .description(
    "Security posture: yolo/permission overrides, high-risk cmds, shuru audits + cost (from decision-log events)",
  )
  .option("--since <date|7d|1h|30m>", "Restrict to UTC date or relative window")
  .option("--json", "Emit as JSON")
  .option("--format <fmt>", "table | json | md", "table")
  .action(async (opts: { since?: string; json?: boolean; format?: string }) => {
    const { runSecurityAudit } = await import("./cli/usage-report.js");
    await runSecurityAudit({ since: opts.since, json: opts.json, format: opts.format as any });
  });

usage
  .command("perf-regression")
  .description("Perf snapshot + estimator drift (compare baseline stub for later)")
  .option("--compare <file>", "Baseline file for delta")
  .option("--json", "Emit JSON")
  .action(async (opts: { compare?: string; json?: boolean }) => {
    const { runPerfRegression } = await import("./cli/usage-report.js");
    await runPerfRegression({ compare: opts.compare, json: opts.json });
  });

const ee = program.command("ee").description("Experience Engine brain helpers");
ee.command("stop-local")
  .description(
    "Stop the local EE brain started by the connect card's 'Set up local brain' (verifies its pid, port and command line before signalling)",
  )
  .action(async () => {
    const os = await import("node:os");
    const { killLocalBrain } = await import("./ee/local-brain-spawn.js");
    // Same home the setup used (defaultLocalBrainDeps().resolveUserHome = os.homedir()).
    const result = await killLocalBrain({ home: os.homedir() });
    if (result.ok) {
      console.log(`Stopped the local EE brain (pid ${result.pid}, port ${result.port}).`);
      return;
    }
    console.error(result.error);
    process.exitCode = 1;
  });

const mcp = program.command("mcp").description("Manage MCP server configuration");

mcp
  .command("setup-research")
  .description("Configure web research (native fetch_url + web_search; optional MCPs for context7/muonroi-docs)")
  .action(async () => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const ask = (q: string): Promise<string> => new Promise((resolve) => rl.question(q, (a) => resolve(a)));
    try {
      const { runResearchOnboarding } = await import("./mcp/research-onboarding.js");
      const result = await runResearchOnboarding({
        askYesNo: ask,
        askText: ask,
        log: (m) => process.stderr.write(m),
      });
      process.stderr.write(`\nDone. Tavily ${result.tavilyEnabled ? "enabled" : "skipped"}.\n`);
    } finally {
      rl.close();
    }
  });

mcp
  .command("set <id>")
  .description("Prompt for an MCP API key (e.g. tavily) and store it as an environment variable")
  .action(async (id: string) => {
    const { runMcpKeysSet } = await import("./cli/keys.js");
    await runMcpKeysSet(id);
  });

program
  .command("mcp-driver")
  .description("Run the agent-harness MCP driver over stdio")
  .action(async () => {
    const { runHarnessDriver } = await import("@muonroi/agent-harness-core/mcp-server");
    const { opentuiSpawn } = await import("./mcp/opentui-spawn.js");
    // Anchor entry + repo root to THIS file, not the launch cwd. A cwd-derived
    // entry silently breaks (child dies → every tui.* call returns no_driver)
    // whenever the MCP server is launched from outside the muonroi-cli repo
    // (e.g. a project-scoped .mcp.json with no `cwd`, or Claude started in a
    // sibling project). import.meta.url is this compiled src/index.ts.
    const { fileURLToPath } = await import("node:url");
    const { dirname, resolve } = await import("node:path");
    const entry = fileURLToPath(import.meta.url);
    const repoRoot = resolve(dirname(entry), ".."); // src/index.ts → repo root
    await runHarnessDriver(opentuiSpawn, { entry, repoRoot });
  });

program
  .command("tools-mcp")
  .description("Run the muonroi native-tools MCP server over stdio (self-verify; more tools later)")
  .action(async () => {
    const { runToolsMcpServer } = await import("./mcp/tools-server.js");
    await runToolsMcpServer().catch(exitBootError);
  });

program
  .command("self-verify")
  .description(
    "Harness-Verified Self-QA: spawn a child muonroi-cli, drive it through scenarios derived from git diff, and emit regression specs for every passing run",
  )
  .option("--since <ref>", "Git base ref for the diff window", "HEAD~1")
  .option("--max <n>", "Maximum number of scenarios to run", "8")
  .option("--no-emit", "Do not write tests/harness/auto/*.spec.ts on pass")
  .option("--out <dir>", "Override the emitted-spec directory")
  .option("--json", "Print machine-readable JSON report to stdout")
  .option(
    "--agentic",
    "Tier 2: outer LLM drives the child interactively (reads frame deltas + events, decides next step). Requires --goal and --model.",
  )
  .option("--goal <text>", "Free-form goal for agentic mode (e.g. 'open agents modal and add a researcher')")
  .option("--llm <id>", "LLM model id for agentic mode (e.g. 'deepseek-v4-flash')")
  .option("--turns <n>", "Max agentic turns", "20")
  .action(
    async (opts: {
      since: string;
      max: string;
      emit?: boolean;
      out?: string;
      json?: boolean;
      agentic?: boolean;
      goal?: string;
      llm?: string;
      turns: string;
    }) => {
      const log = opts.json ? () => {} : (m: string) => console.log(m);

      if (opts.agentic) {
        if (!opts.goal || !opts.llm) {
          console.error("--agentic requires both --goal and --llm");
          process.exit(2);
        }
        const { runAgenticLoop, createLLMBrain } = await import("./self-qa/agentic-loop.js");
        const brain = await createLLMBrain({ modelId: opts.llm }).catch(exitBootError);
        const report = await runAgenticLoop({
          goal: opts.goal,
          brain,
          maxTurns: Number.parseInt(opts.turns, 10) || 20,
          log,
        });
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          console.log(
            `\n[self-verify agentic] verdict=${report.verdict} | ${report.turns.length} turns | ${report.totalDurationMs}ms`,
          );
          console.log(`  reason: ${report.reason}`);
        }
        process.exit(report.verdict === "fail" ? 1 : 0);
      }

      const { runSelfVerify, selfVerifyExitCode } = await import("./self-qa/index.js");
      const report = await runSelfVerify({
        baseRef: opts.since,
        maxScenarios: Number.parseInt(opts.max, 10) || 8,
        emitSpecs: opts.emit !== false,
        specOutDir: opts.out,
        log,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        const s = report.summary;
        console.log(
          `\n[self-verify] ${s.passed}/${s.total} passed | ${s.failed} failed | ${s.inconclusive} inconclusive | ${report.skipped.length} skipped | ${report.durationMs}ms`,
        );
        if (report.emittedSpecs.length > 0) {
          console.log(`[self-verify] Emitted ${report.emittedSpecs.length} regression spec(s):`);
          for (const path of report.emittedSpecs) console.log(`  ${path}`);
        }
      }
      process.exit(selfVerifyExitCode(report.summary));
    },
  );

program
  .command("export-transcripts")
  .description("One-shot dump of SQLite session history → ~/.experience/muonroi-cli-sessions/ for EE backfill")
  .option("--days <n>", "Only export sessions updated within N days (default 30)", "30")
  .option("--min-messages <n>", "Skip sessions with fewer than N messages (default 4)", "4")
  .option("--dry-run", "List sessions that would be exported without writing files")
  .action(async (opts: { days: string; minMessages: string; dryRun?: boolean }) => {
    const { exportTranscripts } = await import("./ee/export-transcripts.js");
    try {
      const res = await exportTranscripts({
        maxAgeDays: Number.parseInt(opts.days, 10),
        minMessages: Number.parseInt(opts.minMessages, 10),
        dryRun: !!opts.dryRun,
      });
      console.log(
        `[export-transcripts] sessions=${res.totalSessions}  written=${res.written}  skipped_empty=${res.skippedEmpty}  skipped_small=${res.skippedTooSmall}\n  output: ${res.outputRoot}`,
      );
      process.exit(0);
    } catch (e) {
      console.error(`[export-transcripts] failed: ${(e as Error).message}`);
      process.exit(1);
    }
  });

program
  .command("share <user>")
  .description("Add a stakeholder to the current product's Discord channel")
  .option("--product <slug>", "Override product slug (default: most recent run)")
  .option("--display <name>", "Display name for the stakeholder")
  .action(async (user: string, opts: { product?: string; display?: string }) => {
    const token = process.env.MUONROI_DISCORD_TOKEN;
    const guildId = process.env.MUONROI_DISCORD_GUILD_ID;
    if (!token || !guildId) {
      console.error("muonroi share: MUONROI_DISCORD_TOKEN and MUONROI_DISCORD_GUILD_ID must both be set.");
      process.exit(1);
    }
    const { DiscordChatProvider } = await import("./chat/providers/discord/client.js");
    const { runShareCommand } = await import("./cli/share-cmd.js");
    const client = new DiscordChatProvider(token);
    const result = await runShareCommand({
      cwd: process.cwd(),
      user,
      product: opts.product,
      display: opts.display,
      client,
    });
    switch (result.kind) {
      case "granted":
        console.log(`Granted channel access to <@${result.userId}> in product ${result.slug}.`);
        break;
      case "acl-only":
        console.log(`Added <@${result.userId}> to product ${result.slug}. Channel will be granted access on creation.`);
        break;
      case "already-stakeholder":
        console.log(`User <@${result.userId}> is already a stakeholder of ${result.slug}.`);
        break;
      case "perm-error":
        console.error(
          `Failed to grant Discord permission (status=${result.status}). ACL was still updated; user can join when bot has permission.`,
        );
        process.exit(1);
        break;
      case "error":
        console.error(`muonroi share: ${result.message}`);
        process.exit(1);
        break;
    }
  });

program
  .command("reporter")
  .description("Run the P8 reporter agent — polls Discord and serves progress queries")
  .requiredOption("--run <runId>", "Run ID to observe")
  .option("--product-slug <slug>", "Product slug (inferred from run manifest if omitted)")
  .option("--daily-budget <usd>", "Daily LLM budget in USD (default 0.50)", "0.50")
  .action(async (opts: { run: string; productSlug?: string; dailyBudget?: string }) => {
    const { runReporterCmd } = await import("./cli/reporter-cmd.js");
    try {
      await runReporterCmd({ run: opts.run, productSlug: opts.productSlug, dailyBudget: opts.dailyBudget });
      process.exit(0);
    } catch (e) {
      console.error(`muonroi reporter: ${(e as Error).message}`);
      process.exit(1);
    }
  });

program.parse();

function formatContext(tokens: number): string {
  if (tokens >= 1_000_000) return `${tokens / 1_000_000}M`;
  return `${tokens / 1_000}K`;
}
