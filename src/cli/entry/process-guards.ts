/**
 * Process-level guards of the CLI: exit cleanly on SIGTERM, fail fast on an uncaught exception or
 * unhandled rejection — except while the interactive TUI owns the terminal (`setTuiActive`), when a
 * stray rejection is only recorded — and leave an exit / signal breadcrumb on the way out.
 * `installProcessGuards()` registers everything, in this order, once from the entry.
 */
import { breadcrumb, getLastBreadcrumb } from "../../council/crash-breadcrumb.js";
import { appendCrashLog } from "../../utils/crash-log.js";
import { formatRejection } from "../../utils/format-rejection.js";
import { forwardToTerminal, logger } from "../../utils/logger.js";
import { installConsoleLogging } from "../../utils/logging-host.js";
import { installStderrMirror, restoreStderrMirror } from "../../utils/stderr-mirror.js";

export const exitCleanlyOnSigterm = () => {
  process.exit(0);
};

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

export function installProcessGuards(): void {
  process.on("SIGTERM", exitCleanlyOnSigterm);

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
  // CAVEAT, already known in the entry (see the mock-recording dump wiring in
  // harness-seams.ts): on Windows + bun, `process.on("exit")` callbacks have been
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
  // Conventional 128+signum exit codes; the mock-recording wiring in
  // harness-seams.ts already uses 130/143 for SIGINT/SIGTERM, so this matches.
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
}
