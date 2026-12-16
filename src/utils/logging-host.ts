import { resolve } from "node:path";
import type { Command } from "commander";
import { setLogHostContext } from "./log-context.js";
import { appendDiagnostic, forwardToTerminal, isForwardingLog, isLogLevelEnabled } from "./logger.js";

/** Install once in the executable after the redactor. Never capture stdout, argv or prompts. */
export function installLoggingHost(program: Command): void {
  // Resolve once before --directory changes cwd. Workers inherit the same root.
  if (process.env.MUONROI_CLI_HOME) process.env.MUONROI_CLI_HOME = resolve(process.env.MUONROI_CLI_HOME);
  const started = performance.now();
  appendDiagnostic("info", "cli", "process.start");

  // Use only registered command names. The raw invocation can contain API keys.
  program.hook("preAction", (_root, action) => {
    const names: string[] = [];
    for (let cmd: Command | null = action; cmd; cmd = cmd.parent) names.unshift(cmd.name());
    setLogHostContext({ operation: names.join(" ") });
    appendDiagnostic("info", "cli", "command.start");
  });
  process.once("exit", (exitCode) => {
    appendDiagnostic(exitCode === 0 ? "info" : "error", "cli", "process.end", {
      exitCode,
      elapsedMs: Math.round(performance.now() - started),
    });
  });

  installConsoleLogging();
}

// OpenTUI can replace console methods while taking over the terminal.
const bridges = new WeakSet<(...args: unknown[]) => void>();
export function installConsoleLogging(): void {
  // Route legacy diagnostics through the same writer, even when the runtime
  // implements console output natively and bypasses process.stderr.write.
  for (const level of ["debug", "info", "warn", "error"] as const) {
    const original = console[level];
    if (bridges.has(original)) continue;
    console[level] = (...args: unknown[]) => {
      if (!isForwardingLog() && isLogLevelEnabled(level)) {
        const [first, ...rest] = args;
        if (typeof first === "string") {
          appendDiagnostic(level, "console", first, rest.length ? { args: rest } : undefined);
        } else {
          appendDiagnostic(level, "console", "console." + level, { args });
        }
      }
      forwardToTerminal(() => original.apply(console, args));
    };
    bridges.add(console[level]);
  }
}
