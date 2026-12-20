/**
 * Credential subcommands: custom providers (`provider add / list / remove`) and provider / chat / OAuth
 * keys kept as environment variables (`keys set / list / delete / login / logout / export / import /
 * set-chat`).
 */
import type { Command } from "commander";
import { createInterface } from "readline";

export function registerCredentialCommands(program: Command): void {
  const provider = program
    .command("provider")
    .description("Manage custom (OpenAI/Anthropic-compatible) providers: add, list, remove");

  provider
    .command("add <name>")
    .description("Add a custom provider; probes the endpoint, then stores the key (asked for hidden)")
    .requiredOption(
      "--protocol <protocol>",
      "openai-chat | openai-responses | anthropic (anthropic baseURL ends with /v1)",
    )
    // Not --base-url: the root program already owns that flag and commander would hand it to the root.
    .requiredOption("--url <url>", "Endpoint base URL, e.g. https://host/v1")
    .option("--models <list>", 'Comma-separated model ids, or "discover" (default: discover via GET /models)')
    .action(async (name: string, opts: { protocol: string; url: string; models?: string }) => {
      const { runProviderAdd } = await import("../provider.js");
      const code = await runProviderAdd(name, opts);
      process.stdout.write("", () => process.exit(code));
    });

  provider
    .command("list")
    .description("List custom providers (key variables shown as set/missing, never the key)")
    .action(async () => {
      // The env-store holds the keys the listing reports as set/missing; discovery fills "discover" lists.
      const { loadEnvFileIntoProcess } = await import("../../providers/env-store.js");
      loadEnvFileIntoProcess();
      // The catalog too: an entry colliding with official ids is skipped (and warned) only once it is loaded.
      const { discoverThenLoadCatalog } = await import("../../providers/custom/discover.js");
      try {
        await discoverThenLoadCatalog();
      } catch (err) {
        console.warn(`[muonroi-cli] model catalog unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
      const { runProviderList } = await import("../provider.js");
      process.exit(runProviderList());
    });

  provider
    .command("remove <name>")
    .description("Remove a custom provider and its stored key")
    .action(async (name: string) => {
      const { runProviderRemove } = await import("../provider.js");
      const code = await runProviderRemove(name);
      process.stdout.write("", () => process.exit(code));
    });

  const keys = program
    .command("keys")
    .description("Manage provider API keys as environment variables (set, list, delete)");

  keys
    .command("set <provider>")
    .description("Prompt for a provider API key and store it as an environment variable")
    .action(async (provider: string) => {
      const { runKeysSet } = await import("../keys.js");
      await runKeysSet(provider);
      // Credentials are fully persisted; drain the confirmation before exiting.
      process.stdout.write("", () => process.exit(0));
    });

  keys
    .command("list")
    .description("Show provider keys currently set in the environment (masked)")
    .action(async () => {
      const { runKeysList } = await import("../keys.js");
      await runKeysList();
    });

  keys
    .command("delete <provider>")
    .description("Delete a stored provider key from the environment")
    .action(async (provider: string) => {
      const { runKeysDelete } = await import("../keys.js");
      await runKeysDelete(provider);
    });

  keys
    .command("login <provider>")
    .description("Log in to a provider via OAuth subscription (supported: openai, xai).")
    .action(async (provider: string) => {
      const { runKeysLogin } = await import("../keys.js");
      await runKeysLogin(provider);
    });

  keys
    .command("logout <provider>")
    .description("Log out of an OAuth provider and revoke stored tokens")
    .action(async (provider: string) => {
      const { runKeysLogout } = await import("../keys.js");
      await runKeysLogout(provider);
    });

  keys
    .command("export <file>")
    .description("Export all provider keys to an encrypted portable bundle (move between devices)")
    .action(async (file: string) => {
      const { runKeysExport } = await import("../keys.js");
      await runKeysExport(file);
    });

  keys
    .command("import <file>")
    .description("Import an encrypted bundle of provider keys (created by 'keys export')")
    .action(async (file: string) => {
      const { runKeysImport } = await import("../keys.js");
      await runKeysImport(file);
    });

  keys
    .command("set-chat <id>")
    .description(
      "Set a chat-service secret (discord-token, discord-guild-id, slack-token, slack-team-id) in the environment",
    )
    .action(async (id: string) => {
      const { runChatKeySet } = await import("../keys.js");
      if (!["discord-token", "discord-guild-id", "slack-token", "slack-team-id"].includes(id)) {
        console.error(
          `Unknown chat secret '${id}'. Valid: discord-token, discord-guild-id, slack-token, slack-team-id`,
        );
        process.exit(1);
      }
      const value = (
        await new Promise<string>((resolve) => {
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          rl.question(`Paste ${id} value (hidden): `, (answer) => {
            rl.close();
            resolve(answer);
          });
        })
      ).trim();
      if (!value) {
        console.error("Aborted (empty value).");
        process.exit(1);
      }
      await runChatKeySet(id as any, value);
    });
}
