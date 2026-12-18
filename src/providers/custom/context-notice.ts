import type { ModelInfo } from "../../types/index.js";
import { isCustomRow } from "./catalog.js";

/** How a custom model without a declared `contextWindow` is described wherever its window is shown. */
export const UNKNOWN_CONTEXT = "unknown (no auto-compaction)";

/** Model ids already noticed in this process. */
const noticed = new Set<string>();

type ContextRow = Pick<ModelInfo, "id" | "name" | "provider" | "contextWindow" | "custom">;

/**
 * True for a custom row that declares no context window. Compaction plans against the window
 * (`effectiveCompactionWindowTokens` returns 0 for it), so such a model is never auto-compacted.
 */
export function hasUnknownContextWindow(info: ContextRow | undefined): info is ContextRow {
  if (!info || !isCustomRow(info)) return false;
  return !(typeof info.contextWindow === "number" && info.contextWindow > 0);
}

/**
 * The one-time warning for a model with no auto-compaction: its text the first time a given model
 * runs in this process, undefined otherwise (and for every model whose window is known). Without it a
 * long session ends in the endpoint's context-overflow error with no hint why.
 */
export function takeNoAutoCompactionNotice(info: ContextRow | undefined): string | undefined {
  if (!hasUnknownContextWindow(info) || noticed.has(info.id)) return undefined;
  noticed.add(info.id);
  return (
    `${info.id} declares no context window: auto-compaction is off, so a long session can overflow ` +
    `the endpoint's context. Set customProviders.${info.provider}.contextWindow["${info.name}"] ` +
    "in ~/.muonroi-cli/user-settings.json."
  );
}

/** `/provider list` context line for a provider's listed models. */
export function describeContextWindows(
  models: readonly string[],
  declared: Record<string, number> | undefined,
): string {
  const windows = new Map<string, number>();
  for (const [key, n] of Object.entries(declared ?? {})) windows.set(key.trim(), n);
  const known = models.filter((m) => windows.has(m));
  const unknown = models.filter((m) => !windows.has(m));
  if (known.length === 0) return `${UNKNOWN_CONTEXT}; set contextWindow in user-settings.json`;
  const parts = known.map((m) => `${m} ${windows.get(m)}`);
  if (unknown.length > 0) parts.push(`${unknown.join(", ")} ${UNKNOWN_CONTEXT}`);
  return parts.join(", ");
}
