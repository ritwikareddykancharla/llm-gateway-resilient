# API Specification — Resilient LLM Gateway

Base URL (local default): `http://127.0.0.1:8000`

## 1. Chat Completions (OpenAI-Compatible)

### `POST /v1/chat/completions`

OpenAI-compatible chat completion endpoint supporting both JSON (`stream: false`) and Server-Sent Events (`stream: true`) with mid-stream failover, semantic caching, and atomic per-user budgets.

#### Request Headers

| Header | Required | Description |
| --- | --- | --- |
| `Content-Type` | Yes | `application/json` |
| `X-User-Id` | No | Tenant/user identifier for atomic budget accounting (falls back to JSON `user`, then `"default"`) |
| `X-Cache-Bypass` | No | Set `"true"` or `"1"` to bypass semantic cache lookup and storage |
| `X-Chaos-Kill-After-Tokens` | No | *(Only when `ENABLE_FAULT_ADMIN=1`)* Sever primary upstream stream after N emitted content chunks |
| `X-Chaos-Kill-Provider` | No | *(Only when `ENABLE_FAULT_ADMIN=1`)* Target provider name for injected chaos (default `"primary"`) |
| `X-Chaos-Outage` | No | *(Only when `ENABLE_FAULT_ADMIN=1`)* Set `"true"` to inject a pre-token HTTP 503 outage |

#### Request Body

```json
{
  "model": "auto",
  "messages": [
    {"role": "system", "content": "You are a concise senior systems engineer."},
    {"role": "user", "content": "Explain how the TCP three-way handshake works."}
  ],
  "max_tokens": 128,
  "temperature": 0.1,
  "stream": true,
  "user": "alice"
}
```

- `model`: `"auto"` (priority chain), `"fast"` (prefer fast tier `Llama-3.1-8B-Instruct`), a provider name (`"primary"`, `"fallback_1"`, `"secondary"`, `"fast_tier"`), or an explicit Hugging Face model ID.

#### Response Headers

| Header | Description |
| --- | --- |
| `X-Gateway-Request-Id` | Unique completion ID (`chatcmpl-...`) |
| `X-Gateway-Cache` | `"hit"` or `"miss"` |
| `X-Gateway-Mode` | `"resilient"` or `"baseline"` |

#### Streaming Response (`stream: true`, `200 OK`, `text/event-stream`)

Standard OpenAI SSE `chat.completion.chunk` frames terminated by `data: [DONE]`. Gateway metadata is attached under the optional `x_gateway` object on initial and final frames:

```text
data: {"id":"chatcmpl-9a1b2c","object":"chat.completion.chunk","created":1796740000,"model":"Qwen/Qwen2.5-72B-Instruct","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}],"x_gateway":{"cache":"miss","provider":"primary"}}

data: {"id":"chatcmpl-9a1b2c","object":"chat.completion.chunk","created":1796740000,"model":"Qwen/Qwen2.5-72B-Instruct","choices":[{"index":0,"delta":{"content":"First, "},"finish_reason":null}]}

data: {"id":"chatcmpl-9a1b2c","object":"chat.completion.chunk","created":1796740000,"model":"meta-llama/Llama-3.3-70B-Instruct","choices":[{"index":0,"delta":{"content":"the client sends SYN..."},"finish_reason":null}]}

data: {"id":"chatcmpl-9a1b2c","object":"chat.completion.chunk","created":1796740000,"model":"meta-llama/Llama-3.3-70B-Instruct","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":48,"completion_tokens":64,"total_tokens":112},"x_gateway":{"provider":"fallback_1","mid_stream_recovered":true,"failovers":1,"cost_usd":0.000042}}

data: [DONE]
```

#### Non-Streaming Response (`stream: false`, `200 OK`, `application/json`)

```json
{
  "id": "chatcmpl-9a1b2c",
  "object": "chat.completion",
  "created": 1796740000,
  "model": "Qwen/Qwen2.5-72B-Instruct",
  "choices": [
    {
      "index": 0,
      "message": {"role": "assistant", "content": "..."},
      "finish_reason": "stop"
    }
  ],
  "usage": {"prompt_tokens": 24, "completion_tokens": 52, "total_tokens": 76},
  "x_gateway": {
    "cache": "miss",
    "cache_similarity": 0.0,
    "provider": "primary",
    "providers_tried": ["primary"],
    "mid_stream_recovered": false,
    "failovers": 0,
    "cost_usd": 0.000029,
    "ttft_ms": 482.1,
    "total_ms": 910.4
  }
}
```

#### Error Responses

- **`402 Payment Required`** — Atomic budget exhausted:
  ```json
  {
    "error": {
      "message": "Budget exhausted for user 'alice' (usd_budget_exhausted): ...",
      "type": "budget_exhausted",
      "code": "usd_budget_exhausted",
      "user_id": "alice",
      "limit_usd": 0.00025,
      "spent_usd": 0.00018,
      "reserved_usd": 0.00006,
      "requested_usd": 0.00007
    }
  }
  ```
- **`502 Bad Gateway`** — All upstream providers failed (non-streaming).
- **`422 Unprocessable Entity`** — Invalid request payload.

---

## 2. Models & Health

### `GET /v1/models`
Returns configured upstream models, tiers, priority order, and per-1M-token USD pricing.

### `GET /health` · `GET /v1/health`
Returns gateway mode, per-provider sliding-window circuit breaker state (`closed`, `open`, `half_open`, window error rate, EWMA TTFT, `mid_stream_kills`), semantic cache statistics, and active injected faults (if enabled).

---

## 3. Atomic Budgets

### `GET /v1/budgets`
Lists all user budget ledgers (`limit_usd`, `spent_usd`, `reserved_usd`, `remaining_usd`, `overrun_usd`, token counters, accepted/rejected counts).

### `GET /v1/budgets/{user_id}`
Returns the budget ledger snapshot for `user_id` (creates default row if unseen).

### `PUT /v1/budgets/{user_id}`
Creates or updates a user's hard USD and optional token budget.

```json
{
  "limit_usd": 0.00025,
  "token_limit": 50000,
  "reset_spent": true
}
```

---

## 4. Semantic Cache

### `GET /v1/cache/stats`
Returns embedder name, similarity threshold, active entries, hits, misses, hit rate, average hit latency (ms), and estimated USD saved.

### `DELETE /v1/cache`
Evicts all cached entries from memory and SQLite.

---

## 5. Traces & Prometheus Metrics

### `GET /v1/traces?limit=100`
Returns the most recent structured request traces (newest first), including exact `failover_events`, `mid_stream_recovered`, `cache_similarity`, TTFT/total latency, token counts, and USD cost.

### `DELETE /v1/traces`
Clears the in-memory trace ring buffer.

### `GET /metrics`
Prometheus text exposition (`0.0.4`) exporting:
- `gateway_requests_total{provider,status}`
- `gateway_cache_hits_total`, `gateway_cache_misses_total`
- `gateway_mid_stream_kills_total{provider}`
- `gateway_mid_stream_recoveries_total{fallback}`
- `gateway_provider_errors_total{provider}`
- `gateway_budget_rejections_total{user_id}`
- `gateway_ttft_ms_bucket`, `gateway_request_ms_bucket`, `gateway_cache_lookup_ms_bucket`

---

## 6. Fault Injection Admin (`ENABLE_FAULT_ADMIN=1` only)

Returns `404` when fault admin is disabled.

- `GET /admin/faults`: inspect active faults.
- `POST /admin/faults`: set per-provider fault (`{"provider": "primary", "outage": false, "kill_after_tokens": 6, "extra_delay_ms": 0}`).
- `DELETE /admin/faults`: clear faults and reset all circuit breakers.
