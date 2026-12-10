# System Design — Resilient LLM Gateway

## Overview

The Resilient LLM Gateway sits in front of multiple OpenAI-compatible upstream LLM providers and treats every upstream model call as an unreliable network dependency. It exposes a core OpenAI `/v1/chat/completions` interface (supporting non-streaming JSON and Server-Sent Events streaming) while providing four operational guarantees that naive single-provider proxies lack:

1. **Mid-stream provider kill survival**: if an upstream provider drops its TCP connection, returns a premature EOF, times out between chunks, or emits a stream error after tokens have already been flushed to the client, the gateway preserves the exact emitted prefix, fails over to the next healthy provider with continuation context, trims accidental prefix echo overlap, and finishes streaming over the **same HTTP 200 SSE connection**.
2. **Sliding-window circuit breakers & multi-provider routing**: per-provider rolling-window error tracking (`CLOSED` -> `OPEN` -> `HALF_OPEN`) with side-effect-free candidate ordering, dispatch-only single-probe acquisition (released on cancellation), exponential cooldown backoff, and EWMA time-to-first-token (TTFT) tracking.
3. **Atomic per-user USD and token budgets (SQLite WAL)**: two-phase transactional reservation (`reserve` -> `finalize` / `release`) backed by SQLite WAL `BEGIN IMMEDIATE` write locks, eliminating check-then-act race conditions under high concurrency (`HTTP 402 Payment Required`, `$0.00` overrun in the ledger). *(Single-node SQLite implementation; PostgreSQL `SELECT ... FOR UPDATE` multi-replica migration design is detailed below.)*
4. **Dense-embedding semantic cache**: local ONNX `fastembed` (`BAAI/bge-small-en-v1.5`, 384-dim) cosine similarity search (`>= 0.92`) scoped by system-prompt namespace and persisted in SQLite, serving semantically equivalent paraphrases in `87.4 ms` avg end-to-end (`70.12 ms` avg ONNX lookup, p95 `125.4 ms` in the live benchmark) at `$0.00` upstream cost.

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
        SC-->>GW: cached text (~70 ms lookup / 87 ms E2E, $0.00)
        GW-->>C: HTTP 200 SSE chunks + [DONE]
    else Cache Miss
        GW->>RT: ordered_candidates() (side-effect-free preview)
        GW->>BG: BEGIN IMMEDIATE -> reserve(worst_case_usd * 1.15)
        alt Insufficient Budget
            BG-->>GW: BudgetExhaustedError
            GW-->>C: HTTP 402 Payment Required
        else Reserved
            GW->>RT: allow_request(primary) (claims HALF_OPEN probe only at dispatch)
            GW->>P1: POST stream=true (original messages)
            P1-->>GW: SSE tokens 1..N
            GW-->>C: HTTP 200 SSE tokens 1..N (flushed immediately)
            P1--xGW: TCP abort / premature EOF / 503 mid-stream!
            GW->>RT: record_failure(primary, mid_stream=true)
            GW->>RT: next healthy candidate -> allow_request(fallback_1)
            GW->>P2: POST stream=true (messages + assistant[prefix] + continue)
            P2-->>GW: continuation tokens
            GW->>GW: strip_prefix_overlap(prefix, first_40_char_window)
            GW-->>C: remaining SSE tokens + finish_reason + [DONE]
            GW->>BG: BEGIN IMMEDIATE -> finalize(actual_usd, actual_tokens)
            GW->>SC: store(embedding, full_response)
        end
    end
```

## Components

### 1. Mid-Stream Stream Orchestrator (`src/llm_gateway/streaming.py`)

- **Pre-stream admission (`prepare_request`)**: executes semantic cache lookup and atomic budget reservation synchronously *before* returning FastAPI's `StreamingResponse`. This guarantees exhausted budgets receive an HTTP `402 Payment Required` status code instead of a late in-band SSE error.
- **Prefix tracking & active-attempt billing**: accumulates every flushed content delta in `accumulated_text` and tracks per-attempt emitted text in `active_attempt_emitted_text` so fallback token estimates do not double-count the failed primary's prefix and abrupt client disconnects still settle partial spend in `finally`.
- **Failure classification**:
  - Failure before any content token is emitted (`ProviderError`) triggers a clean pre-token failover with zero continuation overhead.
  - Failure after 1+ tokens have been emitted (`MidStreamAbortError` from TCP reset, `httpx.RemoteProtocolError`, `ReadError`, `ReadTimeout`, malformed JSON, injected stream close, or EOF without `[DONE]` / `finish_reason`) triggers continuation failover.
- **Continuation prompt construction (`build_continuation_messages`)**: appends `{"role": "assistant", "content": already_generated_prefix}` followed by a concise `user`-role continuation directive instructing the fallback model to continue from the exact last character without repetition.
- **Overlap deduplication (`strip_prefix_overlap`) & known edge cases**:
  - Buffers a leading 40-character window from the fallback stream before flushing and removes full-prefix echoes (`startswith(stripped_prefix)`) or trailing-suffix overlaps of `4..96` characters.
  - **Known limitations**: (a) because the buffer flushes at 40 chars, full-prefix echo detection only matches prefixes up to ~40 chars (late kills where a fallback restarts from scratch can echo past the window); (b) overlaps of 1–3 chars are intentionally skipped to reduce false trimming, which can allow single-character duplicates (`"sudden pp99 latency"` in `kill-02`) or missing spaces at sub-word boundaries (`"**Set Up areplication slave**"` in `kill-01`, `"cache stampedein"` in `kill-04`); (c) structured JSON / code-fence / tool-call streams are not schema-validated across a cross-model splice; and (d) emitted SSE frames currently carry the active provider's `model` ID rather than a stable gateway alias.
- **Reservation settlement invariant**: budget finalization and cache population run **before** yielding `data: [DONE]\n\n`. A `finally` guard settles partial tokens on abrupt client disconnect (and releases the full reservation if zero tokens were emitted).

### 2. Sliding-Window Circuit Breakers & Router (`src/llm_gateway/circuit_breaker.py`)

- Maintains a per-provider time-pruned `deque[OutcomeSample]` covering `circuit_window_seconds` (default `30s`; pruned on access by timestamp rather than fixed `maxlen`).
- Trips `CLOSED` -> `OPEN` when either:
  - `consecutive_failures >= circuit_failure_threshold` (default `3`), OR
  - window sample count `>= circuit_min_samples` (`4`) and window error rate `>= 0.50`.
- **Side-effect-free ordering & single-probe `HALF_OPEN` gating**:
  - `ProviderRouter.ordered_candidates()` uses side-effect-free `can_route()` so cost estimation in `prepare_request()` never consumes or leaks a `HALF_OPEN` probe slot.
  - At actual upstream dispatch in `stream_response()`, `allow_request()` transitions `OPEN` -> `HALF_OPEN` once `current_cooldown` (`10s` base) elapses and claims the single in-flight probe slot. If the coroutine is cancelled before recording an outcome, `finally` calls `release_probe()` so the slot is never leaked.
  - Probe success clears stale pre-open failure samples from the window, closes the breaker, and resets cooldown to `10s`; probe failure re-opens with exponential backoff up to `60s`.
- **Fail-open behavior**: if all providers are simultaneously `OPEN`, `ordered_candidates()` returns the soonest-recovering provider so recovery probes can proceed rather than permanently blackholing traffic. Under high concurrency during a total outage, gating fail-open to a single probe per interval is recommended to prevent thundering-herd retries.

### 3. Atomic Budget Ledger (`src/llm_gateway/budget.py`)

- **Current implementation**: SQLite in `WAL` mode (`busy_timeout=5000 ms`) with explicit `BEGIN IMMEDIATE` transactions plus an intra-process `threading.Lock`. (PostgreSQL is **not** implemented in `budget.py`; `DATABASE_URL` in `config.py` is a reserved config slot.)
- **Data model**:
  - `user_budgets(user_id PK, limit_usd, spent_usd, reserved_usd, token_limit, spent_tokens, reserved_tokens, request_count, rejected_count, updated_at)`
  - `budget_reservations(reservation_id PK, user_id, estimated_usd, estimated_tokens, actual_usd, actual_tokens, status, created_at, finalized_at)`
- **Two-phase admission & settlement**:
  - `reserve()` checks `spent_usd + reserved_usd + est_usd <= limit_usd` inside `BEGIN IMMEDIATE`, where `est_usd = worst_case_provider_cost(prompt_tokens, max_tokens) * 1.15`.
  - Under 20 concurrent requests against a `$0.000250` cap, only requests whose worst-case reservation fits are admitted simultaneously (`2/20` accepted, `$0.000056` spent = `22.4%` utilization, `18` rejected with `HTTP 402`, `$0.000000` overrun vs. baseline's `20/20` accepted and `+$0.000312` / `+124.8%` overrun).
  - `finalize()` atomically releases `estimated_usd` and adds `min(actual_usd, limit_usd - spent_usd)`. Note that capping `actual_usd` guarantees zero ledger overrun by construction; for invoice reconciliation against multi-failover prompt re-billing, production deployments should store uncapped `upstream_cost_usd` in integer micro-USD alongside a separate `overage_debt_usd` column.
  - `release()` restores the full reservation with `$0.00` spent on pre-token upstream errors.
- **Production multi-replica migration design (PostgreSQL)**:
  - Replace SQLite `BEGIN IMMEDIATE` with PostgreSQL `SELECT ... FROM user_budgets WHERE user_id = $1 FOR UPDATE` using `BIGINT` micro-USD units (eliminating float epsilon drift).
  - Add a `lease_expires_at` column and background sweeper to reclaim orphaned `reserved` rows after `SIGKILL` / pod eviction.
  - Return `HTTP 429 Too Many Requests` with `Retry-After` when admission fails due to in-flight `reserved_usd` contention (reserving `HTTP 402` for true `spent_usd >= limit_usd` exhaustion).
  - Offload synchronous DB/ONNX calls via `asyncio.to_thread()` so event-loop SSE streaming is never stalled.

### 4. Dense-Embedding Semantic Cache (`src/llm_gateway/semantic_cache.py`)

- Uses `fastembed` (`BAAI/bge-small-en-v1.5`, 384-dim quantized ONNX) for local CPU embeddings. In the live 40-request benchmark on 10-core Apple Silicon, lookup averaged `70.12 ms` and full cached SSE responses averaged `87.4 ms` (p50 `85.4 ms`, p95 `125.4 ms`) vs. `2,534.8 ms` baseline (`29.0x` speedup).
- **Namespace & lookup mechanics**:
  - Keys are partitioned by `sha256(system_messages)[:16]` and stored as L2-normalized `float32` vectors in a contiguous numpy matrix `M` (`N x 384`) persisted in SQLite `semantic_cache`.
  - Lookup computes `M @ qvec` and scans entries matching `namespace` and TTL (`created_at + ttl_seconds`). Only low-temperature (`temperature <= 0.3`), non-bypassed, cleanly completed responses are cached, with LRU eviction at `max_entries`.
- **Known production hardening items**:
  - **Tenant & parameter isolation**: include `user_id` (or tenant ID), `requested_model`, `max_tokens`, and embedder/model version in the namespace key; skip caching `finish_reason == "length"` or cross-model failover-spliced responses.
  - **Concurrency & scale**: add single-flight miss coalescing, reuse the lookup embedding inside `store()` instead of re-embedding, persist `last_access_at` updates, move `np.vstack` + embedding off the event loop, and migrate to a shared ANN/vector store (Redis Vector / pgvector) for multi-replica coherence.
  - **Precision validation**: benchmark against adversarial hard negatives (negations, numeric/length constraints) and handle multi-turn truncation past `bge-small`'s 512-token input limit.

## Failure Modes & Mitigations

| Failure Mode | Detection Mechanism | Gateway Behavior |
| --- | --- | --- |
| Primary TCP RST / abort mid-stream | `httpx.RemoteProtocolError` / `ReadError` after >0 chunks (verified via raw-TCP `transport.abort()` in integration tests) | Preserves emitted prefix, records breaker failure, continues seamlessly on `fallback_1` over the same HTTP 200 SSE stream |
| Silent premature EOF (FIN without `[DONE]`) | Stream ends with `not saw_done and finish_reason is None` | Treated as `MidStreamAbortError` if chunks emitted, else `ProviderError`; fails over cleanly |
| Upstream HTTP 429 / 500 / 503 | HTTP status `>= 400` | Marks failure on breaker, routes pre-token to next healthy provider |
| Stalled stream (hangs mid-generation) | `asyncio.wait_for` on `first_token_timeout_s` / `inter_token_timeout_s` | Aborts stalled stream and recovers on fallback provider |
| All providers exhausted | Candidate loop terminates without clean finish | Settles partial tokens (or releases reservation if 0 emitted), emits SSE error frame + `[DONE]` |
| Concurrent budget race (thundering herd) | SQLite `BEGIN IMMEDIATE` write lock | Serializes check-and-reserve; excess requests get `HTTP 402` with `$0.00` ledger overrun |
| Graceful client disconnect mid-stream | Generator `finally` block | Computes partial active-attempt token cost, settles reservation, and releases any `HALF_OPEN` probe slot |
| Process crash (`SIGKILL`) mid-stream | *Not handled in single-node SQLite prototype* | Requires reservation `lease_expires_at` TTL sweeper in production |
