import type { ModelInfo } from "../../types/index.js";
import { type CustomProviderConfig, customModelId, splitCustomModelId } from "./config.js";

/**
 * Model ids reported by a custom provider's `/models` endpoint, keyed by provider
 * name. Filled by `/provider add` and the discovery refresh (Task 5); consulted
 * for providers declared with `models: "discover"`. In memory only: it is
 * re-populated each run, and `loadCatalog()` reads it on every call so rows
 * survive repeated catalog reloads.
 */
const discoveredModels = new Map<string, string[]>();

export function setDiscoveredModels(name: string, ids: string[]): void {
  discoveredModels.set(name, ids);
}

/** Forget a provider's discovered ids (failed refresh, or the provider was removed). */
export function clearDiscoveredModels(name: string): void {
  discoveredModels.delete(name);
}

export function getDiscoveredModels(): ReadonlyMap<string, string[]> {
  return discoveredModels;
}

/**
 * Catalog rows for user-declared providers. Ids are `name/model`, so a custom row
 * can never shadow an official id.
 *
 * `contextWindow`, `inputPrice` and `outputPrice` are deliberately left
 * `undefined` (the types say `number`, hence the cast): a custom endpoint does not
 * publish them, and `0` would read as "free" / "no text budget" to consumers.
 * `canServeTextRequests` treats an undefined window as unknown, not zero. Custom
 * rows carry no `tier` and `tierRouting: false`, so automatic tier routing never
 * picks them; the user selects them explicitly.
 */
export function customModelRows(
  providers: readonly CustomProviderConfig[],
  discovered: ReadonlyMap<string, string[]>,
): ModelInfo[] {
  const rows: ModelInfo[] = [];
  for (const p of providers) {
    const declared = p.models === "discover" ? (discovered.get(p.name) ?? []) : p.models;
    const models = [...new Set(declared.map((m) => m.trim()).filter((m) => m !== ""))];
    // Trim keys like model ids are trimmed; keys matching no declared model are simply never read.
    const windows = new Map<string, number>();
    for (const [key, n] of Object.entries(p.contextWindow ?? {})) windows.set(key.trim(), n);
    for (const model of models) {
      rows.push({
        id: customModelId(p.name, model),
        name: model,
        contextWindow: windows.get(model),
        inputPrice: undefined,
        outputPrice: undefined,
        reasoning: false,
        description: `Custom provider "${p.name}" (${p.protocol})`,
        provider: p.name,
        tierRouting: false,
        custom: true,
      } as unknown as ModelInfo);
    }
  }
  return rows;
}

/** True for a catalog row built from a custom provider. Reads the row itself, never live settings. */
export function isCustomRow(row: Pick<ModelInfo, "custom">): boolean {
  return row.custom === true;
}

/**
 * True for `name/model` ids of a currently configured custom provider. Name-based and reads live
 * settings: use it only where no catalog row exists (e.g. a model id string); with a row, use
 * {@link isCustomRow}.
 */
export function isCustomModel(id: string): boolean {
  return splitCustomModelId(id) !== undefined;
}

/**
 * True for a catalog row that publishes no price (custom rows). An id absent from the catalog
 * is not "unknown price", it is an unknown model: callers keep their existing handling for it.
 *
 * Known limitation: "unknown" is derived from the model's CURRENT catalog row. Usage recorded for a
 * custom model whose provider was later removed from settings has no row, so its history reads as $0.
 */
export function hasUnknownPrice(info: Pick<ModelInfo, "inputPrice" | "outputPrice"> | undefined): boolean {
  return info !== undefined && (info.inputPrice == null || info.outputPrice == null);
}
