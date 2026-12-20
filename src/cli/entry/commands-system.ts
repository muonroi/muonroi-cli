/**
 * Self-management and information subcommands: `models` (catalog listing), `update`, `uninstall`,
 * `daemon` (schedule runner), `doctor`, `bug-report`, and `features` (slash-feature discovery, registered
 * separately because it sits after the credential commands in help order).
 */
import type { Command } from "commander";
import { startScheduleDaemon } from "../../tools/schedule";
import { runScriptManagedUninstall } from "../../utils/install-manager";
import { runUpdate } from "../../utils/update-checker";
import { exitBootError } from "./boot-exit.js";
import { packageJson } from "./package-info.js";
import { exitCleanlyOnSigterm } from "./process-guards.js";
import { logEEConfigLoadFailure } from "./startup-onboarding.js";

export function registerSystemCommands(program: Command): void {
  program
    .command("models")
    .description("List available models")
    .action(async () => {
      const { discoverThenLoadCatalog } = await import("../../providers/custom/discover.js");
      await discoverThenLoadCatalog().catch(exitBootError);
      const { MODELS } = await import("../../models/registry.js");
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
      const { SchedulerDaemon } = await import("../../daemon/scheduler");
      const daemon = new SchedulerDaemon();
      await daemon.start();
    });

  program
    .command("doctor")
    .description("Run health checks for muonroi-cli dependencies and services")
    .action(async () => {
      const { loadEEAuthToken } = await import("../../ee/auth.js");
      await loadEEAuthToken().catch((err: unknown) => logEEConfigLoadFailure("doctor", err));
      const { runDoctor, formatDoctorReport } = await import("../../ops/doctor.js");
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
      const { buildBugReport, formatBugReport } = await import("../../ops/bug-report.js");
      const bundle = await buildBugReport();
      console.log(formatBugReport(bundle));
    });
}

export function registerFeaturesCommand(program: Command): void {
  program
    .command("features")
    .description("Discover TUI slash commands and native features without running them")
    .argument("[feature]", "council | ideal")
    .action(async (feature?: string) => {
      const { featureGuide } = await import("../features.js");
      try {
        console.log(featureGuide(feature));
      } catch (error) {
        program.error(error instanceof Error ? error.message : String(error));
      }
    });
}

function formatContext(tokens: number): string {
  if (tokens >= 1_000_000) return `${tokens / 1_000_000}M`;
  return `${tokens / 1_000}K`;
}
