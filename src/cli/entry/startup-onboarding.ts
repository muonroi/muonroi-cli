/**
 * Startup Experience Engine bootstrap and first-run onboarding: load the EE auth config, offer the
 * one-time EE setup (or the snoozed in-TUI connect card) and the LSP language picker on interactive
 * starts, and detect the EE client mode in the background (then warm the WhoAmI profile).
 */
import { logger } from "../../utils/logger.js";

export function logEEConfigLoadFailure(where: string, err: unknown): void {
  logger.warn("ee", `EE config load failed (${where}); EE calls use the default endpoint`, {
    error: err instanceof Error ? err.message : String(err),
  });
}

export async function bootstrapStartupExperience(isInteractive: boolean | undefined): Promise<void> {
  // Bootstrap EE auth (loads serverBaseUrl + token from ~/.experience/config.json)
  const { loadEEAuthToken, getCachedServerBaseUrl } = await import("../../ee/auth.js");
  await loadEEAuthToken().catch((err: unknown) => logEEConfigLoadFailure("boot", err));

  // First-run EE setup (interactive, once per install): if no EE server is
  // configured, offer to connect one + write ~/.experience/config.json so the
  // agent's record/recall/feedback loop has a brain. One-time, flag-gated.
  if (isInteractive) {
    try {
      const { loadUserSettings, saveUserSettings } = await import("../../utils/settings.js");
      if (loadUserSettings().eeSetupPrompted !== true && !getCachedServerBaseUrl()) {
        const { firstRunEESetup } = await import("../../ee/ee-onboarding.js");
        const wrote = await firstRunEESetup();
        if (wrote) await loadEEAuthToken().catch((err: unknown) => logEEConfigLoadFailure("first-run setup", err));
        saveUserSettings({ eeSetupPrompted: true });
        // Skipping is a SNOOZE, not a permanent opt-out: the in-TUI connect
        // card re-offers after a few sessions (see src/ee/ee-connect.ts).
        const { recordEeConnected, snoozeEeConnect } = await import("../../ee/ee-connect.js");
        if (wrote) recordEeConnected();
        else snoozeEeConnect();
      } else {
        // Already prompted once (or config existed before): if EE is still
        // unconfigured, no local brain answers, and the snooze has run out,
        // surface the inline connect card. Fire-and-forget — publishes on the
        // ee-connect bus (buffered until the TUI mounts), never blocks boot.
        const { maybeOfferEeConnect } = await import("../../ee/ee-connect.js");
        void maybeOfferEeConnect().catch((err) =>
          logger.warn("cli", `[startup] EE connect offer failed: ${(err as Error)?.message}`, { error: err }),
        );
      }
    } catch (err) {
      if (process.env.MUONROI_DEBUG)
        console.error(`[muonroi-cli] EE first-run setup skipped: ${(err as Error)?.message}`);
    }

    // First-run LSP language onboarding: offer the multi-select language
    // picker when it was never completed, isn't snoozed, and the project's
    // detected languages aren't already covered by installed servers. Same
    // fire-and-forget bus pattern as the EE connect nudge above — publishes
    // on the lsp-setup bus (buffered until the TUI mounts), never blocks boot.
    try {
      const { maybeOfferLspSetup } = await import("../../lsp/lsp-setup-onboarding.js");
      void maybeOfferLspSetup().catch((err) =>
        logger.warn("cli", `[startup] LSP setup offer failed: ${(err as Error)?.message}`, { error: err }),
      );
    } catch (err) {
      if (process.env.MUONROI_DEBUG)
        console.error(`[muonroi-cli] LSP first-run setup skipped: ${(err as Error)?.message}`);
    }
  }

  // Auto-detect EE client mode (thin / thin-degraded / fat / disabled).
  // Result is cached for downstream callsites (PIL layers, bridge.searchByText)
  // so each request doesn't re-probe.
  const { detectEEClientMode, describeMode } = await import("../../ee/client-mode.js");
  detectEEClientMode()
    .then(async (info) => {
      if (process.env.MUONROI_EE_DEBUG === "1") {
        console.error(`[muonroi-cli] ${describeMode(info)}`);
      }
      // WhoAmI thin-client fallback: once the mode is cached, derive the working-style
      // profile from the behavioral brain and prime the sync cache so the PIL picks it
      // up from the next turn. Fire-and-forget, fail-open — never blocks boot.
      const { warmWhoAmIFromBrain } = await import("../../ee/bridge.js");
      await warmWhoAmIFromBrain();
    })
    .catch(() => {});
}
