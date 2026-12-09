"""Generate the deterministic 40-request benchmark dataset (seed=20261209).

Run from repository root:
    uv run python bench/gen_dataset.py
"""

from __future__ import annotations

import json
import pathlib
import random

SEED = 20261209

# 15 distinct technical prompts (normal streaming workload).
NORMAL_PROMPTS: list[dict] = [
    {
        "id": "norm-01",
        "topic": "tcp_handshake",
        "prompt": "Explain how the TCP three-way handshake establishes a connection in three concise sentences.",
    },
    {
        "id": "norm-02",
        "topic": "mutex_vs_semaphore",
        "prompt": "Explain the difference between a mutex and a counting semaphore in three concise sentences.",
    },
    {
        "id": "norm-03",
        "topic": "btree_indexing",
        "prompt": "Explain how B-tree indexes speed up database range queries in three concise sentences.",
    },
    {
        "id": "norm-04",
        "topic": "consistent_hashing",
        "prompt": "Explain how consistent hashing minimizes key movement when cluster nodes join or leave in three concise sentences.",
    },
    {
        "id": "norm-05",
        "topic": "raft_consensus",
        "prompt": "Explain how Raft elects a leader and prevents split-brain writes in three concise sentences.",
    },
    {
        "id": "norm-06",
        "topic": "sqlite_wal",
        "prompt": "Explain how SQLite Write-Ahead Logging enables concurrent readers during a write transaction in three concise sentences.",
    },
    {
        "id": "norm-07",
        "topic": "circuit_breaker",
        "prompt": "Explain the closed, open, and half-open states of a circuit breaker pattern in three concise sentences.",
    },
    {
        "id": "norm-08",
        "topic": "token_bucket",
        "prompt": "Explain how a token bucket rate limiter handles traffic bursts in three concise sentences.",
    },
    {
        "id": "norm-09",
        "topic": "http_sse",
        "prompt": "Explain how Server-Sent Events stream incremental updates over HTTP in three concise sentences.",
    },
    {
        "id": "norm-10",
        "topic": "mvcc_isolation",
        "prompt": "Explain how Multi-Version Concurrency Control lets readers avoid blocking writers in three concise sentences.",
    },
    {
        "id": "norm-11",
        "topic": "bloom_filter",
        "prompt": "Explain why a Bloom filter can have false positives but never false negatives in three concise sentences.",
    },
    {
        "id": "norm-12",
        "topic": "tls_handshake",
        "prompt": "Explain how TLS 1.3 negotiates a shared symmetric session key in three concise sentences.",
    },
    {
        "id": "norm-13",
        "topic": "backpressure",
        "prompt": "Explain why bounded queues and backpressure prevent out-of-memory crashes in streaming services in three concise sentences.",
    },
    {
        "id": "norm-14",
        "topic": "idempotency_key",
        "prompt": "Explain how idempotency keys prevent duplicate charges when API clients retry timed-out requests in three concise sentences.",
    },
    {
        "id": "norm-15",
        "topic": "lsm_tree",
        "prompt": "Explain how an LSM-tree achieves high write throughput using memtables and SSTables in three concise sentences.",
    },
]

# 10 genuine natural-language paraphrases of norm-01..norm-10 for real semantic cache hits.
SEMANTIC_PARAPHRASES: list[dict] = [
    {
        "id": "cache-01",
        "source_id": "norm-01",
        "prompt": "In three brief sentences, explain how a TCP 3-way handshake sets up a connection.",
    },
    {
        "id": "cache-02",
        "source_id": "norm-02",
        "prompt": "In three brief sentences, explain how a mutex differs from a counting semaphore.",
    },
    {
        "id": "cache-03",
        "source_id": "norm-03",
        "prompt": "In three brief sentences, explain how B-tree database indexes accelerate range queries.",
    },
    {
        "id": "cache-04",
        "source_id": "norm-04",
        "prompt": "In three brief sentences, explain how consistent hashing reduces key redistribution when nodes are added or removed.",
    },
    {
        "id": "cache-05",
        "source_id": "norm-05",
        "prompt": "In three brief sentences, explain how the Raft consensus algorithm elects a leader and avoids split-brain writes.",
    },
    {
        "id": "cache-06",
        "source_id": "norm-06",
        "prompt": "In three brief sentences, explain how Write-Ahead Logging in SQLite allows concurrent reads while writing.",
    },
    {
        "id": "cache-07",
        "source_id": "norm-07",
        "prompt": "In three brief sentences, describe the closed, open, and half-open states in the circuit breaker pattern.",
    },
    {
        "id": "cache-08",
        "source_id": "norm-08",
        "prompt": "In three brief sentences, explain how token bucket rate limiting handles bursty traffic.",
    },
    {
        "id": "cache-09",
        "source_id": "norm-09",
        "prompt": "In three brief sentences, explain how Server-Sent Events (SSE) stream incremental HTTP updates.",
    },
    {
        "id": "cache-10",
        "source_id": "norm-10",
        "prompt": "In three brief sentences, explain how Multi-Version Concurrency Control prevents readers from blocking writers.",
    },
]

# 10 distinct streaming prompts where primary provider connection is deliberately killed mid-stream.
MID_STREAM_KILL_PROMPTS: list[dict] = [
    {
        "id": "kill-01",
        "kill_after_tokens": 6,
        "prompt": "List four engineering steps to safely migrate a production PostgreSQL schema with zero downtime.",
    },
    {
        "id": "kill-02",
        "kill_after_tokens": 6,
        "prompt": "Explain four practical ways to diagnose a sudden p99 latency spike in a Kubernetes microservice.",
    },
    {
        "id": "kill-03",
        "kill_after_tokens": 7,
        "prompt": "Describe four trade-offs between Kafka log compaction and time-based topic retention.",
    },
    {
        "id": "kill-04",
        "kill_after_tokens": 6,
        "prompt": "Explain four causes of cache stampedes in Redis and how request coalescing mitigates them.",
    },
    {
        "id": "kill-05",
        "kill_after_tokens": 7,
        "prompt": "Summarize four concrete differences between gRPC HTTP/2 streaming and REST over HTTP/1.1.",
    },
    {
        "id": "kill-06",
        "kill_after_tokens": 6,
        "prompt": "Explain four techniques for preventing cascading retries during a downstream database outage.",
    },
    {
        "id": "kill-07",
        "kill_after_tokens": 7,
        "prompt": "Describe four signals you inspect when debugging Python asyncio event-loop starvation.",
    },
    {
        "id": "kill-08",
        "kill_after_tokens": 6,
        "prompt": "Explain four reasons why distributed locks with lease timeouts still require fencing tokens.",
    },
    {
        "id": "kill-09",
        "kill_after_tokens": 7,
        "prompt": "Summarize four strategies for reducing tail latency in multi-region read replicas.",
    },
    {
        "id": "kill-10",
        "kill_after_tokens": 6,
        "prompt": "Explain four checks to include in a canary rollout before promoting traffic to 100 percent.",
    },
]

# 5 over-budget concurrent contention probes in the 40-request workload.
BUDGET_PROBES: list[dict] = [
    {
        "id": f"budget-0{i + 1}",
        "prompt": f"Summarize key design invariant #{i + 1} for transactional ledger accounting in two sentences.",
    }
    for i in range(5)
]


def main() -> None:
    rng = random.Random(SEED)
    # Deterministic shuffle check (kept ordered by phase so cache populates before paraphrase hits).
    requests: list[dict] = []
    for item in NORMAL_PROMPTS:
        requests.append(
            {
                "id": item["id"],
                "category": "normal",
                "user_id": "bench-main",
                "stream": True,
                "max_tokens": 110,
                "temperature": 0.1,
                "bypass_cache": False,
                "kill_after_tokens": None,
                "messages": [
                    {"role": "system", "content": "You are a concise senior systems engineer."},
                    {"role": "user", "content": item["prompt"]},
                ],
            }
        )
    for item in SEMANTIC_PARAPHRASES:
        requests.append(
            {
                "id": item["id"],
                "category": "semantic_paraphrase",
                "source_id": item["source_id"],
                "user_id": "bench-main",
                "stream": True,
                "max_tokens": 110,
                "temperature": 0.1,
                "bypass_cache": False,
                "kill_after_tokens": None,
                "messages": [
                    {"role": "system", "content": "You are a concise senior systems engineer."},
                    {"role": "user", "content": item["prompt"]},
                ],
            }
        )
    for item in MID_STREAM_KILL_PROMPTS:
        requests.append(
            {
                "id": item["id"],
                "category": "mid_stream_kill",
                "user_id": "bench-main",
                "stream": True,
                "max_tokens": 140,
                "temperature": 0.1,
                "bypass_cache": True,
                "kill_after_tokens": item["kill_after_tokens"],
                "messages": [
                    {"role": "system", "content": "You are a concise senior systems engineer."},
                    {"role": "user", "content": item["prompt"]},
                ],
            }
        )
    for item in BUDGET_PROBES:
        requests.append(
            {
                "id": item["id"],
                "category": "budget_probe",
                "user_id": "bench-tight-5",
                "stream": False,
                "max_tokens": 120,
                "temperature": 0.1,
                "bypass_cache": True,
                "kill_after_tokens": None,
                "messages": [
                    {"role": "system", "content": "You are a concise senior systems engineer."},
                    {"role": "user", "content": item["prompt"]},
                ],
            }
        )

    assert len(requests) == 40
    # Deterministic ID tag via RNG so seed is exercised.
    dataset = {
        "seed": SEED,
        "dataset_id": f"llm-gateway-live-40-{rng.randint(1000, 9999)}",
        "counts": {
            "total": len(requests),
            "normal": len(NORMAL_PROMPTS),
            "semantic_paraphrase": len(SEMANTIC_PARAPHRASES),
            "mid_stream_kill": len(MID_STREAM_KILL_PROMPTS),
            "budget_probe": len(BUDGET_PROBES),
        },
        "requests": requests,
    }

    out_path = pathlib.Path(__file__).resolve().parent / "dataset" / "workload.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(dataset, indent=2) + "\n")
    print(f"Wrote {out_path} ({len(requests)} requests)")


if __name__ == "__main__":
    main()
