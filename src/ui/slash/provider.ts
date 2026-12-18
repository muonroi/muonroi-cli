/**
 * /provider add|list|remove — declarative custom providers from the TUI.
 *
 * The key is never an argument: `add` validates name/protocol/baseURL, then opens the existing hidden
 * key prompt of the /providers picker (the one behind K), which probes and saves. Without that prompt
 * (a non-TUI caller) it prints the `muonroi-cli provider add` command instead.
 */
import type { CustomProtocol } from "../../providers/custom/config.js";
import {
  type CustomProviderDraft,
  deriveApiKeyEnv,
  describeCustomProviders,
  describeRemoval,
  removeCustomProvider,
  validateNewCustomProvider,
} from "../../providers/custom/manage.js";
import { logger } from "../../utils/logger.js";
import { registerSlash, type SlashHandler } from "./registry.js";

const ADD_USAGE =
  "Usage: /provider add <name> <protocol> <baseURL> [--models a,b|discover]\n" +
  "  protocol: openai-chat | openai-responses | anthropic (anthropic baseURL must end with /v1)\n" +
  "  The API key is asked for in a hidden prompt.";
const USAGE = `/provider list | /provider remove <name>\n${ADD_USAGE}`;

/** `--models a,b` / `--models discover`; anything else left over is refused, never echoed. */
function parseAddArgs(rest: string[]): { models: string[] | "discover" } | { error: string } {
  let models: string[] | "discover" = "discover";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--models" && rest[i + 1] !== undefined) {
      const spec = rest[++i] as string;
      models =
        spec === "discover"
          ? "discover"
          : spec
              .split(",")
              .map((m) => m.trim())
              .filter((m) => m !== "");
      continue;
    }
    // Do not print the token: if it is a key pasted on the line, echoing it would put it in the transcript.
    return {
      error:
        "Unexpected argument after the baseURL. The API key is never typed on the command line: you will be " +
        `asked for it in a hidden prompt.\n${ADD_USAGE}`,
    };
  }
  return { models };
}

function cliCommand(draft: CustomProviderDraft): string {
  const models = draft.models === "discover" ? "" : ` --models ${draft.models.join(",")}`;
  return `muonroi-cli provider add ${draft.name} --protocol ${draft.protocol} --url ${draft.baseURL}${models}`;
}

async function add(args: string[], ctx: Parameters<SlashHandler>[1]): Promise<string> {
  const [name, protocol, baseURL, ...rest] = args;
  if (!name || !protocol || !baseURL) return ADD_USAGE;
  const parsed = parseAddArgs(rest);
  if ("error" in parsed) return parsed.error;
  const draft: CustomProviderDraft = { name, protocol: protocol as CustomProtocol, baseURL, models: parsed.models };
  try {
    validateNewCustomProvider(draft);
  } catch (err) {
    logger.file("debug", "ui", "/provider add refused", { name, error: (err as Error).message });
    return (err as Error).message;
  }
  if (!ctx.openCustomProviderKeyPrompt) {
    return `Run this in a terminal to add '${name}' (the key is asked for hidden):\n  ${cliCommand(draft)}`;
  }
  ctx.openCustomProviderKeyPrompt(draft);
  return (
    `Enter the API key for '${name}' in the hidden prompt. It is stored as ${deriveApiKeyEnv(name)} ` +
    "in ~/.muonroi-cli/.env after the endpoint answers a probe."
  );
}

async function remove(args: string[], ctx: Parameters<SlashHandler>[1]): Promise<string> {
  const name = args[0];
  if (!name) return "Usage: /provider remove <name>";
  let result: Awaited<ReturnType<typeof removeCustomProvider>>;
  try {
    result = await removeCustomProvider(name, ctx.cwd);
  } catch (err) {
    logger.file("debug", "ui", "/provider remove failed", { name, error: (err as Error).message });
    return (err as Error).message;
  }
  await ctx.refreshProviders?.();
  // The live session may still run on one of its models: move it off now, not at the next boot.
  const switched = ctx.leaveRemovedProvider?.(name);
  const moved = switched ? `\nThis session ran ${switched.from}; it now uses ${switched.to}.` : "";
  return `${describeRemoval(name, result)}${moved}`;
}

export const handleProviderSlash: SlashHandler = async (args, ctx) => {
  const [sub, ...rest] = args;
  if (!sub || sub === "list") return describeCustomProviders();
  if (sub === "add") return add(rest, ctx);
  if (sub === "remove" || sub === "rm") return remove(rest, ctx);
  return USAGE;
};

registerSlash("provider", handleProviderSlash);
