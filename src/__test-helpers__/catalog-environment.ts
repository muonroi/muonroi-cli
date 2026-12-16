/** The MCP SDK's default stdio environment omits the catalog and test home. */
export function catalogTestEnvironment(): Record<string, string> {
  const { MUONROI_CATALOG_URL: url, MUONROI_CATALOG_API_KEY: key, MUONROI_CLI_HOME: home } = process.env;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/models$/.test(url) || key !== "fixture" || !home) {
    throw new Error("Native MCP smoke tests require the loopback catalog and an isolated CLI home");
  }
  return { MUONROI_CATALOG_URL: url, MUONROI_CATALOG_API_KEY: key, MUONROI_CLI_HOME: home };
}
