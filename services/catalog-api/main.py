"""Serve the operator-managed catalog from a read-only server volume."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field, model_validator
from typing_extensions import Self


# --------------------------------------------------------------------------- #
# Catalog path resolution
# --------------------------------------------------------------------------- #
def catalog_path() -> Path:
    return Path(os.environ.get("CATALOG_JSON_PATH") or "/data/models.json")


# --------------------------------------------------------------------------- #
# Schema — mirrors CatalogModel in src/models/catalog-client.ts
# --------------------------------------------------------------------------- #
class CatalogModalities(BaseModel):
    input: list[str]
    output: list[str]


class CatalogLongContextPricing(BaseModel):
    input_token_threshold: int = Field(gt=0)
    input_multiplier: float = Field(gt=0)
    output_multiplier: float = Field(gt=0)


class CatalogModel(BaseModel):
    id: str
    name: str
    provider: str
    tier: str
    context_window: int
    max_output_tokens: int
    input_price_per_million: float
    output_price_per_million: float
    cached_input_price_per_million: Optional[float] = None
    cache_write_price_per_million: Optional[float] = None
    long_context_pricing: Optional[CatalogLongContextPricing] = None
    modalities: Optional[CatalogModalities] = None
    pricing_unit: Optional[str] = None
    unit_price: Optional[float] = None
    rate_limits: Optional["CatalogRateLimits"] = None
    reasoning: bool
    thinking_type: Optional[str] = None
    supports_effort: Optional[bool] = None
    fixed_temperature: Optional[float] = None
    description: str
    aliases: Optional[list[str]] = None
    default_reasoning_effort: Optional[str] = None
    supports_vision: Optional[bool] = None
    tier_routing: Optional[bool] = True
    routing_tiers: Optional[list[str]] = None
    # Mirrors CatalogModel.roles in src/models/catalog-client.ts (role routing).
    roles: Optional[list[str]] = None
    native_web_research: Optional[bool] = None
    emits_native_tool_call_markup: Optional[bool] = None
    web_research_kind: Optional[str] = None


class CatalogRateLimits(BaseModel):
    concurrency: Optional[int] = None
    requests_per_minute: Optional[int] = None
    tokens_per_minute: Optional[int] = None


class CatalogPeakHourWindow(BaseModel):
    start_hour: int
    end_hour: int


class CatalogProviderPeakHour(BaseModel):
    """Peak-hour routing rule — sourced from vendor docs, served via catalog API."""

    source_url: str
    source_verified_at: Optional[str] = None
    timezone: str
    start_hour: Optional[int] = None
    end_hour: Optional[int] = None
    windows: Optional[list[CatalogPeakHourWindow]] = None
    sensitive_model_ids: list[str]
    fallback_model_id: str
    switch_fallback_providers: Optional[list[str]] = None
    peak_quota_multiplier: Optional[float] = None
    off_peak_quota_multiplier: Optional[float] = None
    policy_basis: Optional[str] = None  # "official" | "heuristic"
    policy_note: Optional[str] = None

    @model_validator(mode="after")
    def check_window_shape(self) -> Self:
        if self.windows:
            return self
        if self.start_hour is not None and self.end_hour is not None:
            return self
        raise ValueError("peak_hour requires windows or start_hour+end_hour")


class CatalogProviderPolicy(BaseModel):
    peak_hour: Optional[CatalogProviderPeakHour] = None


class CatalogCouncilParticipant(BaseModel):
    role: str
    provider: str
    tier: Optional[str] = None
    model_id: Optional[str] = None


class CatalogCouncilRouting(BaseModel):
    prefer_multi_provider: Optional[bool] = True
    participants: Optional[list[CatalogCouncilParticipant]] = None


class CatalogVisionProxySlot(BaseModel):
    provider: str
    model_id: str
    # Mirrors CatalogVisionProxySlot in src/models/catalog-client.ts. A slot may
    # name a vision-only backend that is NOT a first-class ProviderId in the CLI
    # (SiliconFlow Qwen-VL), carrying its own endpoint + key env var. Without
    # these fields declared here, Pydantic DROPS them on serialization and the
    # served catalog can silently lose the vision backend.
    api_base: Optional[str] = None
    api_key_env: Optional[str] = None


class CatalogVisionProxyRouting(BaseModel):
    default: Optional[CatalogVisionProxySlot] = None
    ocr: Optional[CatalogVisionProxySlot] = None
    design: Optional[CatalogVisionProxySlot] = None
    fallback_chain: Optional[list[CatalogVisionProxySlot]] = None


class CatalogRouting(BaseModel):
    switch_provider_order: Optional[list[str]] = None
    council: Optional[CatalogCouncilRouting] = None
    vision_proxy: Optional[CatalogVisionProxyRouting] = None


class CatalogResponse(BaseModel):
    version: str
    updated_at: str
    description: Optional[str] = None
    models: list[CatalogModel]
    routing: Optional[CatalogRouting] = None
    provider_policies: Optional[dict[str, CatalogProviderPolicy]] = None


_active: tuple[str, CatalogResponse] | None = None


def load_catalog(path_str: str, *, reload: bool = False) -> CatalogResponse:
    """Load + validate the catalog. Cached per resolved path string.

    Raises on a missing or malformed catalog so the container fails fast and
    the orchestrator surfaces the error rather than serving garbage.
    """
    global _active
    if not reload and _active is not None and _active[0] == path_str:
        return _active[1]
    path = Path(path_str)
    if not path.is_file():
        raise FileNotFoundError(f"Server model data not found at {path}")
    raw = json.loads(path.read_text(encoding="utf-8"))
    catalog = CatalogResponse.model_validate(raw)
    ids = [m.id.strip() for m in catalog.models]
    if not ids or not all(ids) or len(ids) != len(set(ids)):
        raise ValueError("Expected nonempty, unique model IDs")
    _active = (path_str, catalog)
    return catalog


def _etag(payload: CatalogResponse) -> str:
    return '"' + hashlib.sha256(payload.model_dump_json().encode()).hexdigest()[:16] + '"'


# --------------------------------------------------------------------------- #
# Auth — optional shared API key (anti-spam on the public endpoint)
# --------------------------------------------------------------------------- #
API_KEY_ENV = "CATALOG_API_KEY"


def require_api_key(
    request: Request,
    x_api_key: Optional[str] = Header(default=None),
    authorization: Optional[str] = Header(default=None),
) -> None:
    """Reject requests lacking a valid key WHEN a key is configured.

    Behaviour:
      * ``CATALOG_API_KEY`` unset/empty → auth disabled (local dev / fresh box).
      * set → require either ``X-API-Key: <key>`` or
        ``Authorization: Bearer <key>``; constant-time compared.

    ``/health`` deliberately does NOT depend on this so container/monitoring
    health probes keep working without a key.
    """
    expected = os.environ.get(API_KEY_ENV, "").strip()
    if not expected and not os.environ.get("CATALOG_READ_KEY", "").strip():
        return  # Unconfigured local development.

    provided = x_api_key
    if not provided and authorization and authorization.lower().startswith("bearer "):
        provided = authorization[7:].strip()

    # A CLI installation can receive a separate read-only credential.
    read_key = os.environ.get("CATALOG_READ_KEY", "").strip()
    if request.method == "GET" and read_key and provided and hmac.compare_digest(provided, read_key):
        return
    if not expected or not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(
            status_code=401,
            detail="invalid or missing API key",
            headers={"WWW-Authenticate": "Bearer"},
        )


# --------------------------------------------------------------------------- #
# The server document owns all prices. Do not overlay a second price table.
_last_refresh_ts = 0.0


@asynccontextmanager
async def lifespan(application: FastAPI):
    global _last_refresh_ts
    load_catalog(str(catalog_path()))
    _last_refresh_ts = time.time()
    yield


# App
# --------------------------------------------------------------------------- #
app = FastAPI(
    title="Muonroi Model Catalog",
    version="1.0.0",
    description="Shared model/provider catalog for muonroi-cli + experience-engine.",
    lifespan=lifespan,
)


@app.get("/health")
def health() -> dict:
    try:
        cat = load_catalog(str(catalog_path()))
    except Exception as exc:  # noqa: BLE001 — health must report, not crash
        raise HTTPException(status_code=503, detail=f"catalog unavailable: {exc}") from exc
    return {
        "status": "ok",
        "version": cat.version,
        "updated_at": cat.updated_at,
        "model_count": len(cat.models),
        "live_pricing_models": len(cat.models),
        "last_refresh": _last_refresh_ts,
    }


@app.get(
    "/api/v1/models",
    response_model=CatalogResponse,
    # Omit unset optionals instead of serializing them as JSON null.
    #
    response_model_exclude_none=True,
    dependencies=[Depends(require_api_key)],
)
def list_models(
    response: Response,
    tier: Optional[str] = Query(default=None, description="Filter by tier (fast|balanced|premium)"),
    provider: Optional[str] = Query(default=None, description="Filter by provider id"),
) -> CatalogResponse:
    try:
        cat = load_catalog(str(catalog_path()))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:  # malformed catalog
        raise HTTPException(status_code=500, detail=f"invalid catalog: {exc}") from exc

    models = cat.models
    if provider is not None:
        models = [m for m in models if m.provider == provider]
    if tier is not None:
        models = [m for m in models if m.tier == tier]

    # Avoid sharing an authenticated response through a proxy cache.
    response.headers["Cache-Control"] = "private, max-age=3600"
    result = CatalogResponse(
        version=cat.version,
        updated_at=cat.updated_at,
        description=cat.description,
        models=models,
        routing=cat.routing,
        provider_policies=cat.provider_policies,
    )
    response.headers["ETag"] = _etag(result)
    return result


@app.post("/api/v1/pricing/refresh", dependencies=[Depends(require_api_key)])
async def force_pricing_refresh() -> dict:
    """Validate and reload a newly published server document."""
    global _last_refresh_ts
    path = str(catalog_path())
    previous = load_catalog(path)
    try:
        candidate = load_catalog(path, reload=True)
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=422, detail="Invalid catalog update") from exc
    prices = {m.id: (m.input_price_per_million, m.output_price_per_million) for m in previous.models}
    changes = [m.id for m in candidate.models
               if prices.get(m.id) != (m.input_price_per_million, m.output_price_per_million)]
    _last_refresh_ts = time.time()
    return {"status": "ok", "models_priced": len(candidate.models),
            "changes": changes, "timestamp": _last_refresh_ts}
