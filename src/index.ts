#!/usr/bin/env bun
// Install diagnostics before loading any CLI feature.
import "./utils/logging-bootstrap.js";

import { program } from "commander";
import { createInterface } from "readline";
import { hydrateChatEnvFromKeychain } from "./chat/chat-keychain.js";
import { exitBootError } from "./cli/entry/boot-exit.js";
import { registerCredentialCommands } from "./cli/entry/commands-credentials.js";
import { registerFeaturesCommand, registerSystemCommands } from "./cli/entry/commands-system.js";
import { installEeRenderSink } from "./cli/entry/ee-render-sink.js";
import { installProcessGuards, setTuiActive } from "./cli/entry/process-guards.js";
import { registerRootCommand } from "./cli/entry/root-command.js";
import type { ProviderId } from "./providers/types.js";
import { appendCrashLog } from "./utils/crash-log.js";

// Hydrate chat secrets (no-op now: secrets live in the environment/env-store)
await hydrateChatEnvFromKeychain();

installProcessGuards();
installEeRenderSink();

// Moved to src/utils/crash-log.ts so the sink can be covered by a test that
// reads the written bytes back — importing THIS file runs `program.parse()`.
// Re-exported so existing importers (src/ui/app.tsx, src/ui/slash/export.ts)
// keep resolving it from here.
export { setActiveEeYield } from "./cli/entry/ee-render-sink.js";
export { appendCrashLog, setTuiActive };

registerRootCommand(program);

registerSystemCommands(program);

registerCredentialCommands(program);

registerFeaturesCommand(program);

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
