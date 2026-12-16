"""Tests for the catalog API. Run: pytest services/catalog-api/ -q"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main as catalog_main


def test_model_contract_retains_modalities_and_context_pricing(client):
    row = catalog_main.load_catalog(str(catalog_main.catalog_path())).models[0]
    payload = row.model_dump(exclude_none=True)
    payload.update(
        modalities={"input": ["text", "image"], "output": ["text"]},
        long_context_pricing={"input_token_threshold": 100000, "input_multiplier": 5, "output_multiplier": 5},
    )
    catalog = json.loads(catalog_main.catalog_path().read_text())
    catalog["models"][0] = payload
    catalog_main.catalog_path().write_text(json.dumps(catalog))
    catalog_main._active = None
    served = client.get("/api/v1/models").json()["models"][0]
    assert served["modalities"] == payload["modalities"]
    assert served["long_context_pricing"] == payload["long_context_pricing"]


@pytest.fixture(autouse=True)
def _reset_cache(monkeypatch):
    monkeypatch.delenv("CATALOG_API_KEY", raising=False)
    monkeypatch.delenv("CATALOG_READ_KEY", raising=False)
    catalog_main._active = None
    yield
    catalog_main._active = None


@pytest.fixture
def client(monkeypatch, tmp_path: Path) -> TestClient:
    catalog = {
        "version": "9.9",
        "updated_at": "2026-06-06",
        "description": "test catalog",
        "models": [
            {
                "id": "alpha-fast",
                "name": "Alpha Fast",
                "provider": "acme",
                "tier": "fast",
                "context_window": 128000,
                "max_output_tokens": 8000,
                "input_price_per_million": 0.1,
                "output_price_per_million": 0.2,
                "reasoning": False,
                "description": "fast one",
            },
            {
                "id": "beta-premium",
                "name": "Beta Premium",
                "provider": "acme",
                "tier": "premium",
                "context_window": 200000,
                "max_output_tokens": 16000,
                "input_price_per_million": 1.0,
                "output_price_per_million": 2.0,
                "reasoning": True,
                "thinking_type": "enabled",
                "supports_effort": True,
                "default_reasoning_effort": "low",
                "description": "premium one",
                "aliases": ["beta"],
            },
            {
                "id": "gamma-fast",
                "name": "Gamma Fast",
                "provider": "globex",
                "tier": "fast",
                "context_window": 64000,
                "max_output_tokens": 4000,
                "input_price_per_million": 0.05,
                "output_price_per_million": 0.1,
                "reasoning": False,
                "description": "other provider",
            },
        ],
    }
    p = tmp_path / "catalog.json"
    p.write_text(json.dumps(catalog), encoding="utf-8")
    monkeypatch.setenv("CATALOG_JSON_PATH", str(p))
    return TestClient(catalog_main.app)


def test_health_ok(client: TestClient):
    r = client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["version"] == "9.9"
    assert body["model_count"] == 3


def test_list_models_full(client: TestClient):
    r = client.get("/api/v1/models")
    assert r.status_code == 200
    body = r.json()
    assert body["version"] == "9.9"
    assert body["updated_at"] == "2026-06-06"
    assert len(body["models"]) == 3
    assert r.headers.get("ETag")
    assert "max-age" in r.headers.get("Cache-Control", "")
    # optional fields preserved
    beta = next(m for m in body["models"] if m["id"] == "beta-premium")
    assert beta["aliases"] == ["beta"]
    assert beta["supports_effort"] is True


def test_filter_by_provider(client: TestClient):
    r = client.get("/api/v1/models", params={"provider": "acme"})
    assert r.status_code == 200
    ids = {m["id"] for m in r.json()["models"]}
    assert ids == {"alpha-fast", "beta-premium"}


def test_filter_by_tier(client: TestClient):
    r = client.get("/api/v1/models", params={"tier": "fast"})
    ids = {m["id"] for m in r.json()["models"]}
    assert ids == {"alpha-fast", "gamma-fast"}


def test_filter_by_provider_and_tier(client: TestClient):
    r = client.get("/api/v1/models", params={"provider": "acme", "tier": "fast"})
    ids = {m["id"] for m in r.json()["models"]}
    assert ids == {"alpha-fast"}


def test_missing_catalog_returns_503(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("CATALOG_JSON_PATH", str(tmp_path / "does-not-exist.json"))
    catalog_main._active = None
    c = TestClient(catalog_main.app, raise_server_exceptions=False)
    r = c.get("/api/v1/models")
    assert r.status_code == 503


def test_malformed_catalog_rejected(monkeypatch, tmp_path: Path):
    bad = tmp_path / "bad.json"
    # missing required fields (provider, tier, prices ...)
    bad.write_text(json.dumps({"version": "1", "updated_at": "x", "models": [{"id": "x"}]}), encoding="utf-8")
    monkeypatch.setenv("CATALOG_JSON_PATH", str(bad))
    catalog_main._active = None
    c = TestClient(catalog_main.app, raise_server_exceptions=False)
    r = c.get("/api/v1/models")
    assert r.status_code == 500


def test_no_auth_required_when_key_unset(client: TestClient, monkeypatch):
    monkeypatch.delenv("CATALOG_API_KEY", raising=False)
    r = client.get("/api/v1/models")
    assert r.status_code == 200


def test_auth_rejects_missing_key(client: TestClient, monkeypatch):
    monkeypatch.setenv("CATALOG_API_KEY", "s3cret")
    r = client.get("/api/v1/models")
    assert r.status_code == 401


def test_auth_rejects_wrong_key(client: TestClient, monkeypatch):
    monkeypatch.setenv("CATALOG_API_KEY", "s3cret")
    r = client.get("/api/v1/models", headers={"X-API-Key": "nope"})
    assert r.status_code == 401


def test_auth_accepts_x_api_key(client: TestClient, monkeypatch):
    monkeypatch.setenv("CATALOG_API_KEY", "s3cret")
    r = client.get("/api/v1/models", headers={"X-API-Key": "s3cret"})
    assert r.status_code == 200
    assert len(r.json()["models"]) == 3


def test_auth_accepts_bearer(client: TestClient, monkeypatch):
    monkeypatch.setenv("CATALOG_API_KEY", "s3cret")
    r = client.get("/api/v1/models", headers={"Authorization": "Bearer s3cret"})
    assert r.status_code == 200


def test_health_open_even_with_key(client: TestClient, monkeypatch):
    monkeypatch.setenv("CATALOG_API_KEY", "s3cret")
    r = client.get("/health")
    assert r.status_code == 200  # health must not require the key


def test_cli_read_key_never_authorizes_refresh(client, monkeypatch):
    monkeypatch.setenv("CATALOG_API_KEY", "admin-test")
    monkeypatch.setenv("CATALOG_READ_KEY", "cli-test")
    headers = {"X-API-Key": "cli-test"}
    assert client.get("/api/v1/models", headers=headers).status_code == 200
    assert client.post("/api/v1/pricing/refresh", headers=headers).status_code == 401
    assert client.get("/api/v1/models").status_code == 401
    assert client.post("/api/v1/pricing/refresh", headers={"X-API-Key": "admin-test"}).status_code == 200


def test_operator_reload_validates_before_replacing_prices(client):
    initial = client.get("/api/v1/models")
    path = catalog_main.catalog_path()
    doc = json.loads(path.read_text())
    doc["models"][0]["input_price_per_million"] = 123
    path.write_text(json.dumps(doc))
    assert client.post("/api/v1/pricing/refresh").status_code == 200
    current = client.get("/api/v1/models")
    assert current.headers["etag"] != initial.headers["etag"]
    assert current.json()["models"][0]["input_price_per_million"] == 123
    doc["models"].append(doc["models"][0])
    path.write_text(json.dumps(doc))
    assert client.post("/api/v1/pricing/refresh").status_code == 422
    assert client.get("/api/v1/models").json() == current.json()


@pytest.fixture
def server_data():
    data = catalog_main.catalog_path()
    if not data.is_file():
        pytest.skip("Set CATALOG_JSON_PATH to run the deployment contract against staged data")
    return data


def test_real_catalog_validates(server_data):
    """The server release must satisfy the pydantic schema."""
    real = server_data
    catalog_main._active = None
    cat = catalog_main.load_catalog(str(real))
    assert len(cat.models) > 0
    assert cat.version


def test_real_catalog_provider_policies_peak_hour(server_data):
    """Shipped catalog must expose vendor-sourced peak-hour rules for CLI routing."""
    real = server_data
    catalog_main._active = None
    cat = catalog_main.load_catalog(str(real))
    assert cat.provider_policies is not None
    zai = cat.provider_policies.get("zai")
    assert zai is not None and zai.peak_hour is not None
    ph = zai.peak_hour
    assert ph.timezone == "Asia/Singapore"
    assert ph.start_hour == 14
    assert ph.end_hour == 18
    assert "glm-5.4" in ph.sensitive_model_ids
    assert ph.fallback_model_id == "glm-5.3-flash"
    assert ph.policy_basis is None or ph.policy_basis == "official"
    ds = cat.provider_policies.get("deepseek")
    assert ds is not None and ds.peak_hour is not None
    assert ds.peak_hour.fallback_model_id == "deepseek-flash"
    assert ds.peak_hour.policy_basis == "official"
    assert ds.peak_hour.windows is not None
    assert len(ds.peak_hour.windows) == 2
    assert ds.peak_hour.windows[0].start_hour == 9
    assert ds.peak_hour.windows[0].end_hour == 12
    assert ds.peak_hour.windows[1].start_hour == 14
    assert ds.peak_hour.windows[1].end_hour == 18
    assert cat.routing is not None
    assert cat.routing.switch_provider_order == ["deepseek", "zai", "opencode-go", "xai", "anthropic"]
    assert cat.routing.council is not None
    assert cat.routing.council.prefer_multi_provider is True
    # Three participants, one per allowed role. The catalog schema's role enum is
    # exactly {implement, verify, research} (src/models/catalog-client.ts), so a
    # fourth "leader" slot is not representable — it made loadCatalog() reject the
    # whole document, leaving MODELS empty. anthropic is reachable through
    # models[] + provider_policies, not through a council participant slot.
    assert len(cat.routing.council.participants or []) == 3
    roles = {p.role for p in (cat.routing.council.participants or [])}
    assert roles == {"implement", "verify", "research"}
    assert cat.routing.vision_proxy is not None
    assert cat.routing.vision_proxy.default is not None
    assert cat.routing.vision_proxy.default.provider == "zai"
    assert cat.routing.vision_proxy.default.model_id == "glm-5.3-flash"
    assert cat.routing.vision_proxy.design is not None
    assert cat.routing.vision_proxy.design.model_id == "glm-5.4"
    assert cat.routing.vision_proxy.fallback_chain is not None
    assert len(cat.routing.vision_proxy.fallback_chain) >= 1


def test_list_models_includes_provider_policies(client: TestClient, monkeypatch, tmp_path: Path):
    catalog = {
        "version": "9.9",
        "updated_at": "2026-06-06",
        "models": [
            {
                "id": "alpha-fast",
                "name": "Alpha Fast",
                "provider": "acme",
                "tier": "fast",
                "context_window": 128000,
                "max_output_tokens": 8000,
                "input_price_per_million": 0.1,
                "output_price_per_million": 0.2,
                "reasoning": False,
                "fixed_temperature": 1,
                "description": "fast one",
                "native_web_research": True,
                "web_research_kind": "web-search",
            },
        ],
        "routing": {"switch_provider_order": ["acme", "globex"]},
        "provider_policies": {
            "acme": {
                "peak_hour": {
                    "source_url": "https://example.com/policy",
                    "timezone": "Asia/Shanghai",
                    "start_hour": 14,
                    "end_hour": 18,
                    "sensitive_model_ids": ["alpha-fast"],
                    "fallback_model_id": "alpha-fast",
                }
            }
        },
    }
    p = tmp_path / "catalog.json"
    p.write_text(json.dumps(catalog), encoding="utf-8")
    monkeypatch.setenv("CATALOG_JSON_PATH", str(p))
    catalog_main._active = None
    c = TestClient(catalog_main.app)
    r = c.get("/api/v1/models")
    assert r.status_code == 200
    body = r.json()
    assert body["routing"]["switch_provider_order"] == ["acme", "globex"]
    assert body["provider_policies"]["acme"]["peak_hour"]["start_hour"] == 14
    assert body["models"][0]["fixed_temperature"] == 1
    assert body["models"][0]["native_web_research"] is True
    assert body["models"][0]["web_research_kind"] == "web-search"


def test_server_routes_only_declared_models(server_data):
    cat = catalog_main.load_catalog(str(server_data))
    rows = {row.id: row for row in cat.models}
    for slot in cat.routing.council.participants:
        assert rows[slot.model_id].provider == slot.provider
    vision = cat.routing.vision_proxy
    for slot in [vision.default, vision.design, vision.ocr, *vision.fallback_chain]:
        if not slot.api_base:
            assert rows[slot.model_id].supports_vision
    assert rows["glm-4.7-flash"].tier_routing is False
    assert rows["glm-5.4"].thinking_type == "forced"


def test_real_catalog_serves_every_stepfun_model_with_billing_and_limits(monkeypatch, server_data):
    real = server_data
    monkeypatch.setenv("CATALOG_JSON_PATH", str(real))
    catalog_main._active = None
    c = TestClient(catalog_main.app)

    response = c.get("/api/v1/models", params={"provider": "stepfun"})

    assert response.status_code == 200
    models = response.json()["models"]
    assert [model["id"] for model in models] == [
        "step-3.7-flash",
        "step-5",
        "step-5-preview",
        "stepaudio-2.5-chat",
        "stepaudio-2.5-realtime",
        "stepaudio-2.5-tts",
        "stepaudio-2.5-asr",
        "stepaudio-2.5-asr-stream",
    ]
    flash = next(model for model in models if model["id"] == "step-3.7-flash")
    assert flash["tier"] == "balanced"
    assert flash["routing_tiers"] == ["fast"]
    premium = next(model for model in models if model["id"] == "step-5-preview")
    assert premium["tier"] == "premium"
    tts = next(model for model in models if model["id"] == "stepaudio-2.5-tts")
    assert tts["pricing_unit"] == "per_10000_characters"
    assert tts["unit_price"] == 0.85
    assert tts["rate_limits"] == {
        "concurrency": 5,
        "requests_per_minute": 100,
        "tokens_per_minute": 500000,
    }
