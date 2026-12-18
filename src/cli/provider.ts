/**
 * `muonroi-cli provider add|list|remove` — declarative custom providers from the shell.
 *
 * The key is never a flag: it is asked for with the hidden prompt of `keys set`, after the name,
 * protocol and baseURL are validated, and stored only once the endpoint answers the probe.
 */
import type { CustomProtocol } from "../providers/custom/config.js";
import {
  addCustomProvider,
  type CustomProviderDraft,
  deriveApiKeyEnv,
  describeCustomProviders,
  describeRemoval,
  removeCustomProvider,
  validateNewCustomProvider,
} from "../providers/custom/manage.js";

export interface ProviderAddOptions {
  protocol: string;
  url: string;
  /** Comma-separated ids, or "discover" (default). */
  models?: string;
}

interface Io {
  log: (message: string) => void;
  error: (message: string) => void;
}

const consoleIo: Io = { log: (m) => console.log(m), error: (m) => console.error(m) };

function parseModels(spec: string | undefined): string[] | "discover" {
  if (!spec || spec === "discover") return "discover";
  return spec
    .split(",")
    .map((m) => m.trim())
    .filter((m) => m !== "");
}

/** Returns the process exit code. `deps.prompt` is the hidden prompt (injected in tests). */
export async function runProviderAdd(
  name: string,
  opts: ProviderAddOptions,
  deps: Partial<Io> & { prompt?: (question: string) => Promise<string>; loadCatalog?: () => Promise<void> } = {},
): Promise<number> {
  const io = { ...consoleIo, ...deps };
  const draft: CustomProviderDraft = {
    name,
    protocol: opts.protocol as CustomProtocol,
    baseURL: opts.url,
    models: parseModels(opts.models),
  };
  // The name is checked against the official catalog's ids ("opencode/..."), so load it first. Offline,
  // the add goes on and the next catalog load skips (and warns about) a colliding entry.
  try {
    await (deps.loadCatalog ?? (await import("../providers/custom/discover.js")).discoverThenLoadCatalog)();
  } catch (err) {
    io.error(
      `Could not load the model catalog to check '${name}' against official model ids: ${(err as Error).message}`,
    );
  }
  try {
    validateNewCustomProvider(draft);
  } catch (err) {
    io.error((err as Error).message);
    return 1;
  }
  const prompt = deps.prompt ?? (await import("./keys.js")).promptHidden;
  const apiKey = (await prompt(`API key for '${name}' (stored as ${deriveApiKeyEnv(name)}; input hidden): `)).trim();
  if (!apiKey) {
    io.error("Aborted (empty key).");
    return 1;
  }
  try {
    const cfg = await addCustomProvider({ ...draft, apiKey });
    const { maskKey } = await import("./keys.js");
    io.log(
      `Added custom provider '${cfg.name}' (${cfg.protocol}, ${cfg.baseURL}); key ${maskKey(apiKey)} stored as ${cfg.apiKeyEnv}.`,
    );
    io.log(`Pick its models in /providers, or set defaultModel to '${cfg.name}/<model>'.`);
    return 0;
  } catch (err) {
    io.error((err as Error).message);
    return 1;
  }
}

export function runProviderList(io: Io = consoleIo): number {
  io.log(describeCustomProviders());
  return 0;
}

export async function runProviderRemove(name: string, io: Io = consoleIo): Promise<number> {
  try {
    io.log(describeRemoval(name, await removeCustomProvider(name)));
    return 0;
  } catch (err) {
    io.error((err as Error).message);
    return 1;
  }
}
