/**
 * Interactive-session teardown: hands the terminal back in a clean main-screen state (Kitty keyboard,
 * raw mode, mouse tracking, bracketed paste, alt-screen undone; crash handlers back to fail-fast), then
 * either exits — holding an interactive shell open on single-pane terminals such as WezTerm — or
 * relaunches the CLI into another session (a no-op hand-off event under the agent harness).
 */
import type { CliRenderer } from "@opentui/core";
import type { Agent } from "../../orchestrator/orchestrator";
import { setTuiActive } from "./process-guards.js";

export function createTuiExitHandlers({
  renderer,
  agent,
  relaunchWithSession,
}: {
  renderer: CliRenderer;
  agent: Agent;
  relaunchWithSession: (sessionId: string, opts: { supervise: boolean }) => void;
}): { onExit: () => void; onRelaunch: (sessionId: string) => void } {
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

  return { onExit, onRelaunch };
}
