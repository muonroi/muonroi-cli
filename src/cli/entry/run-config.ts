/**
 * Run configuration of the CLI: the API key, base URL, model and tool-round cap a run uses, resolved
 * from the root flags and saved settings (a flag key is persisted to the env-store), the startup
 * OAuth-XOR-API-key choice, the `--format` parser, and the check that the configured model exists.
 */
import { InvalidArgumentError } from "commander";
import { type HeadlessOutputFormat, isHeadlessOutputFormat } from "../../headless/output";
import { normalizeModelId } from "../../models/registry.js";
import { setKeyForProvider } from "../../providers/keychain.js";
import { resolveStartupApiKey } from "../../providers/model-auth.js";
import { detectProviderForModel } from "../../providers/runtime.js";
import { logger } from "../../utils/logger.js";
import { getApiKey, getBaseURL, getCurrentModel } from "../../utils/settings";
import { exitBootError } from "./boot-exit.js";

export type CliOptions = Record<string, string | boolean | undefined>;

export function stringOption(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function collect(value: string, prev: string[]): string[] {
  return [...prev, value];
}

async function persistApiKeyToKeychain(rawKey: string, modelHint?: string): Promise<boolean> {
  const provider = detectProviderForModel(modelHint ?? getCurrentModel("agent"));
  try {
    return await setKeyForProvider(provider, rawKey);
  } catch {
    return false;
  }
}

export function resolveConfig(options: CliOptions) {
  const apiKey = stringOption(options.apiKey) || getApiKey();
  const baseURL = stringOption(options.baseUrl) || getBaseURL();
  const explicitModel = stringOption(options.model);
  const model = explicitModel ? normalizeModelId(explicitModel) : undefined;
  // PIL-L6 v2 — default cap lowered 400 → 100 after session 127140a47b56
  // (a single debug turn ran 275 LLM calls over 21 min, $0.63 cost, never
  // converged). 100 rounds still covers legitimate multi-file refactor/debug
  // work; runaway loops abort with the "Reached max tool rounds" error
  // surface so the user can adjust scope. Override via --max-tool-rounds CLI
  // flag or MUONROI_MAX_TOOL_ROUNDS env.
  const maxToolRounds = parseInt(stringOption(options.maxToolRounds) || "100", 10) || 100;

  if (typeof options.apiKey === "string" && process.env.MUONROI_TEST_NO_PERSIST !== "1") {
    // Persist to the env-store (per-provider) instead of plaintext settings.json.
    // Fire-and-forget: env-store write is sync; the key is also set in process.env so it
    // works for this run via `apiKey` above and the user can re-supply it next invocation.
    void persistApiKeyToKeychain(options.apiKey, stringOption(options.model)).catch((err: unknown) => {
      logger.warn("cli", "persisting the --api-key to the env-store failed; it still applies to this run", {
        operation: "persistApiKeyToKeychain",
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  // `-m/--model` applies to THIS run only. It used to be written to the user's
  // defaultModel, so a one-off probe (`-p ... -m <model>`, 2026-11-09) silently
  // switched the default to a model on a disabled provider and every later start
  // in a repo without a project pin crashed. The persistent default is changed
  // with /model in the TUI.

  return { apiKey, baseURL, model, maxToolRounds };
}

export type RunConfig = ReturnType<typeof resolveConfig>;

export async function applyStartupApiKey(config: RunConfig): Promise<void> {
  // One auth mode per provider (OAuth XOR API key): if the resolved model's
  // provider has an OAuth token, OAuth wins OUTRIGHT — a stored API key
  // (env/flag/settings) is ignored, never blended. Only when there is no
  // OAuth token do we fall back to the provider's env API key. The "oauth"
  // sentinel satisfies downstream gating (which only checks for a truthy
  // apiKey); the runtime injects Bearer headers.
  let modelForResolve: string;
  try {
    modelForResolve = config.model ?? getCurrentModel("agent");
  } catch (err) {
    exitBootError(err);
  }
  const startupKey = await resolveStartupApiKey(modelForResolve, config.apiKey);
  if (startupKey) config.apiKey = startupKey;
}

export async function exitIfModelUnavailable(config: RunConfig): Promise<void> {
  // Validate the configured model against the populated registry.
  const { MODELS: loadedModels, getModelInfo: lookupModel } = await import("../../models/registry.js");
  if (loadedModels.length > 0) {
    const { getCurrentModel } = await import("../../utils/settings.js");
    const effectiveModel = config.model || getCurrentModel();
    if (effectiveModel && !lookupModel(effectiveModel)) {
      console.error(
        `\x1b[31mModel "${effectiveModel}" is not available (may be retired or not in your plan).\x1b[0m\n`,
      );
      console.error("Available models:\n");
      for (const m of loadedModels.slice(0, 15)) {
        console.error(`  \x1b[36m${m.id}\x1b[0m — ${m.name}`);
      }
      if (loadedModels.length > 15) {
        console.error(`  ... and ${loadedModels.length - 15} more (run \`muonroi-cli models\` to see all)`);
      }
      console.error(
        "\n\x1b[33mSet your model:\x1b[0m\n" +
          "  muonroi-cli -m MODEL_ID\n" +
          "  # or add to ~/.muonroi-cli/user-settings.json:\n" +
          '  # { "defaultModel": "MODEL_ID" }\n',
      );
      process.exit(1);
    }
  }
}

export function parseHeadlessOutputFormat(value: string): HeadlessOutputFormat {
  if (isHeadlessOutputFormat(value)) {
    return value;
  }

  throw new InvalidArgumentError(`Invalid headless format "${value}". Expected "text" or "json".`);
}
