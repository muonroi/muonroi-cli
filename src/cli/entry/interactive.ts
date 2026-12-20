/**
 * Interactive TUI boot: storage + usage, the one-time research-migration prompt, the orchestrator abort
 * context (SIGINT) and pending-calls log, MCP clients and provider factories warmed, the primary agent,
 * the OpenTUI renderer (handed to the harness in agent mode, crash handlers switched to TUI mode, freeze
 * diagnostics armed), then `App` mounted with its exit / relaunch teardown.
 */
import { createInterface } from "readline";
// Plan 00-07: boot-order modules — AbortContext + PendingCallsLog (TUI-01, TUI-03, TUI-04).
import { createAbortContext } from "../../orchestrator/abort.js";
import { Agent } from "../../orchestrator/orchestrator";
import { createPendingCallsLog } from "../../orchestrator/pending-calls.js";
import { loadKeyForProvider } from "../../providers/keychain.js";
import { detectProviderForModel } from "../../providers/runtime.js";
import { loadConfig } from "../../storage/config.js";
import { loadUsage } from "../../storage/usage-cap.js";
import type { PermissionMode } from "../../utils/permission-mode.js";
import { getCurrentModel } from "../../utils/settings";
import { exitBootError } from "./boot-exit.js";
import { startFreezeDiagnostics } from "./freeze-diagnostics.js";
import { packageJson } from "./package-info.js";
import { setTuiActive } from "./process-guards.js";
import { createTuiExitHandlers } from "./tui-teardown.js";

/**
 * First-run wizard: prompts for API key interactively when none is configured.
 * Output goes to stderr so it doesn't pollute piped stdout.
 * Returns the trimmed key or null if user cancels / stdin is not a TTY.
 */
// Provider console URLs are sourced from providers/capabilities.ts via ProviderCapabilities.consoleSignupURL().

export async function startInteractive(
  apiKey: string | undefined,
  baseURL: string,
  model: string | undefined,
  maxToolRounds: number,
  batchApi: boolean,
  session?: string,
  initialMessage?: string,
  permissionMode: PermissionMode = "safe",
  injectHalt = false,
  injectHaltSprint = false,
) {
  // ── Plan 00-07 boot order ──────────────────────────────────────────────────
  // 1. redactor.installGlobalPatches() — already at top of file (line 6).
  // 2. loadConfig + loadUsage (validates storage paths, logs usage cap state).
  const [config, usage] = await Promise.all([loadConfig(), loadUsage()]);
  void config; // Phase 0: plumbed but not yet surfaced in TUI status bar (TUI-05, Phase 1).
  void usage; // Phase 0: same — cap guard will gate on this in plan 00-06+ / Phase 1.

  // 3. Load API key for the active provider — enrolls into redactor.
  let activeModel: string;
  try {
    activeModel = getCurrentModel();
  } catch (err) {
    exitBootError(err);
  }
  const activeProvider = detectProviderForModel(activeModel);
  const providerKey = await loadKeyForProvider(activeProvider).catch(() => undefined);
  void providerKey; // Agent also loads key internally; this run is for early redactor enrollment.

  // Web-research migration prompt — runs once per install for existing users
  // who never saw the first-run wizard's research step. Skip in non-interactive
  // mode (--prompt, --verify, headless harnesses).
  if (process.stdin.isTTY) {
    try {
      const { loadUserSettings } = await import("../../utils/settings.js");
      if (loadUserSettings().webResearchPrompted !== true) {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        const ask = (q: string): Promise<string> => new Promise((resolve) => rl.question(q, (a) => resolve(a)));
        try {
          const { runResearchMigrationPrompt } = await import("../../mcp/research-onboarding.js");
          await runResearchMigrationPrompt({
            askChoice: ask,
            askText: ask,
            log: (m) => process.stderr.write(m),
          });
        } finally {
          rl.close();
        }
      }
    } catch (err) {
      console.warn(`\nWarning: research migration prompt failed: ${(err as Error).message}`);
    }
  }

  // 5-6. createPendingCallsLog + createAbortContext — wired before Agent so
  //       the Agent receives them via AgentOptions (Pitfall 9, TUI-04).
  //   Session ID is not available until Agent opens SQLite; use a stable
  //   pre-session sentinel "pre-session" for the pending-calls log.
  //   After Agent is constructed we promote to the real session ID.
  const orchestratorAbort = createAbortContext();

  // 7. SIGINT handler — must be registered BEFORE mountTUI so Ctrl+C fires
  //    abort before OpenTUI's own handler chains.  The handler is non-blocking:
  //    it only sets the abort signal; OpenTUI's teardown flushes terminal state
  //    on its own reconciler path.
  process.on("SIGINT", () => {
    orchestratorAbort.abort("SIGINT");
    // OpenTUI will receive its own SIGINT / Ctrl+C via exitOnCtrlC:false;
    // onExit below handles the cleanup sequence.
  });

  // ── Construct Agent (opens SQLite, loads transcript, wires abort + pending) ─
  // PendingCallsLog: use session selector as provisional ID; Agent will have
  // the real session ID after construction.
  const provisionalSessionId = session ?? "latest";
  const pendingCalls = createPendingCallsLog(provisionalSessionId);
  // Reconcile any orphaned .tmp files from a prior crash (Pitfall 9).
  const reconciled = await pendingCalls.reconcile();
  if (reconciled.abandoned > 0) {
    console.warn(`[muonroi-cli] reconciled ${reconciled.abandoned} abandoned tool calls from prior session`);
  }

  const { warmMcpClients } = await import("../../mcp/client-pool.js");
  const { loadMcpServers } = await import("../../utils/settings.js");
  await warmMcpClients(loadMcpServers(), !session);

  // Register a factory for every credentialed provider, not just the session's.
  // A model resolved for another provider (compaction, classify, a sub-agent,
  // a mode-specific model) can then be routed to ITS OWN endpoint instead of
  // being POSTed to the session provider's — the 404 in session 0c6728ba1a25
  // (`gpt-5.4` → api.x.ai) existed only because the openai factory this
  // redirect needs had never been built. Best-effort: never blocks boot.
  const { warmProviderFactories } = await import("../../providers/warm.js");
  await warmProviderFactories();

  let agent: Agent;
  try {
    agent = new Agent(apiKey, baseURL, model, maxToolRounds, {
      session,
      batchApi,
      abortContext: orchestratorAbort,
      pendingCalls,
      permissionMode,
      // The TUI's primary agent owns the status bar's session total (not Telegram agents).
      ownsSessionCost: true,
      // Only this agent is re-woken by the TUI background-job poll, so only it may end a turn after a dispatch.
      hasWakePoll: true,
    });
  } catch (err) {
    exitBootError(err);
  }
  // ── /Plan 00-07 boot order ────────────────────────────────────────────────

  const { createCliRenderer } = await import("@opentui/core");
  const { createRoot } = await import("@opentui/react");
  const { createElement } = await import("react");
  const { App } = await import("../../ui/app");
  const { relaunchWithSession } = await import("../../ui/utils/relaunch");

  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    // On-demand renders (requestRender) are already capped by maxFps (default
    // 60). targetFps (default 30) only sets the cadence of OpenTUI's live loop,
    // which runs while a live renderable or a requestAnimationFrame callback is
    // active; 60 keeps those frames in step with the 16 ms stream tick
    // (STREAM_TICK_MS).
    targetFps: 60,
    // OpenTUI defaults openConsoleOnError:true — its process-level
    // unhandledRejection/uncaughtException handler then calls console.show(),
    // which focuses the debug console overlay and captures ALL keypresses.
    // The overlay's keybindings have no hide/close action, so a stray rejection
    // (e.g. a provider dropping a streaming socket) traps the user in a console
    // they cannot dismiss. We surface errors in-band instead — keep it off.
    // Toggle it deliberately with F12 (wired below).
    openConsoleOnError: false,
    // We manage SIGINT ourselves (orchestrator abort → agent cleanup → renderer destroy).
    // Prevent OpenTUI from registering its own SIGINT/SIGTERM handler which would
    // call renderer.destroy() prematurely and race with our orderly shutdown.
    exitSignals: [],
    // Lets terminals (Kitty, iTerm2, WezTerm, …) report Command as `super` on KeyEvent — needed for ⌘C in the TUI.
    useKittyKeyboard: {
      disambiguate: true,
      alternateKeys: true,
    },
  });

  // Agent-mode: hand the renderer to the harness so it can snapshot the ACTUAL
  // rendered cell grid (colors + attributes) via VisualFrame, not just the
  // semantic tree. No-op outside agent-mode (runtime undefined).
  {
    const agentRt = (globalThis as Record<string, unknown>).__muonroiAgentRuntime as
      | { attachRenderer?: (r: unknown) => void }
      | undefined;
    agentRt?.attachRenderer?.(renderer);
  }

  // The TUI now owns the terminal — route fatal-handler behaviour away from
  // process.exit(1) (see the unhandledRejection handler above). Cleared in
  // restoreTerminalSync() the moment we begin tearing the terminal back down.
  setTuiActive(true);

  // Armed only once the TUI owns the terminal: this hunts a freeze of the
  // interactive session, and the logger only routes to the application log (instead of
  // stdout, which would corrupt the framebuffer) once the TUI is active.
  await startFreezeDiagnostics();

  // Deliberate debug-console toggle. With openConsoleOnError:false the overlay
  // never auto-pops, so F12 is the ONLY way in — and, crucially, back out:
  // console.toggle() hides it when it is visible+focused, so it can never trap.
  try {
    renderer.keyInput?.on("keypress", (key: { name?: string }) => {
      if (key?.name === "f12") renderer.console.toggle();
    });
  } catch {
    /* keyInput/console are best-effort dev affordances — never block boot */
  }

  const { onExit, onRelaunch } = createTuiExitHandlers({ renderer, agent, relaunchWithSession });

  createRoot(renderer).render(
    createElement(App, {
      agent,
      startupConfig: {
        apiKey,
        baseURL,
        model: agent.getModel(),
        sandboxMode: "off",
        sandboxSettings: {},
        maxToolRounds,
        version: packageJson.version,
        injectHalt,
        injectHaltSprint,
      },
      initialMessage,
      onExit,
      onRelaunch,
    }),
  );
}
