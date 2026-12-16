export const DEFAULT_CATALOG_URL = "https://catalog.muonroi.com/api/v1/models";

export function getCatalogUrl(): string {
  return process.env.MUONROI_CATALOG_URL?.trim() || DEFAULT_CATALOG_URL;
}
