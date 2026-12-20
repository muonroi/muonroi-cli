/**
 * Model-catalog boot: discover custom providers' model rows, load the catalog, then migrate legacy
 * stored keys into the env-store. Shared by the main boot and the detached background worker.
 */
// The catalog loads the env-store and resolves aliases before provider selection.
export async function loadMainCatalog(): Promise<void> {
  // Custom providers declared with `models: "discover"` need their rows before the catalog is built.
  // Never throws: a failing provider only logs a warning and contributes no rows.
  const { discoverThenLoadCatalog } = await import("../../providers/custom/discover.js");
  await discoverThenLoadCatalog();
  try {
    const { migrateLegacyKeysToEnv } = await import("../../providers/keychain.js");
    await migrateLegacyKeysToEnv();
  } catch (err) {
    console.error(`[muonroi-cli] env-store migration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
