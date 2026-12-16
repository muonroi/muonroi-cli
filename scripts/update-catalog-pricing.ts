/**
 * Inspect live prices or ask the service to reload its operator-managed data.
 * Only the server operator credential may reload. A CLI read key cannot write.
 */
import { getCatalogHeaders, getCatalogUrl, safeValidateCatalogDocument } from "../src/models/catalog-client.js";
import { loadEnvFileIntoProcess } from "../src/providers/env-store.js";

loadEnvFileIntoProcess();
const apply = process.argv.includes("--apply");
const endpoint = new URL(getCatalogUrl());
if (apply && !endpoint.pathname.endsWith("/models")) throw new Error("Expected the models endpoint.");
if (apply) endpoint.pathname = endpoint.pathname.replace(/models$/, "pricing/refresh");
const response = await fetch(endpoint, {
  method: apply ? "POST" : "GET",
  headers: getCatalogHeaders(),
  redirect: "error",
  signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw new Error("Catalog request failed with HTTP " + response.status);
const data = await response.json();
if (apply) {
  console.log(JSON.stringify(data));
} else {
  const catalog = safeValidateCatalogDocument(data);
  if (!catalog) throw new Error("Server returned an invalid catalog.");
  console.table(
    catalog.models.map((m) => ({
      id: m.id,
      input: m.input_price_per_million,
      output: m.output_price_per_million,
      cached: m.cached_input_price_per_million,
      unit: m.pricing_unit,
    })),
  );
}
