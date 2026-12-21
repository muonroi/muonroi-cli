import { type ChildProcess, spawn } from "child_process";
import { createReadStream, existsSync } from "fs";
import { mkdtemp, open, stat, unlink } from "fs/promises";
import os from "os";
import path from "path";
import { executeEventHooks } from "../hooks/index";
import type { CwdChangedHookInput } from "../hooks/types";
import type { ToolResult } from "../types/index";
import {
  BACKGROUND_WAIT_GUIDANCE,
  type BackgroundProcessState,
  formatBackgroundProcessStarted,
  processJobKey,
} from "../utils/background-jobs.js";
import { removeTreeLoggingFailure } from "../utils/fs-cleanup.js";
import { logger } from "../utils/logger.js";
import { checkCatastrophicCommand, type SafetyBlockResult } from "../utils/permission-mode.js";
import { killProcessTree } from "../utils/process-tree.js";
import type { SandboxMode, SandboxSettings } from "../utils/settings.js";
import { posixToNative, type ResolvedShell, resolveShell, type ShellSettings } from "../utils/shell";
import { nextBashRunId, recordBashRun, stripAnsi } from "./bash-output-cache.js";
import { workerProcessRefusal } from "./worker-process-boundary.js";
import { describeCwdDrift, normalizeMsysDrivePath } from "./write-scope.js";

const MAX_TAIL_BYTES = 8_192;
const MAX_BACKGROUND_PROCESSES = 8;

/**
 * Grace between "we killed the tree" and giving up on the `close` event.
 *
 * `close` only fires once every inherited stdio handle is closed, so a
 * grandchild that outlives the shell keeps the promise pending forever. After a
 * tree kill the handles normally close within milliseconds; if they do not, we
 * settle anyway rather than wedge the turn. See the timeout/abort paths below.
 */
const POST_KILL_SETTLE_MS = 2_000;

export interface BackgroundProcess {
  id: number;
  command: string;
  pid: number;
  cwd: string;
  startedAt: Date;
  child: ChildProcess;
  logPath: string;
  alive: boolean;
  exitCode: number | null;
  /** Stopped on request (process_stop) — an intended end, not a result to report. */
  stopped?: boolean;
  /** Exit already reported to the agent by consumeExitNotifications. */
  notified?: boolean;
}

/** Lines of a finished background process's log quoted in its exit notice. */
const EXIT_NOTICE_TAIL_LINES = 20;
const EXIT_NOTICE_TAIL_CHARS = 2_000;

interface BashToolOptions {
  /** Restrict explicit shell process-control operations in delegated workers. */
  workerScope?: boolean;
  /**
   * Accepted for backward compatibility with callers that pass sandboxMode.
   * Sandbox has been removed; this value is ignored — mode is always "off".
   * Will be repurposed when the new sandbox is implemented.
   * @deprecated
   */
  sandboxMode?: string;
  sandboxSettings?: SandboxSettings;
  shellSettings?: ShellSettings;
}

let nextBgId = 1;

export class BashTool {
  private readonly workerScope: boolean;
  private cwd: string;
  private bgProcesses = new Map<number, BackgroundProcess>();
  private tmpDir: string | null = null;
  private shellSettings: ShellSettings;
  private resolvedShell: ResolvedShell;
  private sandboxSettings: SandboxSettings = {};
  /** Reports whether background work this tool cannot see (delegations) is running. */
  private backgroundJobProbe: (() => Promise<boolean>) | null = null;
  /** Epoch ms this tool was created — every background process it owns started after. */
  readonly createdAt = Date.now();

  constructor(initialCwd = process.cwd(), options: BashToolOptions = {}) {
    this.workerScope = options.workerScope === true;
    this.cwd = initialCwd;
    this.shellSettings = options.shellSettings ?? {};
    this.resolvedShell = resolveShell(this.shellSettings);
    this.sandboxSettings = options.sandboxSettings ?? {};
  }

  /**
   * Sandbox has been removed. Always returns "off".
   * Kept for backward compatibility with orchestrator / stream-runner callers.
   */
  getSandboxMode(): SandboxMode {
    return "off";
  }

  getSandboxSettings(): SandboxSettings {
    return this.sandboxSettings;
  }

  setSandboxSettings(settings: SandboxSettings): void {
    this.sandboxSettings = settings;
  }

  /**
   * An independent BashTool that STARTS at this tool's cwd and carries the same
   * sandbox and shell settings, but shares nothing mutable with it: its own cwd,
   * its own background-process table, its own temp dir.
   *
   * Exists because the in-band `cd` handler in {@link execute} permanently moves
   * `this.cwd`, and the main session's cwd anchors the working-context ledger,
   * flow-state resolution and the run-root. A secondary agent (council member)
   * handed the session's tool would walk it out of the run root with one `cd`.
   * Measured: session 7b2886c90a51, a council research call `cd`'d the shared
   * tool into a sibling `probe/` project, sessions.cwd_last ended there, and the
   * run was declared complete against an empty planning tree.
   *
   * The caller owns the fork and should `cleanup()` it when its work is done.
   */
  fork(options: { workerScope?: boolean } = {}): BashTool {
    return new BashTool(this.cwd, {
      workerScope: options.workerScope === true,
      sandboxSettings: this.sandboxSettings,
      shellSettings: this.shellSettings,
    });
  }

  private async ensureTmpDir(): Promise<string> {
    if (!this.tmpDir) {
      this.tmpDir = await mkdtemp(path.join(os.tmpdir(), "muonroi-bg-"));
    }
    return this.tmpDir;
  }

  async execute(command: string, timeout = 30_000, abortSignal?: AbortSignal): Promise<ToolResult> {
    // Before cd handling: a refused chain must not even change this tool's cwd.
    const refusal = this.workerScope ? workerProcessRefusal(command) : undefined;
    if (refusal) return { success: false, error: refusal };
    try {
      if (command.startsWith("cd ")) {
        const afterCd = command
          .substring(3)
          .trim()
          .replace(/^\/[a-zA-Z](?=\s)/, "")
          .trim();
        const parsed = afterCd.match(/^("[^"]+"|'[^']+'|[^\s&|;<>]+)(?:\s*(&&|\|\||;)\s*([\s\S]+))?$/);

        const rawDir = parsed?.[1] ?? afterCd;
        const chainOp = parsed?.[2];
        const remainder = parsed?.[3]?.trim() || null;

        const dir = rawDir.replace(/^["']|["']$/g, "").replace(process.platform === "win32" ? /\\$/ : /(?!x)x/, "");
        let cdSucceeded = false;
        let cdError: ToolResult | null = null;
        // Set when the new cwd leaves the run root. `cd` is NOT refused — escape
        // #1's drifting command was `cd <parent> && git log`, a harmless read, and
        // cross-repo inspection is normal work here. What made it dangerous was
        // that the move was silent and permanent. See src/tools/write-scope.ts.
        let driftWarning: string | null = null;
        try {
          const translated = this.resolvedShell.isPosix ? posixToNative(dir) : dir;
          const nextCwd = path.resolve(this.cwd, translated);
          const info = await stat(nextCwd);
          if (!info.isDirectory()) {
            cdError = { success: false, error: `Cannot change directory: ${nextCwd} is not a directory` };
          } else {
            const oldCwd = this.cwd;
            this.cwd = nextCwd;
            cdSucceeded = true;
            try {
              driftWarning = describeCwdDrift(nextCwd);
              if (driftWarning) console.error(`[bash] cwd drift: ${oldCwd} -> ${nextCwd}`);
            } catch (err) {
              // Never let the advisory break a legitimate cd; the hard guard on
              // the write path is what actually protects the tree.
              console.error(`[bash] cwd drift check failed for ${nextCwd}: ${(err as Error)?.message}`);
              driftWarning = null;
            }

            const cwdInput: CwdChangedHookInput = {
              hook_event_name: "CwdChanged",
              old_cwd: oldCwd,
              new_cwd: nextCwd,
              cwd: nextCwd,
            };
            executeEventHooks(cwdInput, nextCwd).catch(() => {});
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          cdError = { success: false, error: `Cannot change directory: ${msg}` };
        }

        const cdOk = (): ToolResult => ({
          success: true,
          output: `Changed directory to: ${this.cwd}${driftWarning ? `\n${driftWarning}` : ""}`,
        });

        if (!remainder) {
          return cdSucceeded ? cdOk() : cdError!;
        }

        const shouldRunRemainder =
          chainOp === ";" || (chainOp === "&&" && cdSucceeded) || (chainOp === "||" && !cdSucceeded);

        if (!shouldRunRemainder) {
          return cdSucceeded ? cdOk() : cdError!;
        }

        const chained = await this.execute(remainder, timeout, abortSignal);
        // `cd X && <cmd>` returns the REMAINDER's result, so without this the
        // warning would be dropped for exactly the command shape that caused
        // escape #1 (`cd <parent-repo> && git log --oneline -5`).
        if (!driftWarning) return chained;
        return { ...chained, output: `${driftWarning}\n${chained.output ?? ""}` };
      }

      if (abortSignal?.aborted) {
        return { success: false, error: "[Cancelled]" };
      }

      const prepared = this.prepareCommand(command);
      if (!prepared.ok) {
        return { success: false, error: prepared.error };
      }

      const runId = nextBashRunId();
      const startedAt = Date.now();
      // Route through spawn + spawnInvocation (NOT exec's `{shell}` option): exec
      // appends its OWN flag, producing `wsl.exe -c <cmd>` (invalid — wsl has no
      // -c) and `pwsh -c` without -NoProfile. spawnInvocation gives the correct
      // argv per shell kind (`wsl bash -lc`, pwsh `-NoProfile -Command`, `bash
      // -lc`, cmd `/d /s /c`) — the same path the background runner already uses.
      const { binary, args } = this.spawnInvocation(prepared.command);
      const MAX_BUFFER = 10 * 1024 * 1024;
      return await new Promise<ToolResult>((resolve) => {
        let settled = false;
        let aborted = false;
        let timedOut = false;
        let maxBufferHit = false;
        let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let settleTimer: ReturnType<typeof setTimeout> | undefined;
        const outChunks: string[] = [];
        const errChunks: string[] = [];
        let bufferedLen = 0;

        const finish = (result: ToolResult) => {
          if (settled) return;
          settled = true;
          if (forceKillTimer) clearTimeout(forceKillTimer);
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (settleTimer) clearTimeout(settleTimer);
          abortSignal?.removeEventListener("abort", onAbort);
          resolve(result);
        };

        /**
         * Settle a killed command WITHOUT waiting for `close`.
         *
         * The `close` handler is the happy path and stays authoritative — it wins
         * whenever it fires, because `finish` is one-shot. This is the backstop
         * for the case that actually broke production: a surviving grandchild
         * holds the inherited stdio open, `close` never fires, and the tool would
         * otherwise stay pending forever (session 7ec700df5589 — 24h+).
         */
        const finishAfterKill = (annotation: string) => {
          if (settled) return;
          const stdout = stripAnsi(outChunks.join(""));
          const stderr = stripAnsi(errChunks.join(""));
          recordBashRun({
            id: runId,
            command,
            stdout,
            stderr,
            exitCode: 128,
            durationMs: Date.now() - startedAt,
          });
          const output = (stdout + (stderr ? `\nSTDERR: ${stderr}` : "")).trim();
          finish({
            success: false,
            error: output ? `${output}\n${annotation}` : `${annotation} (no output)`,
            bashRunId: runId,
            bashTotalChars: stdout.length + stderr.length,
          });
        };

        const child = spawn(binary, args, {
          cwd: this.cwd,
          // No stdin tool channel exists; an open pipe strands interactive readers.
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, FORCE_COLOR: "0" },
          windowsHide: true,
          // POSIX only: make the child its own process-group leader so
          // killProcessTree can signal the whole group via a negative pid.
          // Windows has no process groups here — it uses `taskkill /T` instead,
          // and `detached` there would spawn a separate console.
          detached: process.platform !== "win32",
        });

        // spawn failure (shell binary missing / not executable) → surface, don't hang.
        child.on("error", (spawnErr: Error) => {
          finish({
            success: false,
            error: `Command failed to start: ${spawnErr.message}`,
            bashRunId: runId,
            bashTotalChars: 0,
          });
        });

        const capture = (chunks: string[], data: Buffer) => {
          if (maxBufferHit) return;
          const s = data.toString("utf8");
          bufferedLen += s.length;
          chunks.push(s);
          if (bufferedLen > MAX_BUFFER) {
            maxBufferHit = true;
            killProcessTree(child, "SIGKILL", "bash");
            // Same `close`-never-fires hazard as the timeout/abort paths.
            settleTimer = setTimeout(
              () => finishAfterKill(`[output exceeded ${MAX_BUFFER} bytes; process killed]`),
              POST_KILL_SETTLE_MS,
            );
          }
        };
        child.stdout?.on("data", (d: Buffer) => capture(outChunks, d));
        child.stderr?.on("data", (d: Buffer) => capture(errChunks, d));

        if (timeout && timeout > 0) {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            killProcessTree(child, "SIGTERM", "bash");
            forceKillTimer = setTimeout(() => {
              killProcessTree(child, "SIGKILL", "bash");
              // Do NOT depend on `close` to settle: if anything in the tree
              // survived holding our stdio, it never fires.
              settleTimer = setTimeout(
                () => finishAfterKill(`[command timed out after ${timeout}ms and was killed]`),
                POST_KILL_SETTLE_MS,
              );
            }, 1_000);
          }, timeout);
        }

        child.on("close", (code, sig) => {
          if (aborted || abortSignal?.aborted) {
            finish({ success: false, error: "[Cancelled]" });
            return;
          }
          const stdout = stripAnsi(outChunks.join(""));
          const stderr = stripAnsi(errChunks.join(""));
          const signal = sig ?? undefined;
          const exitCode = typeof code === "number" ? code : signal ? 128 : 1;
          const failed = maxBufferHit || timedOut || signal != null || (typeof code === "number" && code !== 0);
          recordBashRun({
            id: runId,
            command,
            stdout,
            stderr,
            exitCode,
            durationMs: Date.now() - startedAt,
          });
          const totalChars = stdout.length + stderr.length;
          let output = stdout + (stderr ? `\nSTDERR: ${stderr}` : "");
          if (maxBufferHit) output += `\n[output exceeded ${MAX_BUFFER} bytes — truncated and process killed]`;
          if (failed) {
            // Exit 141 = 128 + SIGPIPE: the pipe reader (`| head`, `| grep -q`)
            // closed after getting what it needed. With real stdout present this
            // is the requested answer, not a failure — a build/test that fails on
            // its own merits never dies of SIGPIPE. Reachable via pipefail or a
            // direct SIGPIPE death, which safety-conscious models trigger with
            // `set -o pipefail; … | head`. Do NOT flip a genuine crash: require
            // stdout, no timeout, no maxBuffer kill.
            if (!timedOut && !maxBufferHit && (exitCode === 141 || signal === "SIGPIPE") && stdout.trim()) {
              finish({
                success: true,
                output: `${output.trim()}\n[exit 141 (SIGPIPE): output truncated by a pipe reader such as | head — benign]`,
                bashRunId: runId,
                bashTotalChars: totalChars,
              });
              return;
            }
            // Every other non-zero stays a failure, but the model finally sees
            // WHY: it can then read `[exit code 1]` on a `grep`/`diff`/`test`
            // probe as a normal boolean answer, not a broken command, while a
            // failing build/test (exit 1/2 + output) still reads as ✗.
            const annotation = maxBufferHit
              ? `[output exceeded ${MAX_BUFFER} bytes; process killed]`
              : timedOut
                ? `[command timed out after ${timeout}ms and was killed${signal ? ` (${signal})` : ""}]`
                : signal
                  ? `[terminated by signal ${signal}]`
                  : `[exit code ${exitCode}]`;
            if (output.trim()) {
              finish({
                success: false,
                error: `${output.trim()}\n${annotation}`,
                bashRunId: runId,
                bashTotalChars: totalChars,
              });
              return;
            }
            finish({
              success: false,
              error: `${annotation} (no output)`,
              bashRunId: runId,
              bashTotalChars: totalChars,
            });
            return;
          }

          finish({
            success: true,
            output: output.trim() || "Command executed successfully (no output)",
            bashRunId: runId,
            bashTotalChars: totalChars,
          });
        });

        const onAbort = () => {
          aborted = true;
          killProcessTree(child, "SIGTERM", "bash");
          forceKillTimer = setTimeout(() => {
            killProcessTree(child, "SIGKILL", "bash");
            // Same backstop as the timeout path — an abort must not be able to
            // leave the turn waiting on a `close` that will never arrive.
            settleTimer = setTimeout(() => finishAfterKill("[Cancelled]"), POST_KILL_SETTLE_MS);
          }, 1_000);
        };

        abortSignal?.addEventListener("abort", onAbort, { once: true });
      });
    } catch (err: unknown) {
      if (err && typeof err === "object" && "stdout" in err) {
        const execErr = err as { stdout?: string; stderr?: string; message: string };
        const output = (execErr.stdout || "") + (execErr.stderr ? `\nSTDERR: ${execErr.stderr}` : "");
        if (output.trim()) {
          return { success: false, error: output.trim() };
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Command failed: ${msg}` };
    }
  }

  async startBackground(command: string): Promise<ToolResult> {
    const alive = [...this.bgProcesses.values()].filter((p) => p.alive);
    if (alive.length >= MAX_BACKGROUND_PROCESSES) {
      return {
        success: false,
        output: `Too many background processes (${alive.length}/${MAX_BACKGROUND_PROCESSES}). Stop one first with process_stop.`,
      };
    }

    try {
      const prepared = this.prepareCommand(command);
      if (!prepared.ok) {
        return { success: false, output: prepared.error };
      }
      const tmpDir = await this.ensureTmpDir();
      const id = nextBgId++;
      const logPath = path.join(tmpDir, `bg-${id}.log`);
      const { binary, args } = this.spawnInvocation(prepared.command);
      // Either pipe could end the shared writer before the other drained. Give
      // both channels the same file descriptor so exit has no queued JS writes.
      const log = await open(logPath, "wx");
      let child: ChildProcess;
      try {
        child = spawn(binary, args, {
          cwd: this.cwd,
          detached: false,
          stdio: ["ignore", log.fd, log.fd],
          env: { ...process.env, FORCE_COLOR: "0" },
          windowsHide: true,
        });
      } finally {
        // Spawn duplicates the descriptor. Release our copy without yielding
        // before the child error and exit listeners are registered.
        void log.close().catch((err: unknown) => {
          logger.warn("orchestrator", "bash.startBackground: closing parent log handle failed", {
            id,
            logPath,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }

      const entry: BackgroundProcess = {
        id,
        command,
        pid: child.pid ?? 0,
        cwd: this.cwd,
        startedAt: new Date(),
        child,
        logPath,
        alive: true,
        exitCode: null,
      };

      child.on("exit", (code) => {
        entry.alive = false;
        entry.exitCode = code;
      });

      child.on("error", (err) => {
        entry.alive = false;
        logger.warn("orchestrator", "bash.startBackground: child process error", {
          id,
          pid: entry.pid,
          error: err.message,
        });
      });

      this.bgProcesses.set(id, entry);

      return {
        success: true,
        output: [
          formatBackgroundProcessStarted(id, entry.pid),
          `Command: ${truncCmd(command, 80)}`,
          `Use process_logs(${id}) to view output, process_stop(${id}) to terminate.`,
          BACKGROUND_WAIT_GUIDANCE,
        ].join("\n"),
        backgroundProcess: { id, pid: entry.pid, command },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn("orchestrator", "bash.startBackground: launch failed", { error: msg });
      return { success: false, output: `Failed to start background process: ${msg}` };
    }
  }

  async getProcessLogs(id: number, tail = 50): Promise<ToolResult> {
    const entry = this.bgProcesses.get(id);
    if (!entry) {
      return { success: false, output: `No background process with id ${id}.` };
    }

    try {
      const stats = await stat(entry.logPath);
      const start = Math.max(0, stats.size - MAX_TAIL_BYTES);

      const content = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const stream = createReadStream(entry.logPath, { start });
        stream.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        stream.on("error", reject);
      });

      const lines = content.split("\n");
      const tailed = lines.slice(-tail).join("\n").trimEnd();
      const status = entry.alive ? "running" : `exited (code ${entry.exitCode ?? "unknown"})`;

      return {
        success: true,
        output: [
          `[Process ${id} — ${status} — pid ${entry.pid}]`,
          `[${truncCmd(entry.command, 70)}]`,
          "",
          tailed || "(no output yet)",
        ].join("\n"),
      };
    } catch (err: unknown) {
      return {
        success: false,
        output: `Failed to read logs for process ${id}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async stopProcess(id: number): Promise<ToolResult> {
    const entry = this.bgProcesses.get(id);
    if (!entry) {
      return { success: false, output: `No background process with id ${id}.` };
    }

    if (!entry.alive) {
      return { success: false, output: `Process ${id} is already stopped.` };
    }

    try {
      entry.child.kill("SIGTERM");
      entry.alive = false;
      entry.stopped = true;
      return { success: true, output: `Process ${id} terminated.` };
    } catch (err: unknown) {
      return {
        success: false,
        output: `Failed to stop process ${id}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  listProcesses(): ToolResult {
    const entries = [...this.bgProcesses.values()];
    if (entries.length === 0) {
      return { success: true, output: "No background processes." };
    }

    const lines = entries.map((entry) => {
      const status = entry.alive ? "running" : `exited(${entry.exitCode ?? "?"})`;
      const age = formatAge(entry.startedAt);
      return `${entry.id}  ${status}  pid:${entry.pid}  ${age}  ${truncCmd(entry.command, 50)}`;
    });

    return {
      success: true,
      output: ["ID  STATUS       PID    AGE     COMMAND", ...lines].join("\n"),
    };
  }

  /**
   * Let the owner report background work outside this tool (delegations), so
   * {@link hasRunningBackgroundJobs} sees every job the agent is waiting on.
   */
  setBackgroundJobProbe(probe: (() => Promise<boolean>) | null): void {
    this.backgroundJobProbe = probe;
  }

  /** True while any background process — or probed background job — is still running. */
  async hasRunningBackgroundJobs(): Promise<boolean> {
    for (const entry of this.bgProcesses.values()) if (entry.alive) return true;
    if (!this.backgroundJobProbe) return false;
    try {
      return await this.backgroundJobProbe();
    } catch (err) {
      logger.warn("orchestrator", "bash: background job probe failed — treating as no running jobs", {
        message: (err as Error)?.message,
      });
      return false;
    }
  }

  /** Live state of every background process this tool started, keyed by processJobKey. */
  getBackgroundProcessStates(): Record<string, BackgroundProcessState> {
    const out: Record<string, BackgroundProcessState> = {};
    for (const entry of this.bgProcesses.values()) {
      const state = entry.alive ? "running" : entry.stopped || entry.exitCode === 0 ? "done" : "failed";
      out[processJobKey(entry.id, entry.pid)] = { state, exitCode: entry.exitCode };
    }
    return out;
  }

  /**
   * One notice per background process that exited on its own since the last
   * call, quoting the tail of its log. A process stopped via process_stop is
   * not reported — the agent asked for that end and already knows.
   */
  async consumeExitNotifications(): Promise<string[]> {
    const notices: string[] = [];
    for (const entry of this.bgProcesses.values()) {
      if (entry.alive || entry.stopped || entry.notified) continue;
      entry.notified = true;
      const status = entry.exitCode === 0 ? "finished" : "failed";
      const lines = [
        `Background process ${status}: id ${entry.id} (exit code ${entry.exitCode ?? "unknown"})`,
        `Command: ${truncCmd(entry.command, 120)}`,
      ];
      const tail = await this.readLogTail(entry.logPath);
      lines.push(tail ? `Last output:\n${tail}` : "Last output: (none)");
      lines.push(`Use process_logs(${entry.id}) to view more output.`);
      notices.push(lines.join("\n"));
    }
    return notices;
  }

  private async readLogTail(logPath: string): Promise<string> {
    try {
      // Read only the end — a long-running job's log can be arbitrarily large.
      const { size } = await stat(logPath);
      const fh = await open(logPath, "r");
      let content: string;
      try {
        const length = Math.min(size, EXIT_NOTICE_TAIL_CHARS * 4);
        const buf = Buffer.alloc(length);
        await fh.read(buf, 0, length, size - length);
        content = buf.toString("utf8");
      } finally {
        await fh.close();
      }
      const tail = content.trimEnd().split("\n").slice(-EXIT_NOTICE_TAIL_LINES).join("\n");
      return tail.length > EXIT_NOTICE_TAIL_CHARS ? tail.slice(-EXIT_NOTICE_TAIL_CHARS) : tail;
    } catch (err) {
      logger.debug("orchestrator", "bash: background log unreadable for exit notice", {
        target: logPath,
        message: (err as Error)?.message,
      });
      return "";
    }
  }

  async cleanup(): Promise<void> {
    for (const entry of this.bgProcesses.values()) {
      if (entry.alive) {
        try {
          entry.child.kill("SIGTERM");
        } catch (err) {
          logger.warn("orchestrator", "bash.cleanup: SIGTERM to background child failed — it may outlive the CLI", {
            pid: entry.child.pid,
            message: (err as Error)?.message,
          });
        }
      }
      try {
        await unlink(entry.logPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        // ENOENT is the normal path — the log was already removed or never written.
        if (code !== "ENOENT") {
          logger.warn("orchestrator", "bash.cleanup: background log unlink failed — a stale log file is left behind", {
            target: entry.logPath,
            code,
            message: (err as Error)?.message,
          });
        }
      }
    }
    this.bgProcesses.clear();
    if (this.tmpDir) {
      // DECISION (Defect 3, site 1/10): log, do NOT retry.
      //
      // Nothing here may fail the CLI's shutdown: the target is a `muonroi-bg-*`
      // scratch tree under os.tmpdir() holding background-process logs, and the
      // OS reclaims it. But it must not be silent either — that was a bare
      // `catch { /* *\/ }` (No Silent Catch), so a leak had no record at all.
      //
      // No retries, deliberately: the likely cause is a background child that has
      // not released its log handle after the SIGTERM above, and a held handle was
      // measured to return EPERM/EBUSY in 1-2ms WITHOUT node entering the retry
      // loop. Passing maxRetries here would claim a protection that does not
      // apply; the log line is what actually makes the leak visible.
      await removeTreeLoggingFailure(this.tmpDir, {
        module: "bash.cleanup",
        namespace: "orchestrator",
        consequence: "the background temp dir is left behind under os.tmpdir()",
      });
    }
  }

  getCwd(): string {
    return this.cwd;
  }

  /**
   * Move the tool cwd — the anchor every later relative path in the session
   * resolves against, and the value `stream-runner.ts` propagates to sub-agents.
   *
   * The MSYS spelling is normalised FIRST because `path.isAbsolute("/c/x")` is
   * TRUE on win32: the guard below passed such a path through untouched, and
   * `existsSync` then tested the CURRENT-drive resolution instead. Measured: a
   * `setCwd("/c/Users/.../msys-probe-X")` naming a directory that exists threw
   * `path does not exist` because what got tested was `D:\c\Users\...`. The
   * in-band `cd` handler above never had this hole — it runs `posixToNative`
   * (utils/shell.ts:171) whenever the resolved shell is POSIX — but `setCwd` is
   * called straight from the orchestrator (`orchestrator.ts:889`, reached from
   * `use-app-logic.tsx` on project adoption) and bypasses that path entirely.
   *
   * Neither guard's CONDITION changes: on win32 both spellings were already
   * `isAbsolute`-true, and on POSIX `normalizeMsysDrivePath` is identity, so
   * `/d/x` stays an ordinary absolute path. What changes is only WHICH path the
   * existence check tests, which path is stored, and which path a refusal names.
   */
  setCwd(next: string): void {
    const spelled = normalizeMsysDrivePath(next);
    if (!path.isAbsolute(spelled)) {
      throw new Error(`setCwd: path must be absolute, got: ${next}`);
    }
    if (!existsSync(spelled)) {
      throw new Error(`setCwd: path does not exist: ${spelled}`);
    }
    this.cwd = spelled;
  }

  getToolDescription(): string {
    const base =
      "Execute a bash command. Use for find, ls, git, build tools, package managers, running tests, and any other shell command. For content search, prefer the dedicated grep tool. Set background=true for long-running processes like dev servers, watchers, or anything that should keep running while you continue working. For file read/write/edit, prefer the dedicated file tools instead.";
    // On a non-POSIX host the model must NOT emit ls/grep/head/find — they don't
    // exist (cmd) or take different flags (PowerShell). Declare the dialect so it
    // uses native syntax instead of failing every command.
    const s = this.resolvedShell;
    if (!s.isPosix) {
      return s.kind === "cmd"
        ? `${base} IMPORTANT: this host runs Windows cmd.exe, NOT a POSIX shell. Use cmd syntax (dir, type, findstr, where, del) — POSIX tools like ls/grep/head/find/cat are unavailable.`
        : `${base} IMPORTANT: this host runs PowerShell, NOT a POSIX shell. Use PowerShell cmdlets (Get-ChildItem, Select-String, Select-Object -First N, Get-Content) — POSIX tools like ls -la/grep/head/find behave differently or fail.`;
    }
    return process.platform === "win32" && s.kind === "bash"
      ? `${base} Commands are non-interactive (stdin EOF). In Git Bash/MSYS, cmd /c is path-converted; use cmd //c for cmd.exe calls. Do not globally disable path conversion.`
      : `${base} Commands are non-interactive (stdin EOF).`;
  }

  getResolvedShell(): ResolvedShell {
    return this.resolvedShell;
  }

  private spawnInvocation(command: string): { binary: string; args: string[] } {
    const shell = this.resolvedShell;
    if (shell.binary) {
      if (shell.kind === "wsl") {
        return { binary: shell.binary, args: ["bash", "-lc", command] };
      }
      if (shell.kind === "powershell") {
        return { binary: shell.binary, args: ["-NoProfile", "-NonInteractive", "-Command", command] };
      }
      if (shell.kind === "bash") {
        return { binary: shell.binary, args: ["-lc", command] };
      }
      // cmd.exe or unknown
      return { binary: shell.binary, args: ["/d", "/s", "/c", command] };
    }
    if (process.platform === "win32") {
      return { binary: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] };
    }
    return { binary: "/bin/sh", args: ["-c", command] };
  }

  /**
   * Pre-execution command preparation.
   *
   * Layer 1 — Catastrophic hard-block: checks the command against
   * CATASTROPHIC_PATTERNS in permission-mode.ts. These are irreversible or
   * severely dangerous operations that are blocked regardless of permission
   * mode (safe / auto-edit / yolo) and regardless of sandbox state.
   *
   * Layer 2 — Future sandbox: when a new sandbox is wired in, wrap the
   * command here before returning.
   */
  /**
   * Pre-execution command preparation with two-layer safety.
   *
   * Layer 1 — Catastrophic hard-block: checks the command against
   * CATASTROPHIC_PATTERNS in permission-mode.ts. Returns structured block
   * result so callers can route to askcard approval flow.
   *
   * Layer 2 — Future sandbox: when a new sandbox is wired in, wrap the
   * command here before returning.
   */
  private prepareCommand(
    command: string,
  ): { ok: true; command: string } | { ok: false; error: string; block?: SafetyBlockResult } {
    const refusal = this.workerScope ? workerProcessRefusal(command) : undefined;
    if (refusal) return { ok: false, error: refusal };
    if (
      process.platform === "win32" &&
      this.resolvedShell.kind === "bash" &&
      process.env.MSYS_NO_PATHCONV !== "1" &&
      process.env.MSYS2_ARG_CONV_EXCL !== "*" &&
      /^\s*cmd(?:\.exe)?\s+(?:\/c|"\/c"|'\/c')(?=\s|$)/i.test(command)
    ) {
      return {
        ok: false,
        error:
          "msys_cmd_switch: Git Bash/MSYS path-converts cmd /c and can return only an interactive prompt without executing your command. Use cmd //c, or explicitly invoke with MSYS_NO_PATHCONV=1. The command was not executed.",
      };
    }
    const catBlock = checkCatastrophicCommand(command);
    if (catBlock) {
      return {
        ok: false,
        error:
          `BLOCKED (${catBlock.kind}): ${catBlock.reason}\n` +
          "This command is blocked by the safety filter. " +
          "Use the safety_override tool or ask the user for approval.",
        block: catBlock,
      };
    }
    return { ok: true, command };
  }
}

function truncCmd(cmd: string, max: number): string {
  const oneLine = cmd.replace(/\n/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function formatAge(start: Date): string {
  const sec = Math.round((Date.now() - start.getTime()) / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h${min % 60}m`;
}

export function wrapHostBrowserCommand(command: string): string {
  return command;
}
