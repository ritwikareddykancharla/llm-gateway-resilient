"""Unit tests for semantic cache and mid-stream prefix overlap trimming."""

from __future__ import annotations

import time

from llm_gateway.semantic_cache import CharNgramEmbedder, SemanticCache
from llm_gateway.streaming import strip_prefix_overlap


def test_semantic_cache_hit_namespace_isolation_and_persistence(tmp_path) -> None:
    db = str(tmp_path / "cache.db")
    embedder = CharNgramEmbedder()
    cache = SemanticCache(
        embedder,
        db_path=db,
        similarity_threshold=0.80,
        ttl_seconds=60.0,
        max_entries=16,
    )
    try:
        msgs = [
            {"role": "system", "content": "Be concise."},
            {"role": "user", "content": "Explain how TCP three-way handshake works."},
        ]
        miss = cache.lookup(msgs)
        assert not miss.hit

        cache.store(
            msgs,
            response_text="Client sends SYN, server replies SYN-ACK, client sends ACK.",
            model_id="Qwen/Qwen2.5-72B-Instruct",
            prompt_tokens=18,
            completion_tokens=14,
            original_cost_usd=0.000012,
        )

        # Near-duplicate paraphrase hits cache in < 15ms.
        near = [
            {"role": "system", "content": "Be concise."},
            {"role": "user", "content": "Explain how TCP three-way handshake works!"},
        ]
        hit = cache.lookup(near)
        assert hit.hit
        assert hit.entry is not None
        assert "SYN-ACK" in hit.entry.response_text
        assert hit.lookup_ms < 15.0

        # Different system prompt isolates namespace (no cross-system pollution).
        diff_sys = [
            {"role": "system", "content": "Reply in Spanish."},
            {"role": "user", "content": "Explain how TCP three-way handshake works."},
        ]
        assert not cache.lookup(diff_sys).hit

        # Unrelated query misses.
        unrelated = [
            {"role": "system", "content": "Be concise."},
            {"role": "user", "content": "Write a haiku about alpine glaciers in winter."},
        ]
        assert not cache.lookup(unrelated).hit
    finally:
        cache.close()

    # Reopen from SQLite -> entries persist across restart.
    cache2 = SemanticCache(embedder, db_path=db, similarity_threshold=0.80)
    try:
        hit2 = cache2.lookup(msgs)
        assert hit2.hit
        assert hit2.entry is not None
        assert "SYN-ACK" in hit2.entry.response_text
    finally:
        cache2.close()


def test_semantic_cache_ttl_and_lru_eviction(tmp_path) -> None:
    cache = SemanticCache(
        CharNgramEmbedder(),
        db_path=str(tmp_path / "evict.db"),
        similarity_threshold=0.95,
        ttl_seconds=0.05,
        max_entries=2,
    )
    try:
        m1 = [{"role": "user", "content": "alpha topic one"}]
        m2 = [{"role": "user", "content": "beta topic two"}]
        m3 = [{"role": "user", "content": "gamma topic three"}]
        cache.store(
            m1,
            response_text="r1",
            model_id="m",
            prompt_tokens=5,
            completion_tokens=5,
            original_cost_usd=0.001,
        )
        cache.store(
            m2,
            response_text="r2",
            model_id="m",
            prompt_tokens=5,
            completion_tokens=5,
            original_cost_usd=0.001,
        )
        cache.store(
            m3,
            response_text="r3",
            model_id="m",
            prompt_tokens=5,
            completion_tokens=5,
            original_cost_usd=0.001,
        )
        assert cache.stats()["entries"] == 2

        time.sleep(0.08)
        assert not cache.lookup(m3).hit
    finally:
        cache.close()


def test_strip_prefix_overlap() -> None:
    # Full prefix echo
    assert (
        strip_prefix_overlap("TCP uses a three-way ", "TCP uses a three-way handshake.")
        == " handshake."
    )
    # Tail suffix echo
    assert (
        strip_prefix_overlap(
            "First the client sends SYN", "sends SYN, then server replies SYN-ACK."
        )
        == ", then server replies SYN-ACK."
    )
    # Clean continuation untouched
    assert (
        strip_prefix_overlap("First the client sends SYN", " and waits for SYN-ACK.")
        == " and waits for SYN-ACK."
    )
