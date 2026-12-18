import { redactor } from "../../utils/redactor.js";
import type { CustomProviderConfig } from "./config.js";

/** Thrown when a custom provider's own key variable is unset or empty. */
export class CustomProviderKeyMissingError extends Error {
  constructor(
    public readonly provider: string,
    public readonly apiKeyEnv: string,
  ) {
    super(`No API key found for custom provider '${provider}': set the ${apiKeyEnv} environment variable.`);
    this.name = "CustomProviderKeyMissingError";
  }
}

/**
 * The key of a custom provider: `process.env[cfg.apiKeyEnv]` only (the env-store loads
 * `~/.muonroi-cli/.env` into process.env at boot). No subscription/OAuth policy and no
 * length minimum: the endpoint is user-defined. Never reads another provider's variable
 * (config validation already refuses an `apiKeyEnv` that names an official one).
 *
 * @throws {CustomProviderKeyMissingError} when the variable is unset or blank.
 */
export function loadKeyForCustomProvider(cfg: CustomProviderConfig): string {
  const key = process.env[cfg.apiKeyEnv]?.trim();
  if (!key) throw new CustomProviderKeyMissingError(cfg.name, cfg.apiKeyEnv);
  redactor.enrollSecret(key);
  return key;
}
