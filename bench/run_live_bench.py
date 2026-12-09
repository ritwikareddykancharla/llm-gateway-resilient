"""Run the 100% live 40-request + 20-concurrent-budget benchmark against Hugging Face Router.

Requires HF_TOKEN in the environment. Makes real HTTP/SSE calls to live models:
  - Primary:    Qwen/Qwen2.5-72B-Instruct
  - Fallback 1: meta-llama/Llama-3.3-70B-Instruct
  - Secondary:  deepseek-ai/DeepSeek-V3
  - Fast tier:  meta-llama/Llama-3.1-8B-Instruct

Usage:
    HF_TOKEN=... uv run python bench/run_live_bench.py
"""

from __future__ import annotations

import asyncio
import datetime
import json
import os
import pathlib
import platform
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from typing import Any

import httpx

ROOT = pathlib.Path(__file__).resolve().parents[1]
DATASET_PATH = ROOT / "bench" / "dataset" / "workload.json"
RESULTS_DIR = ROOT / "bench" / "results"
UI_DATA_DIR = ROOT / "ui" / "data"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    k = (len(s) - 1) * (pct / 100.0)
    f = int(k)
    c = min(f + 1, len(s) - 1)
    if f == c:
        return round(s[f], 2)
    return round(s[f] + (s[c] - s[f]) * (k - f), 2)


async def _wait_for_health(base_url: str, timeout_s: float = 45.0) -> None:
    deadline = time.monotonic() + timeout_s
    async with httpx.AsyncClient(timeout=5.0) as client:
        while time.monotonic() < deadline:
            try:
                r = await client.get(f"{base_url}/health")
                if r.status_code == 200:
                    return
            except Exception:
                pass
            await asyncio.sleep(0.3)
    raise RuntimeError(f"Server at {base_url} did not become healthy within {timeout_s}s")


async def _send_one_request(
    client: httpx.AsyncClient,
    base_url: str,
    item: dict[str, Any],
    *,
    system_name: str,
) -> dict[str, Any]:
    headers: dict[str, str] = {"X-User-Id": item["user_id"]}
    if item.get("bypass_cache"):
        headers["X-Cache-Bypass"] = "true"
    if item.get("kill_after_tokens") is not None:
        headers["X-Chaos-Kill-After-Tokens"] = str(item["kill_after_tokens"])
        headers["X-Chaos-Kill-Provider"] = "primary"

    payload = {
        "model": item.get("model", "auto"),
        "messages": item["messages"],
        "max_tokens": item["max_tokens"],
        "temperature": item.get("temperature", 0.1),
        "stream": item["stream"],
    }

    t0 = time.perf_counter()
    ttft_ms: float | None = None
    text = ""
    chunks = 0
    saw_done = False
    saw_error = False
    error_msg: str | None = None
    finish_reason: str | None = None
    gateway_meta: dict[str, Any] = {}
    usage: dict[str, int] = {}
    http_status = 0
    cache_header = "miss"
    request_id = ""

    if item["stream"]:
        try:
            async with client.stream(
                "POST",
                f"{base_url}/v1/chat/completions",
                headers=headers,
                json=payload,
            ) as resp:
                http_status = resp.status_code
                cache_header = resp.headers.get("x-gateway-cache", "miss")
                request_id = resp.headers.get("x-gateway-request-id", "")
                if http_status != 200:
                    raw_body = (await resp.aread()).decode("utf-8", errors="replace")[:300]
                    error_msg = raw_body
                else:
                    async for line in resp.aiter_lines():
                        s = line.strip()
                        if not s.startswith("data:"):
                            continue
                        raw = s[5:].strip()
                        if raw == "[DONE]":
                            saw_done = True
                            break
                        obj = json.loads(raw)
                        if "error" in obj:
                            saw_error = True
                            error_msg = str(obj["error"])
                            continue
                        if "usage" in obj and obj["usage"]:
                            usage = obj["usage"]
                        if "x_gateway" in obj and obj["x_gateway"]:
                            gateway_meta.update(obj["x_gateway"])
                        choices = obj.get("choices") or []
                        if choices:
                            c = (choices[0].get("delta") or {}).get("content")
                            if c:
                                if ttft_ms is None:
                                    ttft_ms = (time.perf_counter() - t0) * 1000.0
                                text += c
                                chunks += 1
                            if choices[0].get("finish_reason"):
                                finish_reason = choices[0]["finish_reason"]
        except Exception as exc:
            saw_error = True
            error_msg = f"{type(exc).__name__}: {exc}"
    else:
        try:
            resp = await client.post(
                f"{base_url}/v1/chat/completions",
                headers=headers,
                json=payload,
            )
            http_status = resp.status_code
            cache_header = resp.headers.get("x-gateway-cache", "miss")
            request_id = resp.headers.get("x-gateway-request-id", "")
            if http_status == 200:
                body = resp.json()
                ttft_ms = (time.perf_counter() - t0) * 1000.0
                text = body["choices"][0]["message"]["content"]
                finish_reason = body["choices"][0].get("finish_reason", "stop")
                usage = body.get("usage") or {}
                gateway_meta = body.get("x_gateway") or {}
                saw_done = True
                chunks = 1
            else:
                error_msg = resp.text[:300]
        except Exception as exc:
            saw_error = True
            error_msg = f"{type(exc).__name__}: {exc}"

    total_ms = (time.perf_counter() - t0) * 1000.0
    succeeded = (
        http_status == 200
        and saw_done
        and not saw_error
        and finish_reason in ("stop", "length")
        and len(text.strip()) > 0
    )

    return {
        "system": system_name,
        "workload_id": item["id"],
        "category": item["category"],
        "user_id": item["user_id"],
        "request_id": request_id,
        "stream": item["stream"],
        "http_status": http_status,
        "succeeded": succeeded,
        "saw_done": saw_done,
        "saw_error": saw_error,
        "finish_reason": finish_reason,
        "cache_hit": cache_header == "hit" or gateway_meta.get("cache") == "hit",
        "cache_similarity": gateway_meta.get("similarity")
        or gateway_meta.get("cache_similarity")
        or 0.0,
        "mid_stream_recovered": bool(gateway_meta.get("mid_stream_recovered", False)),
        "provider": gateway_meta.get("provider"),
        "ttft_ms": round(ttft_ms, 2) if ttft_ms is not None else None,
        "total_ms": round(total_ms, 2),
        "chunks": chunks,
        "prompt_tokens": int(usage.get("prompt_tokens", 0)),
        "completion_tokens": int(usage.get("completion_tokens", 0)),
        "cost_usd": float(gateway_meta.get("cost_usd", 0.0)),
        "response_chars": len(text),
        "response_preview": text[:220],
        "prompt_preview": item["messages"][-1]["content"][:140],
        "error": error_msg,
    }


async def _run_suite_for_system(
    *,
    system_name: str,
    base_url: str,
    dataset: dict[str, Any],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    records: list[dict[str, Any]] = []
    server_traces_by_id: dict[str, dict[str, Any]] = {}

    async with httpx.AsyncClient(timeout=60.0) as client:
        # Configure generous budget for main workload and tight budget for 5-probe contention.
        await client.put(
            f"{base_url}/v1/budgets/bench-main",
            json={"limit_usd": 1.0, "reset_spent": True},
        )
        await client.put(
            f"{base_url}/v1/budgets/bench-tight-5",
            json={"limit_usd": 0.00016, "reset_spent": True},
        )

        reqs = dataset["requests"]
        normal_reqs = [r for r in reqs if r["category"] == "normal"]
        cache_reqs = [r for r in reqs if r["category"] == "semantic_paraphrase"]
        kill_reqs = [r for r in reqs if r["category"] == "mid_stream_kill"]
        budget_reqs = [r for r in reqs if r["category"] == "budget_probe"]

        print(f"\n[{system_name}] Phase 1/5: 15 normal streaming requests...")
        for item in normal_reqs:
            rec = await _send_one_request(client, base_url, item, system_name=system_name)
            records.append(rec)
            print(
                f"  {item['id']} http={rec['http_status']} ok={rec['succeeded']} "
                f"ttft={rec['ttft_ms']}ms total={rec['total_ms']}ms"
            )

        print(f"[{system_name}] Phase 2/5: 10 semantically paraphrased cache-hit queries...")
        for item in cache_reqs:
            rec = await _send_one_request(client, base_url, item, system_name=system_name)
            records.append(rec)
            print(
                f"  {item['id']} cache={rec['cache_hit']} sim={rec['cache_similarity']} "
                f"ttft={rec['ttft_ms']}ms total={rec['total_ms']}ms"
            )

        print(f"[{system_name}] Phase 3/5: 10 deliberately killed mid-stream primary connections...")
        for item in kill_reqs:
            # Reset breakers before each independent kill trial so every trial exercises live
            # primary streaming -> mid-stream kill -> fallback continuation recovery.
            await client.delete(f"{base_url}/admin/faults")
            rec = await _send_one_request(client, base_url, item, system_name=system_name)
            records.append(rec)
            print(
                f"  {item['id']} http={rec['http_status']} ok={rec['succeeded']} "
                f"recovered={rec['mid_stream_recovered']} chunks={rec['chunks']} "
                f"total={rec['total_ms']}ms"
            )

        print(f"[{system_name}] Phase 4/5: 5 concurrent over-budget probes (limit=$0.00016)...")
        budget_5_results = await asyncio.gather(
            *(
                _send_one_request(client, base_url, item, system_name=system_name)
                for item in budget_reqs
            )
        )
        records.extend(budget_5_results)
        b5_snap = (await client.get(f"{base_url}/v1/budgets/bench-tight-5")).json()
        print(
            f"  5-probe statuses={[r['http_status'] for r in budget_5_results]} "
            f"spent=${b5_snap['spent_usd']:.6f} limit=${b5_snap['limit_usd']:.6f} "
            f"overrun=${b5_snap['overrun_usd']:.6f}"
        )

        # Fetch server traces for the 40-request workload so we enrich cost & failover details.
        traces_resp = (await client.get(f"{base_url}/v1/traces?limit=200")).json()["traces"]
        for t in traces_resp:
            server_traces_by_id[t["request_id"]] = t

        for rec in records:
            st = server_traces_by_id.get(rec["request_id"])
            if st:
                rec["cost_usd"] = float(st.get("cost_usd", rec["cost_usd"]))
                rec["providers_tried"] = st.get("providers_tried", [])
                rec["models_tried"] = st.get("models_tried", [])
                rec["final_provider"] = st.get("final_provider")
                rec["final_model"] = st.get("final_model")
                rec["failover_events"] = st.get("failover_events", [])
                rec["cache_similarity"] = float(
                    st.get("cache_similarity", rec["cache_similarity"])
                )
                rec["cache_lookup_ms"] = float(st.get("cache_lookup_ms", 0.0))
                rec["prompt_tokens"] = int(st.get("prompt_tokens", rec["prompt_tokens"]))
                rec["completion_tokens"] = int(
                    st.get("completion_tokens", rec["completion_tokens"])
                )

        # Phase 5: Dedicated 20-concurrent-request budget contention stress wave.
        print(
            f"[{system_name}] Phase 5/5: 20 concurrent budget contention requests "
            f"(limit=$0.00025)..."
        )
        await client.delete(f"{base_url}/admin/faults")
        await client.put(
            f"{base_url}/v1/budgets/bench-stress-20",
            json={"limit_usd": 0.00025, "reset_spent": True},
        )
        stress_items = [
            {
                "id": f"stress20-{i + 1:02d}",
                "category": "budget_contention_20",
                "user_id": "bench-stress-20",
                "stream": False,
                "max_tokens": 90,
                "temperature": 0.1,
                "bypass_cache": True,
                "kill_after_tokens": None,
                "messages": [
                    {"role": "system", "content": "Reply in two short sentences."},
                    {
                        "role": "user",
                        "content": f"Name one concrete failure mode #{i + 1} in distributed KV stores.",
                    },
                ],
            }
            for i in range(20)
        ]
        stress_results = await asyncio.gather(
            *(
                _send_one_request(client, base_url, item, system_name=system_name)
                for item in stress_items
            )
        )
        b20_snap = (await client.get(f"{base_url}/v1/budgets/bench-stress-20")).json()
        print(
            f"  20-concurrent: 200s={sum(1 for r in stress_results if r['http_status'] == 200)} "
            f"402s={sum(1 for r in stress_results if r['http_status'] == 402)} "
            f"spent=${b20_snap['spent_usd']:.6f} limit=${b20_snap['limit_usd']:.6f} "
            f"overrun=${b20_snap['overrun_usd']:.6f}"
        )

        health_snap = (await client.get(f"{base_url}/v1/health")).json()
        main_budget_snap = (await client.get(f"{base_url}/v1/budgets/bench-main")).json()

    # Aggregate metrics cleanly from recorded real observations.
    norm_r = [r for r in records if r["category"] == "normal"]
    cache_r = [r for r in records if r["category"] == "semantic_paraphrase"]
    kill_r = [r for r in records if r["category"] == "mid_stream_kill"]
    b5_r = [r for r in records if r["category"] == "budget_probe"]

    stream_records = norm_r + cache_r + kill_r
    ttfts = [r["ttft_ms"] for r in stream_records if r["ttft_ms"] is not None]
    totals = [r["total_ms"] for r in stream_records]
    cache_latencies = [r["total_ms"] for r in cache_r]
    cache_hit_latencies = [r["total_ms"] for r in cache_r if r["cache_hit"]]
    kill_recovery_ms = [
        ev["recovery_ms"]
        for r in kill_r
        for ev in r.get("failover_events", [])
        if ev.get("recovery_ms") is not None
    ]

    non_budget_cost = sum(r["cost_usd"] for r in stream_records)
    cache_phase_cost = sum(r["cost_usd"] for r in cache_r)

    summary = {
        "system": system_name,
        "workload_requests": len(records),
        "normal_streaming": {
            "count": len(norm_r),
            "succeeded": sum(1 for r in norm_r if r["succeeded"]),
            "ttft_p50_ms": _percentile([r["ttft_ms"] for r in norm_r if r["ttft_ms"]], 50),
            "ttft_p95_ms": _percentile([r["ttft_ms"] for r in norm_r if r["ttft_ms"]], 95),
            "total_p50_ms": _percentile([r["total_ms"] for r in norm_r], 50),
            "cost_usd": round(sum(r["cost_usd"] for r in norm_r), 6),
        },
        "semantic_cache_phase": {
            "count": len(cache_r),
            "hits": sum(1 for r in cache_r if r["cache_hit"]),
            "hit_rate_pct": round(
                100.0 * sum(1 for r in cache_r if r["cache_hit"]) / max(1, len(cache_r)), 1
            ),
            "avg_latency_ms": round(statistics.mean(cache_latencies), 2) if cache_latencies else 0.0,
            "hit_p50_ms": _percentile(cache_hit_latencies, 50),
            "hit_p95_ms": _percentile(cache_hit_latencies, 95),
            "avg_similarity": round(
                statistics.mean([r["cache_similarity"] for r in cache_r if r["cache_hit"]]), 4
            )
            if any(r["cache_hit"] for r in cache_r)
            else 0.0,
            "cost_usd": round(cache_phase_cost, 6),
        },
        "mid_stream_kill_phase": {
            "count": len(kill_r),
            "survived_http_200": sum(1 for r in kill_r if r["succeeded"]),
            "survival_rate_pct": round(
                100.0 * sum(1 for r in kill_r if r["succeeded"]) / max(1, len(kill_r)), 1
            ),
            "aborted_or_truncated": sum(1 for r in kill_r if not r["succeeded"]),
            "avg_recovery_ms": round(statistics.mean(kill_recovery_ms), 2)
            if kill_recovery_ms
            else None,
            "cost_usd": round(sum(r["cost_usd"] for r in kill_r), 6),
        },
        "budget_5_probes": {
            "count": len(b5_r),
            "accepted_200": sum(1 for r in b5_r if r["http_status"] == 200),
            "rejected_402": sum(1 for r in b5_r if r["http_status"] == 402),
            "limit_usd": b5_snap["limit_usd"],
            "spent_usd": b5_snap["spent_usd"],
            "overrun_usd": b5_snap["overrun_usd"],
        },
        "budget_contention_20": {
            "concurrency": 20,
            "accepted_200": sum(1 for r in stress_results if r["http_status"] == 200),
            "rejected_402": sum(1 for r in stress_results if r["http_status"] == 402),
            "other_status": sum(
                1 for r in stress_results if r["http_status"] not in (200, 402)
            ),
            "limit_usd": b20_snap["limit_usd"],
            "spent_usd": b20_snap["spent_usd"],
            "overrun_usd": b20_snap["overrun_usd"],
        },
        "overall_streaming": {
            "count": len(stream_records),
            "succeeded": sum(1 for r in stream_records if r["succeeded"]),
            "success_rate_pct": round(
                100.0 * sum(1 for r in stream_records if r["succeeded"]) / max(1, len(stream_records)),
                1,
            ),
            "ttft_p50_ms": _percentile(ttfts, 50),
            "ttft_p95_ms": _percentile(ttfts, 95),
            "total_p50_ms": _percentile(totals, 50),
            "total_p95_ms": _percentile(totals, 95),
            "total_cost_usd": round(non_budget_cost, 6),
        },
        "main_budget_snapshot": main_budget_snap,
        "health_snapshot": health_snap,
    }
    return summary, records


def _start_server(mode: str, port: int, db_path: str) -> subprocess.Popen:
    cmd = [
        sys.executable,
        "-m",
        "llm_gateway.server",
        "--mode",
        mode,
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--db-path",
        db_path,
        "--embedder",
        "fastembed",
        "--enable-fault-admin",
    ]
    if mode == "resilient":
        cmd.append("--warmup")
    env = dict(os.environ)
    env["ENABLE_FAULT_ADMIN"] = "1"
    return subprocess.Popen(
        cmd,
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )


async def main() -> None:
    if not os.environ.get("HF_TOKEN"):
        raise SystemExit("ERROR: HF_TOKEN environment variable is required for live benchmarks.")

    dataset = json.loads(DATASET_PATH.read_text())
    tmp_dir = pathlib.Path(tempfile.mkdtemp(prefix="llm_gw_bench_"))
    base_port = _free_port()
    res_port = _free_port()

    base_proc = _start_server("baseline", base_port, str(tmp_dir / "baseline.db"))
    res_proc = _start_server("resilient", res_port, str(tmp_dir / "resilient.db"))

    try:
        print(f"Waiting for baseline (:{base_port}) and resilient (:{res_port}) servers...")
        await _wait_for_health(f"http://127.0.0.1:{base_port}")
        await _wait_for_health(f"http://127.0.0.1:{res_port}")
        print("Both servers healthy (fastembed ONNX warmed up).")

        base_summary, base_traces = await _run_suite_for_system(
            system_name="baseline",
            base_url=f"http://127.0.0.1:{base_port}",
            dataset=dataset,
        )
        res_summary, res_traces = await _run_suite_for_system(
            system_name="resilient_gateway",
            base_url=f"http://127.0.0.1:{res_port}",
            dataset=dataset,
        )

        # Compute headline comparisons directly from live observations.
        base_cache_ms = base_summary["semantic_cache_phase"]["avg_latency_ms"]
        gw_cache_ms = res_summary["semantic_cache_phase"]["avg_latency_ms"]
        cache_speedup = round(base_cache_ms / gw_cache_ms, 1) if gw_cache_ms > 0 else 0.0

        # Cost savings on normal + semantic paraphrase traffic (25 steady-state requests).
        base_steady_cost = (
            base_summary["normal_streaming"]["cost_usd"]
            + base_summary["semantic_cache_phase"]["cost_usd"]
        )
        gw_steady_cost = (
            res_summary["normal_streaming"]["cost_usd"]
            + res_summary["semantic_cache_phase"]["cost_usd"]
        )
        steady_cost_savings_pct = (
            round(100.0 * (base_steady_cost - gw_steady_cost) / base_steady_cost, 1)
            if base_steady_cost > 0
            else 0.0
        )

        results = {
            "recorded_at_utc": datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "execution_mode": "100% live upstream models via Hugging Face Router (ZERO simulated numbers)",
            "router_endpoint": "https://router.huggingface.co/v1/chat/completions",
            "models": {
                "primary": "Qwen/Qwen2.5-72B-Instruct",
                "fallback_1": "meta-llama/Llama-3.3-70B-Instruct",
                "secondary": "deepseek-ai/DeepSeek-V3",
                "fast_tier": "meta-llama/Llama-3.1-8B-Instruct",
            },
            "embedder": "fastembed:BAAI/bge-small-en-v1.5 (384-dim ONNX, cosine >= 0.92)",
            "environment": {
                "platform": platform.platform(),
                "python": platform.python_version(),
                "cpu_count": os.cpu_count(),
            },
            "dataset": {
                "dataset_id": dataset["dataset_id"],
                "seed": dataset["seed"],
                "counts": dataset["counts"],
            },
            "methodology_notes": [
                "All 40 workload requests + 20 concurrent budget contention probes hit live Hugging Face Router endpoints.",
                "For each of the 10 mid-stream kill trials, primary streams 6-7 real tokens from Qwen/Qwen2.5-72B-Instruct before the upstream HTTP stream is severed; the primary breaker is reset between independent kill trials so every trial tests live mid-stream failover to meta-llama/Llama-3.3-70B-Instruct.",
                "Semantic cache uses local ONNX BAAI/bge-small-en-v1.5 embeddings (warmed up at server start) with cosine >= 0.92 threshold.",
            ],
            "headline": {
                "mid_stream_kill_survival_baseline_pct": base_summary["mid_stream_kill_phase"][
                    "survival_rate_pct"
                ],
                "mid_stream_kill_survival_gateway_pct": res_summary["mid_stream_kill_phase"][
                    "survival_rate_pct"
                ],
                "semantic_cache_hit_rate_pct": res_summary["semantic_cache_phase"]["hit_rate_pct"],
                "semantic_cache_baseline_avg_ms": base_cache_ms,
                "semantic_cache_gateway_avg_ms": gw_cache_ms,
                "semantic_cache_speedup_x": cache_speedup,
                "steady_state_cost_savings_pct": steady_cost_savings_pct,
                "budget_20_overrun_baseline_usd": base_summary["budget_contention_20"][
                    "overrun_usd"
                ],
                "budget_20_overrun_gateway_usd": res_summary["budget_contention_20"]["overrun_usd"],
                "ttft_p50_baseline_ms": base_summary["overall_streaming"]["ttft_p50_ms"],
                "ttft_p95_baseline_ms": base_summary["overall_streaming"]["ttft_p95_ms"],
                "ttft_p50_gateway_ms": res_summary["overall_streaming"]["ttft_p50_ms"],
                "ttft_p95_gateway_ms": res_summary["overall_streaming"]["ttft_p95_ms"],
            },
            "baseline": base_summary,
            "resilient_gateway": res_summary,
        }

        RESULTS_DIR.mkdir(parents=True, exist_ok=True)
        UI_DATA_DIR.mkdir(parents=True, exist_ok=True)

        results_path = RESULTS_DIR / "results.json"
        traces_path = RESULTS_DIR / "live_traces.jsonl"

        results_path.write_text(json.dumps(results, indent=2) + "\n")
        with traces_path.open("w") as f:
            for row in base_traces + res_traces:
                f.write(json.dumps(row) + "\n")

        shutil.copy2(results_path, UI_DATA_DIR / "results.json")
        shutil.copy2(traces_path, UI_DATA_DIR / "live_traces.jsonl")

        print("\n=== LIVE BENCHMARK COMPLETE ===")
        print(json.dumps(results["headline"], indent=2))
        print(f"Saved: {results_path} and {traces_path}")
    finally:
        for proc in (base_proc, res_proc):
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())
