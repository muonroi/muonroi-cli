/**
 * Spend and telemetry report subcommands: `usage report / pil / forensics / flow-metrics / experience /
 * security-audit / perf-regression` and `cost-forensics prompt-breakdown`.
 */
import type { Command } from "commander";

export function registerUsageCommands(program: Command): void {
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
      async (opts: {
        by: string;
        date?: string;
        run?: string;
        source: string;
        breakdown?: boolean;
        json?: boolean;
      }) => {
        const { runUsageReport } = await import("../usage-report.js");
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
      const { runPilReport } = await import("../pil-report.js");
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
      const { runCostForensics } = await import("../cost-forensics.js");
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
      const { runPromptBreakdown } = await import("../cost-forensics.js");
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
        const { runFlowMetrics } = await import("../flow-metrics.js");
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
      const { runExperienceReport } = await import("../experience-report.js");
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
      const { runSecurityAudit } = await import("../usage-report.js");
      await runSecurityAudit({ since: opts.since, json: opts.json, format: opts.format as any });
    });

  usage
    .command("perf-regression")
    .description("Perf snapshot + estimator drift (compare baseline stub for later)")
    .option("--compare <file>", "Baseline file for delta")
    .option("--json", "Emit JSON")
    .action(async (opts: { compare?: string; json?: boolean }) => {
      const { runPerfRegression } = await import("../usage-report.js");
      await runPerfRegression({ compare: opts.compare, json: opts.json });
    });
}
