/**
 * src/ui/slash/registry.ts
 *
 * Slash command registry — extensible by feature plans (Plan 06+ add commands).
 * Plan 06 wires dispatchSlash() into app.tsx alongside existing switch.
 */

export interface SlashContext {
  cwd: string;
  tenantId: string;
  lastPrompt?: string;
  defaultProvider: string;
  defaultModel: string;
  sessionId?: string;
  /**
   * Returns the in-memory TUI scrollback (`messages` state in app.tsx). Used
   * by /export to compare what was persisted to the DB against what the user
   * actually saw on screen — they diverge when streaming chunks (council
   * debate, tool traces) render to TUI but never get appended to `messages`
   * as a ModelMessage. Optional so non-TUI callers (tests, MCP) can omit it.
   */
  getLiveEntries?: () => import("../../types/index.js").ChatEntry[];
  /**
   * Everything after the command name, VERBATIM — original casing, original
   * line breaks. `args` is whitespace-split, so a handler that rebuilds free
   * text with `args.join(" ")` silently flattens a pasted multi-line brief
   * into one line. Prefer this whenever the argument is prose the user wrote
   * rather than a token the handler matches on.
   *
   * Optional: non-TUI callers (tests, MCP) may omit it, so free-text handlers
   * must keep their `args.join(" ")` fallback.
   */
  argsText?: string;
  getPermissionMode?: () => import("../../utils/permission-mode.js").PermissionMode;
  setPermissionMode?: (mode: import("../../utils/permission-mode.js").PermissionMode) => Promise<number>;
  /**
   * TUI only: open the /providers picker's hidden key prompt for a new custom provider. The prompt
   * probes and saves; the key never passes through slash args. Absent outside the TUI.
   */
  openCustomProviderKeyPrompt?: (draft: import("../../providers/custom/manage.js").CustomProviderDraft) => void;
  /** TUI only: re-read credentials and catalog providers so the picker reflects an add/remove. */
  refreshProviders?: () => Promise<void> | void;
  /**
   * TUI only: after `/provider remove <name>`, switch the live session off a `<name>/…` model.
   * Returns the switch, or undefined when the session was not on that provider.
   */
  leaveRemovedProvider?: (name: string) => { from: string; to: string } | undefined;
}

export type SlashHandler = (args: string[], ctx: SlashContext) => Promise<string> | string;

const registry = new Map<string, SlashHandler>();

/** Register a slash command handler. */
export function registerSlash(name: string, handler: SlashHandler): void {
  registry.set(name, handler);
}

/** Unregister a slash command handler (used for tests). */
export function unregisterSlash(name: string): void {
  registry.delete(name);
}

/**
 * Dispatch a slash command by name.
 * Returns null if command not registered (caller falls back to legacy switch).
 */
export async function dispatchSlash(name: string, args: string[], ctx: SlashContext): Promise<string | null> {
  const h = registry.get(name);
  if (!h) return null;
  return await h(args, ctx);
}

/** List all registered slash command names. */
export function listSlashCommands(): string[] {
  return [...registry.keys()];
}
