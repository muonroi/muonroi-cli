import type { ChatClient } from "../chat/types.js";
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
import type { StreamChunk } from "../types/index.js";
import type { LeaderLike } from "./discovery-prompt-parser.js";
import type { DriverContext } from "./loop-driver.js";
import type { ProductRunManifest } from "./types.js";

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

/**
 * The customer-verdict awaiter runPhases calls after a phase review: ask on the
 * run's chat channel when chat is configured and a channel can be ensured,
 * otherwise (and as the resolver's own fallback) ask in the terminal.
 */
export function createCustomerVerdictAwaiter(args: {
  ctx: DriverContext;
  chatClient: ChatClient | null;
  slug: string | null;
  manifest: ProductRunManifest;
  leader: LeaderLike;
}) {
  const { ctx, chatClient, slug, manifest, leader } = args;
  // Terminal fallback: use respondToQuestion (the existing user-prompt API).
  // QuestionResponder takes a questionId string; the UI layer resolves the prompt text.
  const terminalFallback = async (): Promise<{ verdict: "accept" | "reject" | "abort"; feedback?: string }> => {
    const ans = await ctx.respondToQuestion("customer-review-verdict");
    const lower = (ans ?? "").trim().toLowerCase();
    if (lower.startsWith("x")) return { verdict: "abort" as const };
    if (lower.startsWith("r")) {
      const fb = await ctx.respondToQuestion("customer-review-feedback");
      return { verdict: "reject" as const, feedback: fb ?? "" };
    }
    return { verdict: "accept" as const };
  };

  const awaitCustomerVerdict = async (verdictArgs: {
    flowDir: string;
    runId: string;
    phaseId: string;
    sprintN: number;
    reviewSummary: string;
  }): Promise<{ verdict: "accept" | "reject" | "abort"; feedback?: string }> => {
    if (!chatClient || !slug) return terminalFallback();
    const { ensureChannel } = await import("../chat/channel-manager.js");
    const { discordAwaitVerdict } = await import("../chat/verdict-resolver.js");
    const ch = await ensureChannel({
      client: chatClient,
      guildId: process.env.MUONROI_DISCORD_GUILD_ID ?? "unknown",
      slug,
      displayName: manifest.idea,
    });
    if (!ch) return terminalFallback();
    return discordAwaitVerdict({
      flowDir: verdictArgs.flowDir,
      runId: verdictArgs.runId,
      phaseId: verdictArgs.phaseId,
      sprintN: verdictArgs.sprintN,
      productSlug: slug,
      channelId: ch.channelId,
      client: chatClient,
      leader,
      reviewSummary: verdictArgs.reviewSummary,
      fallback: terminalFallback,
    });
  };
  return awaitCustomerVerdict;
}

/** Mirror a phase `push_notification` chunk to the run's chat channel; best-effort, never throws. */
export async function broadcastPhaseChunk(args: {
  chunk: StreamChunk;
  chatClient: ChatClient | null;
  slug: string | null;
  manifest: ProductRunManifest;
}): Promise<void> {
  const { chunk, chatClient, slug, manifest } = args;
  if (chunk.type === "push_notification" && chatClient && slug) {
    try {
      const { ensureChannel } = await import("../chat/channel-manager.js");
      const { publish } = await import("../chat/broadcast-bus.js");
      const ch = await ensureChannel({
        client: chatClient,
        guildId: process.env.MUONROI_DISCORD_GUILD_ID ?? "unknown",
        slug,
        displayName: manifest.idea,
      });
      if (ch) {
        await publish({
          client: chatClient,
          channelId: ch.channelId,
          type: "phase-event",
          content: chunk.content ?? "",
        });
      }
    } catch (e) {
      console.warn("muonroi: chat broadcast failed", e);
    }
  }
}
