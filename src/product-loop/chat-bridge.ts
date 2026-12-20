/**
 * The optional chat side of a `/ideal` run: resolve the configured chat
 * provider (none → no chat, never a failure) and fire-and-forget the reporter's
 * auto-fire events (plan committed, sprint done, sprint halt).
 *
 * One job: everything the loop says to a chat channel. The provider is loaded
 * with a CJS `require("../chat/factory.js")`, relative to THIS file, so this
 * module must stay in src/product-loop/.
 */
import { defaultResolveChannelId, maybeAutoFire } from "../reporter/auto-fire.js";

export function chatEnvConfig(): { client: import("../chat/types.js").ChatClient } | null {
  // Lazy load to avoid circular imports. The CJS `require` is unavailable in
  // some ESM hosts, and a resolution failure here used to propagate out of
  // runPhasesPath and abort the whole run — chat broadcasting is optional, so a
  // missing chat provider must degrade to "no chat", never kill the loop.
  try {
    const { readChatProvider } = require("../chat/factory.js") as typeof import("../chat/factory.js");
    const client = readChatProvider();
    return client ? { client } : null;
  } catch (err) {
    console.error(
      `[product-loop] chatEnvConfig: chat provider unavailable, continuing without chat: ${(err as Error)?.message}`,
    );
    return null;
  }
}

/**
 * Best-effort auto-fire helper (B2).
 * Fires-and-forgets a reporter event; never throws.
 * Only does I/O when a Discord client is configured AND reporter.autoFire=true.
 */
export function fireAutoReport(
  kind: import("../reporter/auto-fire.js").AutoFireEvent["kind"],
  opts: {
    runId: string;
    flowDir: string;
    productSlug: string;
    sprintN?: number;
    pct?: number;
    verdict?: "pass" | "fail";
    haltReason?: string;
    sprintCount?: number;
  },
): void {
  const chatCfg = chatEnvConfig();
  if (!chatCfg) return;
  void maybeAutoFire(
    {
      kind,
      runId: opts.runId,
      flowDir: opts.flowDir,
      productSlug: opts.productSlug,
      sprintN: opts.sprintN,
      pct: opts.pct,
      verdict: opts.verdict,
      haltReason: opts.haltReason,
      sprintCount: opts.sprintCount,
    },
    {
      chat: chatCfg.client,
      resolveChannelId: defaultResolveChannelId,
    },
  );
}
