# Catalog policy

The Muonroi catalog API owns model metadata, prices and routing policies.
Each new process fetches `https://catalog.muonroi.com/api/v1/models` using
the CLI env store. Set `MUONROI_CATALOG_URL` and a matching
`MUONROI_CATALOG_API_KEY` for a private installation. The offline copy is a
validated server response scoped to the URL and credential. A 401 or 403
requires fixing the credential. See the [service runbook](../../services/catalog-api/README.md).

Catalog 2.23 adds [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
and refreshes model metadata against provider documentation on 2026-12-16.
[OpenCode Go](https://opencode.ai/inference/go/v1/models) wire IDs use the
current inventory. Replaced IDs are retained as local aliases.
[StepFun lifecycle](https://platform.stepfun.ai/docs/en/guides/model-migration.md)
determines which specialty products remain selectable.

## Current tier defaults

| Provider | Fast | Balanced | Premium |
|---|---|---|---|
| OpenAI | GPT-6 Luna | GPT-6.2 Sol | GPT-6.3 Astra |
| Anthropic | Claude Haiku 5.5 | Claude Sonnet 5.5 | Claude Opus 5.5 |

GPT-6 Astra remains eligible for premium routing after GPT-6.3 Astra.
GPT-6 Sol and Claude Fable 5.1 also remain selectable. Existing canonical IDs
and version-specific aliases remain selectable even for rows with
`tier_routing: false`. Short Claude aliases follow the current family version.
Tier routing uses the first eligible same-provider row in array order.

## Contracts and pricing

Use official [OpenAI model pages](https://developers.openai.com/api/docs/models)
and [Claude model pages](https://platform.claude.com/docs/en/models/overview).
Verify ID, context/output limits, modalities, tool support, thinking mode,
default effort, and standard USD/MTok input/output/cache rates together.
Reasoning OpenAI tool calls use Responses; adaptive Claude requests use
`thinking.type=adaptive`, with effort when supported.

Prices in new rows are standard API list prices. OAuth/subscription availability
and billing depend on the account; adding a row does not grant access.
`cache_write_price_per_million` records the standard write rate for each model.
For GPT-6.3 Astra, the rate covers 30 minutes of retention and costs $10 per
million tokens, rising to $20 above 272,000 input tokens. The catalog excludes
the optional 12-hour retention tier.

`long_context_pricing` is optional. Above `input_token_threshold` (strictly
greater), `input_multiplier` scales uncached input, cache reads and cache
writes; `output_multiplier` scales output for the **entire request**. Current
GPT-6 models use 272K/2x input/1.5x output. Haiku 5.5 uses 100K/5x all rates.
Cost projections apply this per request, including cached input in prompt size;
aggregated sprint volume must not trigger a request surcharge.

## Updating and verification

Add verified rows before legacy rows for that provider, keep aliases unique,
and bump `version`/`updated_at`. Declare `modalities` and `native_web_research`
explicitly. Keep FastAPI Pydantic and CLI Zod/runtime mappings aligned.

Run catalog/registry/pricing/provider contract tests, FastAPI tests, build and
typecheck. For picker/routing workflows, run native selfverify. Deploy only
catalog and verify the public endpoint and CLI validation of its response.
Restart a running CLI to refresh its in-memory view.
