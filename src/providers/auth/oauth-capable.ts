/**
 * src/providers/auth/oauth-capable.ts
 *
 * Static, dependency-free answer to "can this provider have a subscription
 * (OAuth) login at all?". The OAuth registry (`registry.ts`) is the source of
 * truth for HOW to log in, but it loads each provider module lazily and drops a
 * provider whose module fails to load — so it cannot be the gate for a
 * fail-closed key policy. This map must list every provider the registry can
 * register (asserted by `__tests__/oauth-capable.test.ts`).
 */
import type { ProviderId } from "../types.js";

const OAUTH_CAPABLE: Readonly<Partial<Record<ProviderId, true>>> = {
  openai: true,
  xai: true,
};

export function isOAuthCapableProvider(provider: ProviderId): boolean {
  return OAUTH_CAPABLE[provider] === true;
}
