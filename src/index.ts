#!/usr/bin/env bun
// Install diagnostics before loading any CLI feature.
import "./utils/logging-bootstrap.js";

import { program } from "commander";
import { hydrateChatEnvFromKeychain } from "./chat/chat-keychain.js";
import { registerCredentialCommands } from "./cli/entry/commands-credentials.js";
import { registerFeaturesCommand, registerSystemCommands } from "./cli/entry/commands-system.js";
import { registerToolingCommands } from "./cli/entry/commands-tooling.js";
import { registerUsageCommands } from "./cli/entry/commands-usage.js";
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

registerUsageCommands(program);

registerToolingCommands(program, import.meta.url);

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
