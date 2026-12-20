/**
 * The root `muonroi-cli [message...]` command: its flags and help, and the dispatch of one run —
 * permission mode, harness seams, the smoke / update early exits, working directory, the detached
 * background worker, catalog + run config + startup EE boot, zod patch, model check, then a headless
 * `--verify` / `-p` run or the interactive TUI.
 */
import type { Command } from "commander";
import { createHeadlessCouncilAutoAnswerer } from "../../headless/council-answers";
import { loadConfig } from "../../storage/config.js";
import { loadUsage } from "../../storage/usage-cap.js";
import { type PermissionMode, parsePermissionMode } from "../../utils/permission-mode.js";
import { runUpdate } from "../../utils/update-checker";
import { buildVerifyPrompt, getVerifyCliError } from "../../verify/entrypoint";
import { runBackgroundDelegation } from "./background-delegation.js";
import { changeDirectoryOrExit, exitBootError, loadCouncilAnswersOrExit, requireApiKey } from "./boot-exit.js";
import { loadMainCatalog } from "./catalog-boot.js";
import { installHarnessSeams } from "./harness-seams.js";
import { runHeadless } from "./headless.js";
import { startInteractive } from "./interactive.js";
import { packageJson } from "./package-info.js";
import {
  applyStartupApiKey,
  exitIfModelUnavailable,
  parseHeadlessOutputFormat,
  resolveConfig,
  stringOption,
} from "./run-config.js";
import { bootstrapStartupExperience } from "./startup-onboarding.js";

export function registerRootCommand(program: Command): void {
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
      const { loadUserSettings: permissionSettings } = await import("../../utils/settings.js");
      options.permission = parsePermissionMode(options.permission ?? permissionSettings().permissionMode ?? "safe");
      await installHarnessSeams(options);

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

      await applyStartupApiKey(config);

      // First run with no credentials does NOT block: boot straight into the TUI.
      // The in-chat provider picker (/providers) handles auth on demand.
      // Headless (`--prompt`/`--verify`) with no key still fails via requireApiKey.
      const isInteractive = !options.prompt && !options.verify && process.stdin.isTTY;

      await bootstrapStartupExperience(isInteractive);

      // Patch zod-to-json-schema for Zod v4 compat (fixes tool calls for DeepSeek etc.)
      const { patchZodToJsonSchema } = await import("../../providers/patch-zod-schema.js");
      patchZodToJsonSchema();

      await exitIfModelUnavailable(config);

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
        const verifyError = getVerifyCliError({
          hasPrompt: Boolean(options.prompt),
          hasMessageArgs: message.length > 0,
        });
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
}
