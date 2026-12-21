/**
 * Integration tooling subcommands: `ee stop-local`, `mcp setup-research / set`, the stdio servers
 * `mcp-driver` (agent-harness driver, anchored to the entry file it is given) and `tools-mcp`,
 * `self-verify` (Tier 1 / agentic) and `export-transcripts` (EE backfill).
 */
import type { Command } from "commander";
import { createInterface } from "readline";
import { exitBootError } from "./boot-exit.js";

export function registerToolingCommands(program: Command, entryUrl: string): void {
  program
    .command("browser [action]")
    .description("Install, inspect or uninstall the Muonroi Browser native host (install, status, uninstall)")
    .option("--target <browser>", "chrome, edge or both", "both")
    .action(async (action, options) => {
      const { setupBrowser } = await import("../../browser/setup.js");
      console.log(setupBrowser(action ?? "status", options.target));
    });

  const ee = program.command("ee").description("Experience Engine brain helpers");
  ee.command("stop-local")
    .description(
      "Stop the local EE brain started by the connect card's 'Set up local brain' (verifies its pid, port and command line before signalling)",
    )
    .action(async () => {
      const os = await import("node:os");
      const { killLocalBrain } = await import("../../ee/local-brain-spawn.js");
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
        const { runResearchOnboarding } = await import("../../mcp/research-onboarding.js");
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
      const { runMcpKeysSet } = await import("../keys.js");
      await runMcpKeysSet(id);
    });

  program
    .command("mcp-driver")
    .description("Run the agent-harness MCP driver over stdio")
    .action(async () => {
      const { runHarnessDriver } = await import("@muonroi/agent-harness-core/mcp-server");
      const { opentuiSpawn } = await import("../../mcp/opentui-spawn.js");
      // Anchor entry + repo root to the entry file (entryUrl), not the launch cwd. A cwd-derived
      // entry silently breaks (child dies → every tui.* call returns no_driver)
      // whenever the MCP server is launched from outside the muonroi-cli repo
      // (e.g. a project-scoped .mcp.json with no `cwd`, or Claude started in a
      // sibling project). entryUrl is import.meta.url of the compiled src/index.ts.
      const { fileURLToPath } = await import("node:url");
      const { dirname, resolve } = await import("node:path");
      const entry = fileURLToPath(entryUrl);
      const repoRoot = resolve(dirname(entry), ".."); // src/index.ts → repo root
      await runHarnessDriver(opentuiSpawn, { entry, repoRoot });
    });

  program
    .command("tools-mcp")
    .description("Run the muonroi native-tools MCP server over stdio (self-verify; more tools later)")
    .action(async () => {
      const { runToolsMcpServer } = await import("../../mcp/tools-server.js");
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
          const { runAgenticLoop, createLLMBrain } = await import("../../self-qa/agentic-loop.js");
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

        const { runSelfVerify, selfVerifyExitCode } = await import("../../self-qa/index.js");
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
      const { exportTranscripts } = await import("../../ee/export-transcripts.js");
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
}
