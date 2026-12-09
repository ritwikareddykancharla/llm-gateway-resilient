# System Design — Resilient LLM Gateway

## Overview

The Resilient LLM Gateway sits in front of multiple OpenAI-compatible upstream LLM providers and treats every upstream model call as an unreliable network dependency. It exposes a drop-in OpenAI `/v1/chat/completions` interface (supporting both non-streaming JSON and Server-Sent Events streaming) while providing four operational guarantees that naive single-provider proxies lack:

1. **Mid-stream provider kill survival**: if an upstream provider drops its TCP connection, returns a premature EOF, times out between chunks, or emits a stream error after tokens have already been flushed to the client, the gateway preserves the exact emitted prefix, fails over to the next healthy provider with continuation context, trims accidental prefix echo overlap, and finishes streaming over the **same HTTP 200 SSE connection**.
2. **Sliding-window circuit breakers & multi-provider routing**: per-provider rolling-window error tracking (`CLOSED` -> `OPEN` -> `HALF_OPEN`) with exponential cooldown backoff and EWMA time-to-first-token (TTFT) tracking.
3. **Atomic per-user USD and token budgets**: two-phase transactional reservation (`reserve` -> `finalize` / `release`) backed by SQLite `BEGIN IMMEDIATE` write locks (with optional PostgreSQL `DATABASE_URL` deployment), eliminating check-then-act race conditions under high concurrency (`HTTP 402 Payment Required`, `$0.00` overrun).
4. **Dense-embedding semantic cache**: local ONNX `fastembed` (`BAAI/bge-small-en-v1.5`, 384-dim) cosine similarity search (`>= 0.92`) scoped by system-prompt namespace and persisted in SQLite, serving semantically equivalent queries in `<15 ms` at `$0.00` upstream cost.

## Architecture

See [`doc/architecture.svg`](architecture.svg) (editable source: [`doc/architecture.excalidraw`](architecture.excalidraw)).

## Request Lifecycle & Mid-Stream Recovery Sequence

```mermaid
sequenceDiagram
    participant C as OpenAI Client
    participant GW as FastAPI Gateway
    participant SC as Semantic Cache (ONNX + SQLite)
    participant BG as Atomic Budget Ledger (SQLite WAL)
    participant RT as Router + Breakers
    participant P1 as Primary (Qwen2.5-72B)
    participant P2 as Fallback 1 (Llama-3.3-70B)

    C->>GW: POST /v1/chat/completions (stream=true, X-User-Id)
    GW->>SC: embed(query) + cosine lookup (namespace=sha256(system))
    alt cosine >= 0.92 (Cache Hit)
        SC-->>GW: cached text (<15 ms, $0.00)
        GW-->>C: HTTP 200 SSE chunks + [DONE]
    else Cache Miss
        GW->>BG: BEGIN IMMEDIATE -> reserve(worst_case_usd * 1.15)
        alt Insufficient Budget
            BG-->>GW: BudgetExhaustedError
            GW-->>C: HTTP 402 Payment Required
        else Reserved
            GW->>RT: ordered_candidates() (skip OPEN breakers)
            GW->>P1: POST stream=true (original messages)
            P1-->>GW: SSE tokens 1..N
            GW-->>C: HTTP 200 SSE tokens 1..N (flushed immediately)
            P1--xGW: TCP abort / premature EOF / 503 mid-stream!
            GW->>RT: record_failure(primary, mid_stream=true)
            GW->>RT: next healthy candidate -> fallback_1
            GW->>P2: POST stream=true (messages + assistant[prefix] + continue)
            P2-->>GW: continuation tokens
            GW->>GW: strip_prefix_overlap(prefix, first_window)
            GW-->>C: remaining SSE tokens + finish_reason=stop + [DONE]
            GW->>BG: BEGIN IMMEDIATE -> finalize(actual_usd, actual_tokens)
            GW->>SC: store(embedding, full_response)
        end
    end
```

## Components

### 1. Mid-Stream Stream Orchestrator (`src/llm_gateway/streaming.py`)

- **Pre-stream admission (`prepare_request`)**: executes semantic cache lookup and atomic budget reservation synchronously *before* returning FastAPI's `StreamingResponse`. This ensures exhausted budgets always return a proper `HTTP 402 Payment Required` status code instead of a late in-band SSE error.
- **Prefix tracking**: accumulates every flushed content delta in `accumulated_text`.
- **Failure classification**:
  - Failure before any content token is emitted (`ProviderError`) triggers a clean pre-token failover with zero continuation overhead.
  - Failure after 1+ tokens have been emitted (`MidStreamAbortError` from TCP reset, `httpx.RemoteProtocolError`, `ReadError`, `ReadTimeout`, malformed JSON, or EOF without `[DONE]` / `finish_reason`) triggers continuation failover.
- **Continuation prompt construction (`build_continuation_messages`)**: appends `{"role": "assistant", "content": already_generated_prefix}` followed by a concise user continuation directive instructing the fallback model to continue from the exact last character without repetition.
- **Overlap deduplication (`strip_prefix_overlap`)**: buffers a small leading window (~40 chars) from the fallback stream and removes either a full-prefix echo or a trailing-suffix overlap (up to 96 chars) before emitting to the client.
- **Reservation settlement invariant**: budget finalization and cache population run **before** yielding `data: [DONE]\n\n`, and a `finally` guard guarantees any reservation is settled or released even if the client disconnects abruptly mid-stream.

### 2. Sliding-Window Circuit Breakers & Router (`src/llm_gateway/circuit_breaker.py`)

- Maintains a per-provider bounded timestamped deque of outcomes over `circuit_window_seconds` (default `30s`).
- Trips `CLOSED` -> `OPEN` when either:
  - `consecutive_failures >= circuit_failure_threshold` (default `3`), OR
  - window sample count `>= circuit_min_samples` (`4`) and window error rate `>= 0.50`.
- Transitions `OPEN` -> `HALF_OPEN` after `current_cooldown` (`10s` base), permitting exactly **one** concurrent probe request. Probe success closes the breaker and resets cooldown; probe failure re-opens with exponential backoff up to `60s`.
- If all providers are simultaneously `OPEN`, `ordered_candidates()` fails open to the provider with the smallest remaining cooldown rather than permanently blackholing recovery traffic.

### 3. Atomic Budget Ledger (`src/llm_gateway/budget.py`)

- Backed by SQLite in `WAL` mode (`busy_timeout=5000 ms`) with explicit `BEGIN IMMEDIATE` transactions plus an intra-process mutex.
- **Data model**:
  - `user_budgets(user_id PK, limit_usd, spent_usd, reserved_usd, token_limit, spent_tokens, reserved_tokens, request_count, rejected_count, updated_at)`
  - `budget_reservations(reservation_id PK, user_id, estimated_usd, estimated_tokens, actual_usd, actual_tokens, status, created_at, finalized_at)`
- **Zero-overrun invariant**:
  - Every `reserve()` checks `spent_usd + reserved_usd + est_usd <= limit_usd` inside `BEGIN IMMEDIATE`, where `est_usd = worst_case_provider_cost(prompt_tokens, max_tokens) * 1.15`.
  - Because no two concurrent requests can observe the same uncommitted `reserved_usd`, total committed + in-flight obligations can never exceed `limit_usd`.
  - On completion, `finalize()` atomically releases `estimated_usd` and adds `min(actual_usd, limit_usd - spent_usd)`.
  - On pre-token upstream error, `release()` restores the full reservation with `$0.00` spent.

### 4. Dense-Embedding Semantic Cache (`src/llm_gateway/semantic_cache.py`)

- Uses `fastembed` (`BAAI/bge-small-en-v1.5`, 384-dim quantized ONNX) for local CPU embeddings (~5–12 ms per query).
- **Namespace isolation**: cache keys are partitioned by `sha256(system_messages)` so identical user prompts under different system instructions never collide.
- **Vectorized lookup**: stores L2-normalized `float32` vectors in an in-memory contiguous numpy matrix `M` (`N x 384`) for sub-millisecond dot-product cosine similarity (`M @ qvec`), backed by SQLite table `semantic_cache` for restart durability.
- Only caches low-temperature (`temperature <= 0.3`), non-bypassed, cleanly completed responses; enforces TTL expiration and LRU eviction at `max_entries`.

## Failure Modes & Mitigations

| Failure Mode | Detection Mechanism | Gateway Behavior |
| --- | --- | --- |
| Primary TCP RST / abort mid-stream | `httpx.RemoteProtocolError` / `ReadError` after >0 chunks | Preserves emitted prefix, trips breaker sample, continues seamlessly on `fallback_1` over same SSE stream |
| Silent premature EOF (FIN without `[DONE]`) | Stream ends with `not saw_done and finish_reason is None` | Treated as `MidStreamAbortError` if chunks emitted, else `ProviderError`; fails over cleanly |
| Upstream HTTP 429 / 500 / 503 | HTTP status `>= 400` | Marks failure on breaker, routes pre-token to next healthy provider |
| Stalled stream (hangs mid-generation) | `asyncio.wait_for` on `first_token_timeout_s` / `inter_token_timeout_s` | Aborts stalled stream and recovers on fallback provider |
| All providers exhausted | Candidate loop terminates without clean finish | Releases unused reservation (or charges partial tokens), emits SSE error frame + `[DONE]` |
| Concurrent budget race (thundering herd) | SQLite `BEGIN IMMEDIATE` write lock | Serializes check-and-reserve; excess requests get `HTTP 402` with `$0.00` overrun |
| Client disconnects mid-stream | Generator `finally` block | Settles partial spend or releases reservation immediately so `reserved_usd` never leaks |
