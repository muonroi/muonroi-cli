# Muonroi model catalog

The only maintained model dataset is the server file
`/opt/muonroi/catalog-data/models.json`. Mount its directory read-only as
`/data` in the catalog container. The image and the CLI contain no model
inventory. The server exposes the same prices and routing settings to all clients.

## Read access

- `GET /health` exposes version, timestamp and count.
- `GET /api/v1/models` accepts optional provider and tier filters.
  The CLI sends its read-only key automatically as `X-API-Key`.
- Provision `MUONROI_CATALOG_API_KEY` once in the user's protected
  `~/.muonroi-cli/.env` using the server's `CATALOG_READ_KEY`.
  A custom `MUONROI_CATALOG_URL` needs its own credential.
- Keep the existing operator key `CATALOG_API_KEY` on the server.
  Only the operator can reload data with `POST /api/v1/pricing/refresh`.
  Keyless use is for unconfigured local development only.

## Update model data

Back up the current server file outside the served directory. Edit a staged
copy, update version and date, verify provider sources, preserve valid aliases
and check every council, vision and peak-hour target. Validate with the CLI's
`safeValidateCatalogDocument` and run the service tests against that staged file.

```sh
pip install -r services/catalog-api/requirements.txt pytest
CATALOG_JSON_PATH=/path/to/staged-models.json python -m pytest services/catalog-api -q
```

Atomically replace the file on the same filesystem. Request an authenticated
refresh and verify the version, model count and client-visible prices. Failed
validation leaves the old in-memory snapshot active. Restore the backup on disk
before restarting. No image rebuild is needed for data changes.

## Service deployment

The owner-confirmed host is `root@157.66.24.235` (hostname `muonroi`).
On 2026-12-16 the migrated container served version 2.21 with 49 models.
Its inherited Compose labels pointed to missing files under `/opt/muonroi`.
Preserve that container for rollback because its cold image lacks runtime config.
Use a dedicated Compose project for `catalog` with the external network
`muonroi_default`, alias `catalog`, and port `127.0.0.1:8086:8083`.
Build from the repository root with `-f services/catalog-api/Dockerfile`.
Run a private candidate first. Confirm the actual image and volume, then
run `docker compose up -d --no-deps --no-build catalog` from the verified release
directory. Check internal and public health and authenticated model reads.
Keep the rollback image, previous data and protected environment file.
