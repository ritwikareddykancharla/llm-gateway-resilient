"""Render README.md and sync static UI data artifacts directly from bench/results/."""

from __future__ import annotations

import json
import pathlib
import shutil

ROOT = pathlib.Path(__file__).resolve().parents[1]
RESULTS_PATH = ROOT / "bench" / "results" / "results.json"
TRACES_JSONL_PATH = ROOT / "bench" / "results" / "live_traces.jsonl"
ARCH_SVG_SRC = ROOT / "doc" / "architecture.svg"
README_PATH = ROOT / "README.md"
UI_DIR = ROOT / "ui"


def fmt_usd(val: float) -> str:
    return f"${val:.6f}"


def fmt_ms(val: float | None) -> str:
    if val is None:
        return "n/a"
    return f"{val:.1f} ms"


def sync_ui_assets() -> None:
    """Bundle static CloudFront-ready assets under ui/ from canonical benchmark outputs."""
    data_dir = UI_DIR / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(RESULTS_PATH, data_dir / "results.json")

    if TRACES_JSONL_PATH.exists():
        traces = [
            json.loads(line)
            for line in TRACES_JSONL_PATH.read_text().splitlines()
            if line.strip()
        ]
        (data_dir / "traces.json").write_text(
            json.dumps(traces, indent=2, ensure_ascii=False) + "\n"
        )
        # Remove legacy unused copies so the static bundle stays minimal.
        (data_dir / "live_traces.jsonl").unlink(missing_ok=True)

    if ARCH_SVG_SRC.exists():
        shutil.copy2(ARCH_SVG_SRC, UI_DIR / "architecture.svg")
        (data_dir / "architecture.svg").unlink(missing_ok=True)


def render() -> str:
    r = json.loads(RESULTS_PATH.read_text())
    h = r["headline"]
    b = r["baseline"]
    g = r["resilient_gateway"]
    m = r["models"]
    env = r["environment"]
    ds = r["dataset"]
    cache_stats = g["health_snapshot"]["cache"]

    b_steady_cost = b["normal_streaming"]["cost_usd"] + b["semantic_cache_phase"]["cost_usd"]
    g_steady_cost = g["normal_streaming"]["cost_usd"] + g["semantic_cache_phase"]["cost_usd"]
    b_total_35 = b["overall_streaming"]["total_cost_usd"]
    g_total_35 = g["overall_streaming"]["total_cost_usd"]
    total_35_delta_pct = ((g_total_35 - b_total_35) / b_total_35) * 100.0

    b20 = b["budget_contention_20"]
    g20 = g["budget_contention_20"]
    b20_over_pct = (b20["overrun_usd"] / b20["limit_usd"]) * 100.0
    g20_util_pct = (g20["spent_usd"] / g20["limit_usd"]) * 100.0

    return f"""# Resilient LLM Gateway

**Design:** [doc/system_design.md](doc/system_design.md) · **API:** [doc/api.md](doc/api.md) · **Architecture Review:** [doc/fable52_review.md](doc/fable52_review.md) · **UI:** static dashboard served at `/` (FastAPI & AWS CloudFront S3 ready)

An OpenAI-compatible FastAPI LLM gateway (`/v1/chat/completions`, both non-streaming JSON and Server-Sent Events streaming) built around the assumption that upstream LLM providers drop connections mid-stream, spike in latency, and race under concurrent billing load. It ships with a naive single-provider baseline implementing the same HTTP surface, a real raw-TCP mid-stream abort integration test (`writer.transport.abort()`), a deterministic 40-request + 20-concurrent live benchmark harness, and a static animated trace explorer UI.

- **Mid-stream provider kill failover:** detects TCP aborts, premature EOFs (missing `[DONE]` / `finish_reason`), inter-token timeouts, and mid-stream upstream errors after tokens have already been flushed; preserves `already_generated_prefix`, switches to the next healthy fallback provider with continuation context, trims accidental prefix echo overlap, and finishes streaming over the **same HTTP 200 SSE connection**.
- **Multi-provider routing & sliding-window circuit breakers:** routes across live upstream models via `{r["router_endpoint"]}` (`Primary`: `{m["primary"]}`, `Fallback 1`: `{m["fallback_1"]}`, `Secondary`: `{m["secondary"]}`, `Fast Tier`: `{m["fast_tier"]}`) with per-provider rolling-window error tracking (`CLOSED` / `OPEN` / `HALF_OPEN`), side-effect-free candidate ordering with dispatch-only single-probe acquisition, exponential cooldown backoff, and EWMA TTFT telemetry.
- **Atomic per-user USD and token budgets (SQLite WAL):** two-phase transactional ledger (`reserve` -> `finalize` / `release`) using SQLite WAL `BEGIN IMMEDIATE` write locks (`GATEWAY_DB_PATH`). Exhausted budgets fail fast with `HTTP 402 Payment Required` before streaming starts, partial streams on abrupt client disconnect are settled in `finally`, and concurrent contention produces `$0.00` budget overrun. *(SQLite-only implementation; PostgreSQL `SELECT ... FOR UPDATE` for multi-replica horizontal scaling is documented as a migration design note in [`doc/system_design.md`](doc/system_design.md).)*
- **Dense-embedding semantic cache:** local ONNX embeddings via `fastembed` (`BAAI/bge-small-en-v1.5`, 384-dim, cosine `>= 0.92`) partitioned by `sha256(system_messages)` and persisted in SQLite, serving semantically paraphrased queries in `{fmt_ms(h["semantic_cache_gateway_avg_ms"])}` avg end-to-end (`{cache_stats["avg_hit_latency_ms"]:.2f} ms` avg lookup, p95 `{fmt_ms(g["semantic_cache_phase"]["hit_p95_ms"])}`) at `$0.00` upstream cost.
- **Observability & static CloudFront UI:** Prometheus text exposition at `/metrics`, structured per-request failover traces at `/v1/traces`, and a zero-build static UI under `ui/` using strictly relative asset paths (`./data/results.json`, `./data/traces.json`, `./architecture.svg`).

No agent framework is used. The router, circuit breakers, SSE orchestrator, prefix-overlap trimmer, transactional budget ledger, semantic cache, and Prometheus exposition are implemented directly in `src/llm_gateway/`.

## Architecture

![Resilient LLM Gateway architecture showing request admission, semantic cache, atomic budget ledger, circuit breaker router, live upstream models, and red dashed mid-stream failover recovery path](doc/architecture.svg)

- Editable diagram source: [`doc/architecture.excalidraw`](doc/architecture.excalidraw) (generated by [`doc/make_architecture.py`](doc/make_architecture.py))
- Low-level design, Mermaid sequence diagram, and failure modes: [`doc/system_design.md`](doc/system_design.md)
- Complete HTTP / SSE API specification: [`doc/api.md`](doc/api.md)
- Architecture & UI self-review log: [`doc/fable52_review.md`](doc/fable52_review.md)

## Quickstart

Requires [uv](https://docs.astral.sh/uv/) and Python 3.12+.

```bash
uv sync
HF_TOKEN="" uv run pytest -v                  # offline unit + real raw-TCP chaos server tests

# Start the Resilient LLM Gateway on :8000 (UI available at http://127.0.0.1:8000/)
HF_TOKEN=hf_... ENABLE_FAULT_ADMIN=1 \\
  uv run python -m llm_gateway.server --mode resilient --port 8000 --warmup

# Stream a normal request
curl -N -X POST http://127.0.0.1:8000/v1/chat/completions \\
  -H 'Content-Type: application/json' \\
  -H 'X-User-Id: demo-user' \\
  -d '{{"model":"auto","stream":true,"max_tokens":96,"messages":[{{"role":"user","content":"Explain TCP three-way handshake in two sentences."}}]}}'

# Inject a mid-stream kill on primary after 6 chunks — client still gets HTTP 200 and full answer
curl -N -X POST http://127.0.0.1:8000/v1/chat/completions \\
  -H 'Content-Type: application/json' \\
  -H 'X-User-Id: demo-user' \\
  -H 'X-Cache-Bypass: true' \\
  -H 'X-Chaos-Kill-After-Tokens: 6' \\
  -d '{{"model":"auto","stream":true,"max_tokens":120,"messages":[{{"role":"user","content":"List four steps for a zero-downtime Postgres migration."}}]}}'

# Inspect provider health, budget ledgers, traces, and Prometheus metrics
curl http://127.0.0.1:8000/v1/health
curl http://127.0.0.1:8000/v1/budgets/demo-user
curl http://127.0.0.1:8000/v1/traces?limit=5
curl http://127.0.0.1:8000/metrics
```

Pass `--mode baseline --port 8001` to run the naive single-provider baseline proxy.

### Static AWS CloudFront / S3 UI Deployment

`ui/` is completely self-contained (`index.html`, `styles.css`, `app.js`, `architecture.svg`, `data/results.json`, `data/traces.json`) and uses only relative `./` paths with zero inline event handlers:

- Set the CloudFront **Default Root Object** to `index.html`.
- Do **not** add a global `403/404 -> /index.html` SPA rewrite rule (which masks missing JSON assets with HTTP 200 HTML); serve `ui/` directly from S3 with `Cache-Control: public, max-age=300` on `data/*.json` and longer TTLs on static assets.

### Docker

```bash
HF_TOKEN=hf_... docker compose up --build gateway    # resilient gateway on :8000
HF_TOKEN=hf_... docker compose up --build baseline   # naive baseline on :8001
```

Docker is not installed on the development machine where this repository was built; `Dockerfile` and `docker-compose.yml` have **not** been built or executed.

## Live Benchmark Results

Every number below comes directly from [`bench/results/results.json`](bench/results/results.json) and [`bench/results/live_traces.jsonl`](bench/results/live_traces.jsonl) produced by running `bench/run_live_bench.py` against live Hugging Face Router endpoints (no mocked completions; mid-stream kills are injected client-side by closing the upstream HTTP stream after 6–7 chunks, while real raw-TCP `transport.abort()` is verified in [`tests/integration/test_tcp_chaos.py`](tests/integration/test_tcp_chaos.py)).

- **Recorded:** `{r["recorded_at_utc"]}`
- **Execution mode:** Live upstream inference via `{r["router_endpoint"]}` (`{m["primary"]}` -> `{m["fallback_1"]}`); mid-stream kills injected after 6–7 real tokens via `X-Chaos-Kill-After-Tokens`
- **Host:** `{env["platform"]}`, Python `{env["python"]}`, `{env["cpu_count"]}` logical CPUs
- **Dataset:** `{ds["dataset_id"]}` (`seed={ds["seed"]}`, generated by `bench/gen_dataset.py`): `{ds["counts"]["normal"]}` normal streaming queries, `{ds["counts"]["semantic_paraphrase"]}` semantically paraphrased queries, `{ds["counts"]["mid_stream_kill"]}` deliberately killed mid-stream primary connections, and `{ds["counts"]["budget_probe"]}` concurrent over-budget probes (`{ds["counts"]["total"]}` requests total), plus a dedicated 20-concurrent-request budget contention stress wave.
- **Embedder:** `{r["embedder"]}`

| Metric | Baseline (Single-Provider Proxy) | Resilient LLM Gateway | Measured Delta & Context |
| --- | ---: | ---: | --- |
| **Mid-stream kill survival (10 live kills)** | {b["mid_stream_kill_phase"]["survived_http_200"]}/{b["mid_stream_kill_phase"]["count"]} ({h["mid_stream_kill_survival_baseline_pct"]:.1f}%) | **{g["mid_stream_kill_phase"]["survived_http_200"]}/{g["mid_stream_kill_phase"]["count"]} ({h["mid_stream_kill_survival_gateway_pct"]:.1f}%)** | All 10 finished HTTP 200 + `[DONE]` (`3 stop` / `7 length`); avg fallback recovery `{fmt_ms(g["mid_stream_kill_phase"]["avg_recovery_ms"])}` |
| **Semantic cache hit rate (10 paraphrases)** | 0/10 (0.0%) | **{g["semantic_cache_phase"]["hits"]}/{g["semantic_cache_phase"]["count"]} ({h["semantic_cache_hit_rate_pct"]:.1f}%)** | Mean cosine similarity `{g["semantic_cache_phase"]["avg_similarity"]:.4f}` (threshold `>= 0.92`) |
| **Paraphrase query latency (avg / p50 / p95)** | {fmt_ms(h["semantic_cache_baseline_avg_ms"])} avg | **{fmt_ms(h["semantic_cache_gateway_avg_ms"])} avg** (p50 {fmt_ms(g["semantic_cache_phase"]["hit_p50_ms"])} / p95 {fmt_ms(g["semantic_cache_phase"]["hit_p95_ms"])}) | **{h["semantic_cache_speedup_x"]}x faster** (`{cache_stats["avg_hit_latency_ms"]:.2f} ms` avg ONNX lookup) at `$0.00` upstream cost |
| **Steady-state upstream cost (15 normal + 10 paraphrases)** | {fmt_usd(b_steady_cost)} | **{fmt_usd(g_steady_cost)}** | **{h["steady_state_cost_savings_pct"]:.1f}% cost savings** (driven by 10/25 paraphrase workload mix) |
| **Whole-workload upstream cost (all 35 streams incl. 10 kills)** | {fmt_usd(b_total_35)} | **{fmt_usd(g_total_35)}** | **+{total_35_delta_pct:.1f}%** because gateway pays to finish all 10 killed streams (`$0.001024` vs `$0.000192`) |
| **Budget contention: 20 concurrent requests (limit {fmt_usd(g20["limit_usd"])})** | {b20["accepted_200"]}/20 ok · spent {fmt_usd(b20["spent_usd"])} (**+{b20_over_pct:.1f}% overrun**) | **{g20["accepted_200"]}/20 ok ({g20["rejected_402"]} x 402)** · spent {fmt_usd(g20["spent_usd"])} ({g20_util_pct:.1f}% util, **$0.000000 overrun**) | `BEGIN IMMEDIATE` eliminates double-spend; conservative worst-case reservations limit simultaneous admission |
| **Budget contention: 5 concurrent probes (limit {fmt_usd(g["budget_5_probes"]["limit_usd"])})** | {b["budget_5_probes"]["accepted_200"]}/5 ok · overrun {fmt_usd(b["budget_5_probes"]["overrun_usd"])} | **{g["budget_5_probes"]["accepted_200"]}/5 ok ({g["budget_5_probes"]["rejected_402"]} x 402)** · overrun **$0.000000** | Worst-case reservation (`$0.000165`) exceeds `$0.000160` limit -> all 5 rejected pre-dispatch |
| **Overall streaming completion (35 streams)** | {b["overall_streaming"]["succeeded"]}/{b["overall_streaming"]["count"]} ({b["overall_streaming"]["success_rate_pct"]:.1f}%) | **{g["overall_streaming"]["succeeded"]}/{g["overall_streaming"]["count"]} ({g["overall_streaming"]["success_rate_pct"]:.1f}%)** | Zero truncated client streams |
| **Normal-15 TTFT p50 / p95 (cache-miss live inference)** | {fmt_ms(b["normal_streaming"]["ttft_p50_ms"])} / {fmt_ms(b["normal_streaming"]["ttft_p95_ms"])} | {fmt_ms(g["normal_streaming"]["ttft_p50_ms"])} / {fmt_ms(g["normal_streaming"]["ttft_p95_ms"])} | Sequential single run (`n=15`); baseline `norm-01` had a `6,750.3 ms` cold start |
| **Overall-35 TTFT p50 / p95 (incl. 10 cache hits on gateway)** | {fmt_ms(h["ttft_p50_baseline_ms"])} / {fmt_ms(h["ttft_p95_baseline_ms"])} | {fmt_ms(h["ttft_p50_gateway_ms"])} / {fmt_ms(h["ttft_p95_gateway_ms"])} | Noisy (`n=35`, sequential, cold-start outlier + 10 cache hits on gateway) |

### Reproducing the Live Benchmark

```bash
uv run python bench/gen_dataset.py           # regenerates bench/dataset/workload.json (seed=20261209)
HF_TOKEN=hf_... uv run python bench/run_live_bench.py
uv run python bench/render_readme.py         # rewrites README.md and syncs ui/data/* + ui/architecture.svg
```

### Reading the Results Honestly

- **Survival definition & real seam defects:** "Survival" means the client received `HTTP 200`, a terminal `finish_reason` (`3 stop`, `7 length` under the benchmark's `max_tokens=140`), and `data: [DONE]` over the same SSE connection. Inspecting `bench/results/live_traces.jsonl` reveals real cross-model splice defects on several trials: `kill-01` (`"1. **Set Up areplication slave**"` — missing space), `kill-02` (`"sudden pp99 latency"` — duplicated `p` because `strip_prefix_overlap` requires `k > 3`), `kill-04` (`"cache stampedein"`), `kill-08` (`"lease timeoutsstill"`), and `kill-10` (`"canary rolloutinvolves"`).
- **Failure injection vs. real TCP abort:** In the live HF Router run, the gateway injects kills by closing the upstream HTTP response after 6–7 real chunks (`providers.py:278`, reason `injected_mid_stream_kill_after_6_chunks`). Real raw-TCP `writer.transport.abort()` mid-stream drops are tested offline in `tests/integration/test_tcp_chaos.py`. Also note `n=10` in a single run gives a one-sided 95% Clopper-Pearson lower bound of ~74% (~69% two-sided), and the baseline is a single-shot proxy (not a retry-from-scratch client). Live results were recorded on the baseline commit (`e90d3a2`) prior to the post-review P0 breaker/disconnect fixes.
- **Why whole-workload cost is higher (+{total_35_delta_pct:.1f}%) while steady-state cost is lower (-{h["steady_state_cost_savings_pct"]:.1f}%):** On the 10 killed streams, the baseline dies after 6–7 chunks (`$0.000192`) while the gateway pays for the partial primary stream plus the fallback continuation (`$0.001024`). Meanwhile, the `39.4%` steady-state savings reflects the 10-of-25 paraphrase workload mix (`$0.001055 -> $0.000639`, `-$0.000416`; baseline paraphrase phase alone cost `$0.000397`, and the cache's internal `estimated_saved_usd` sums original cached query costs at `$0.000434`).
- **Circuit breaker was not tripped during the live benchmark:** Before each of the 10 mid-stream kill probes, `bench/run_live_bench.py` resets the primary circuit breaker (`DELETE /admin/faults`) so all 10 trials exercise the live primary-kill -> continuation-failover path (`state_transitions: 0` across all 4 providers in `results.json`; `secondary` and `fast_tier` had `0` live requests). Circuit-breaker `CLOSED -> OPEN -> HALF_OPEN -> CLOSED` transitions, exponential backoff, and side-effect-free `ordered_candidates()` routing are verified deterministically in `tests/unit/test_circuit_breaker.py`.
- **Measured ONNX cache latency vs. idle microbenchmarks:** In the live benchmark, `BAAI/bge-small-en-v1.5` (12-layer 384-dim ONNX) averaged `{cache_stats["avg_hit_latency_ms"]:.2f} ms` lookup and `{fmt_ms(h["semantic_cache_gateway_avg_ms"])}` end-to-end SSE delivery (p50 `{fmt_ms(g["semantic_cache_phase"]["hit_p50_ms"])}`, p95 `{fmt_ms(g["semantic_cache_phase"]["hit_p95_ms"])}`), and every cacheable miss also pays the ~40–70 ms embedding cost. A smaller Model2Vec embedder (`minishlab/potion-base-8M`) ran in `0.06 ms` during offline profiling but scored only `0.77–0.91` on the same 10 paraphrases (failing `>= 0.92`).

## Engineering Trade-offs

- **Cross-model continuation & overlap window:** Resuming an interrupted `Qwen2.5-72B-Instruct` stream on `Llama-3.3-70B-Instruct` keeps the HTTP 200 SSE connection alive, but cross-model continuation is not byte-identical. `strip_prefix_overlap()` buffers 40 characters from the fallback before flushing and strips overlaps of `4..96` characters; because the flush threshold is 40 characters, full-prefix echo matching only catches prefixes up to ~40 characters (covering 9 of the 10 early kills at 13–37 chars, while `kill-07` had a 51-char prefix), and 1–3 character seam overlaps (`"pp99"`) or missing boundary spaces (`"areplication"`) can pass through. The continuation directive is appended as a `user` message (billed as input tokens) rather than provider-specific assistant prefill.
- **Conservative worst-case budget reservations & hard-cap accounting:** `prepare_request()` reserves `max_provider_cost(prompt_tokens, max_tokens) * 1.15` across candidate providers. In the 20-concurrent wave (`$0.000250` cap), this admits only `2/20` simultaneous requests (`$0.000056` spent = `22.4%` utilization) and rejects 18 with `HTTP 402` (a production multi-tenant gateway should distinguish reservation contention with `HTTP 429 + Retry-After` from true exhausted spend `HTTP 402`). Note also that `finalize()` caps committed `actual_usd` at `limit_usd - spent_usd`, so `overrun_usd` is guaranteed `0.0` in the ledger; for prompt-heavy multi-failover retries that re-bill input tokens across attempts, a production billing system must record uncapped actual upstream spend alongside a separate reconciliation-debt column.
- **Semantic cache precision & isolation scope:** Cosine `>= 0.92` on `BAAI/bge-small-en-v1.5` hit `10/10` paraphrases, while unexpanded domain acronyms (`"MVCC"` vs `"Multi-Version Concurrency Control"`, `0.8376`) miss cleanly. Precision against adversarial hard negatives (e.g., `"enable"` vs `"disable"`, `"2 sentences"` vs `"5 sentences"`) has not been benchmarked. Cache lookup is partitioned by `sha256(system_messages)` only (not `user_id`, `model`, or `max_tokens`), is enabled by default at `temperature <= 0.3` (gateway default `0.2`), and is disabled on `X-Cache-Bypass: true`.
- **SQLite WAL single-node design:** `BEGIN IMMEDIATE` serializes budget reservations cleanly on a single node with zero external infrastructure. For multi-replica horizontal deployments, `AtomicBudgetStore` must move to PostgreSQL (`SELECT ... FOR UPDATE` on a shared ledger with integer micro-USD columns and a reservation lease TTL sweeper) and `SemanticCache` must move to a shared vector store (e.g., Redis/pgvector) with single-flight miss coalescing.
- **Circuit breaker fail-open:** When every provider breaker is simultaneously `OPEN`, `ProviderRouter.ordered_candidates()` returns the soonest-recovering provider so traffic can probe recovery rather than blackholing indefinitely (at the cost of potential thundering-herd probes under full-fleet outage unless gated to a single in-flight probe).

## Limitations and What Was Not Verified

- **SQLite-only persistence (no PostgreSQL driver implemented):** `GatewayConfig.database_url` reads `DATABASE_URL`, but `AtomicBudgetStore` currently implements only SQLite WAL; PostgreSQL `SELECT ... FOR UPDATE` is a design note, not an implemented backend.
- **No tenant isolation or auth:** `X-User-Id` is self-asserted, `PUT /v1/budgets/{{user_id}}` has no authentication, and the semantic cache namespace does not include `user_id`, `requested_model`, or `max_tokens` (so cross-user paraphrase hits are possible in shared deployments).
- **Subset of OpenAI API surface:** `ChatCompletionRequest` omits `tools`, `response_format`, `stop`, and `seed` (extra fields are ignored by Pydantic rather than rejected with `400`), and JSON/code-fence mid-stream splice validation is not implemented.
- **No crash-recovery lease sweeper or async threadpool offload:** Orphaned `reserved` rows after `SIGKILL` require manual reset; synchronous ONNX embedding (~70 ms) and SQLite writes currently execute on the FastAPI event loop, and `SemanticCache.store()` performs an `O(N)` `np.vstack` rebuild under a lock without single-flight deduplication.
- **Unbuilt Docker artifacts & single live run:** `Dockerfile` and `docker-compose.yml` are unbuilt/untested (Docker is not installed on the build host). The live benchmark is a single sequential run (`n=40` + 20-concurrent wave); upstream tail latency (`ttft_p95`) reflects live internet and HF Router queue variance.

## Repository Layout

```text
src/llm_gateway/             app, config, circuit_breaker, providers, streaming, budget,
                             semantic_cache, metrics, server
src/llm_gateway/baseline/    naive single-provider baseline proxy
tests/unit/                  circuit breaker (incl. half-open probe leak regression), atomic budget,
                             semantic cache, overlap tests
tests/integration/           real raw-TCP local chaos server (writer.transport.abort() mid-stream,
                             client disconnect partial-token billing)
bench/                       gen_dataset.py, run_live_bench.py, render_readme.py, dataset/, results/
ui/                          CloudFront-ready static dashboard (index.html, styles.css, app.js,
                             architecture.svg, data/results.json, data/traces.json)
doc/                         system_design.md, api.md, fable52_review.md, architecture.excalidraw,
                             architecture.svg, make_architecture.py, excal.py
Dockerfile  docker-compose.yml  pyproject.toml  .github/workflows/ci.yml
```

## License

MIT
"""


def main() -> None:
    sync_ui_assets()
    README_PATH.write_text(render())
    print(f"Synced UI assets to {UI_DIR} and wrote {README_PATH}")


if __name__ == "__main__":
    main()
