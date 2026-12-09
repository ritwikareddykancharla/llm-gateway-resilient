"""Dense-embedding semantic cache with SQLite persistence and numpy cosine search."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Protocol

import numpy as np


class Embedder(Protocol):
    """Interface for turning text into a unit-normalized float32 vector."""

    @property
    def name(self) -> str: ...

    def embed(self, text: str) -> np.ndarray: ...


class FastEmbedder:
    """Real ONNX dense embedder via fastembed (BAAI/bge-small-en-v1.5, 384-dim)."""

    def __init__(
        self, model_name: str = "BAAI/bge-small-en-v1.5", *, threads: int = 2
    ) -> None:
        self._model_name = model_name
        self._threads = threads
        self._model = None
        self._lock = threading.Lock()

    @property
    def name(self) -> str:
        return f"fastembed:{self._model_name}"

    def warmup(self) -> None:
        self._get_model()
        _ = self.embed("warmup")

    def _get_model(self):
        if self._model is None:
            with self._lock:
                if self._model is None:
                    from fastembed import TextEmbedding

                    self._model = TextEmbedding(self._model_name, threads=self._threads)
        return self._model

    def embed(self, text: str) -> np.ndarray:
        model = self._get_model()
        vec = np.asarray(next(model.embed([text])), dtype=np.float32)
        norm = float(np.linalg.norm(vec))
        if norm > 0.0:
            vec = vec / norm
        return vec


class CharNgramEmbedder:
    """Deterministic zero-network embedder for offline CI tests."""

    def __init__(self, dim: int = 384) -> None:
        self._dim = dim

    @property
    def name(self) -> str:
        return f"ngram:{self._dim}"

    def embed(self, text: str) -> np.ndarray:
        normalized = " ".join(text.lower().split())
        vec = np.zeros(self._dim, dtype=np.float32)
        if not normalized:
            return vec
        # Word unigrams + character trigrams hashed into fixed projection bins.
        for word in normalized.split():
            h = int(hashlib.blake2b(f"w:{word}".encode(), digest_size=8).hexdigest(), 16)
            vec[h % self._dim] += 2.0
        padded = f"  {normalized}  "
        for i in range(len(padded) - 2):
            tri = padded[i : i + 3]
            h = int(hashlib.blake2b(f"c:{tri}".encode(), digest_size=8).hexdigest(), 16)
            vec[h % self._dim] += 1.0
        norm = float(np.linalg.norm(vec))
        if norm > 0.0:
            vec /= norm
        return vec


def create_embedder(backend: str, model_name: str = "BAAI/bge-small-en-v1.5") -> Embedder:
    if backend == "ngram":
        return CharNgramEmbedder()
    return FastEmbedder(model_name=model_name)


@dataclass(frozen=True)
class CacheEntry:
    entry_id: str
    namespace: str
    prompt_text: str
    response_text: str
    model_id: str
    prompt_tokens: int
    completion_tokens: int
    original_cost_usd: float
    created_at: float
    last_access_at: float


@dataclass(frozen=True)
class CacheLookupResult:
    hit: bool
    similarity: float
    lookup_ms: float
    entry: CacheEntry | None = None


class SemanticCache:
    """Cosine-similarity semantic response cache backed by numpy + SQLite."""

    def __init__(
        self,
        embedder: Embedder,
        *,
        db_path: str = "gateway_state.db",
        similarity_threshold: float = 0.92,
        ttl_seconds: float = 3600.0,
        max_entries: int = 2048,
    ) -> None:
        self.embedder = embedder
        self.db_path = db_path
        self.similarity_threshold = similarity_threshold
        self.ttl_seconds = ttl_seconds
        self.max_entries = max_entries

        self._lock = threading.Lock()
        self._entries: list[CacheEntry] = []
        self._vectors: list[np.ndarray] = []
        self._matrix: np.ndarray | None = None

        self.hits = 0
        self.misses = 0
        self.saved_usd = 0.0
        self._hit_latencies_ms: list[float] = []

        self._conn = sqlite3.connect(
            db_path, timeout=10.0, isolation_level=None, check_same_thread=False
        )
        self._conn.row_factory = sqlite3.Row
        self._init_schema()
        self._load_from_db()

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA busy_timeout=5000")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS semantic_cache (
                    entry_id TEXT PRIMARY KEY,
                    namespace TEXT NOT NULL,
                    prompt_text TEXT NOT NULL,
                    response_text TEXT NOT NULL,
                    model_id TEXT NOT NULL,
                    prompt_tokens INTEGER NOT NULL,
                    completion_tokens INTEGER NOT NULL,
                    original_cost_usd REAL NOT NULL,
                    embedding_blob BLOB NOT NULL,
                    embedding_dim INTEGER NOT NULL,
                    created_at REAL NOT NULL,
                    last_access_at REAL NOT NULL
                )
                """
            )

    def _load_from_db(self) -> None:
        now = time.time()
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM semantic_cache ORDER BY last_access_at ASC"
            ).fetchall()
            self._entries.clear()
            self._vectors.clear()
            for r in rows:
                if now - float(r["created_at"]) > self.ttl_seconds:
                    continue
                vec = np.frombuffer(r["embedding_blob"], dtype=np.float32).copy()
                if vec.shape[0] != int(r["embedding_dim"]):
                    continue
                self._entries.append(
                    CacheEntry(
                        entry_id=r["entry_id"],
                        namespace=r["namespace"],
                        prompt_text=r["prompt_text"],
                        response_text=r["response_text"],
                        model_id=r["model_id"],
                        prompt_tokens=int(r["prompt_tokens"]),
                        completion_tokens=int(r["completion_tokens"]),
                        original_cost_usd=float(r["original_cost_usd"]),
                        created_at=float(r["created_at"]),
                        last_access_at=float(r["last_access_at"]),
                    )
                )
                self._vectors.append(vec)
            self._rebuild_matrix()

    def _rebuild_matrix(self) -> None:
        if not self._vectors:
            self._matrix = None
        else:
            self._matrix = np.vstack(self._vectors).astype(np.float32, copy=False)

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    @staticmethod
    def build_cache_key(messages: list[dict]) -> tuple[str, str]:
        """Split chat messages into (system_namespace, user_query_text)."""
        sys_parts: list[str] = []
        user_parts: list[str] = []
        for m in messages:
            role = str(m.get("role", "user"))
            content = m.get("content", "")
            if isinstance(content, list):
                content = " ".join(
                    str(p.get("text", "")) for p in content if isinstance(p, dict)
                )
            text = str(content).strip()
            if role == "system":
                sys_parts.append(text)
            else:
                user_parts.append(f"{role}: {text}" if len(messages) > 1 else text)
        ns_raw = json.dumps(sys_parts, sort_keys=True)
        namespace = hashlib.sha256(ns_raw.encode()).hexdigest()[:16]
        query = "\n".join(user_parts).strip()
        return namespace, query

    def lookup(self, messages: list[dict]) -> CacheLookupResult:
        """Search cache for a semantically similar prompt in the same namespace."""
        t0 = time.perf_counter()
        namespace, query = self.build_cache_key(messages)
        if not query:
            self.misses += 1
            return CacheLookupResult(False, 0.0, (time.perf_counter() - t0) * 1000.0, None)

        qvec = self.embedder.embed(query)
        now = time.time()

        with self._lock:
            if self._matrix is None or not self._entries:
                self.misses += 1
                return CacheLookupResult(False, 0.0, (time.perf_counter() - t0) * 1000.0, None)

            if self._matrix.shape[1] != qvec.shape[0]:
                self.misses += 1
                return CacheLookupResult(False, 0.0, (time.perf_counter() - t0) * 1000.0, None)

            sims = self._matrix @ qvec
            best_idx = -1
            best_sim = -1.0
            for idx, entry in enumerate(self._entries):
                if entry.namespace != namespace:
                    continue
                if now - entry.created_at > self.ttl_seconds:
                    continue
                s = float(sims[idx])
                if s > best_sim:
                    best_sim = s
                    best_idx = idx

            lookup_ms = (time.perf_counter() - t0) * 1000.0
            if best_idx >= 0 and best_sim >= self.similarity_threshold:
                matched = self._entries[best_idx]
                updated = CacheEntry(
                    entry_id=matched.entry_id,
                    namespace=matched.namespace,
                    prompt_text=matched.prompt_text,
                    response_text=matched.response_text,
                    model_id=matched.model_id,
                    prompt_tokens=matched.prompt_tokens,
                    completion_tokens=matched.completion_tokens,
                    original_cost_usd=matched.original_cost_usd,
                    created_at=matched.created_at,
                    last_access_at=now,
                )
                self._entries[best_idx] = updated
                self.hits += 1
                self.saved_usd += matched.original_cost_usd
                self._hit_latencies_ms.append(lookup_ms)
                return CacheLookupResult(True, best_sim, lookup_ms, updated)

            self.misses += 1
            return CacheLookupResult(False, max(0.0, best_sim), lookup_ms, None)

    def store(
        self,
        messages: list[dict],
        *,
        response_text: str,
        model_id: str,
        prompt_tokens: int,
        completion_tokens: int,
        original_cost_usd: float,
    ) -> CacheEntry | None:
        """Persist a completed response in the semantic cache."""
        if not response_text.strip():
            return None
        namespace, query = self.build_cache_key(messages)
        if not query:
            return None

        vec = self.embedder.embed(query)
        now = time.time()
        entry = CacheEntry(
            entry_id=f"cache_{uuid.uuid4().hex[:14]}",
            namespace=namespace,
            prompt_text=query,
            response_text=response_text,
            model_id=model_id,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            original_cost_usd=original_cost_usd,
            created_at=now,
            last_access_at=now,
        )

        with self._lock:
            # Evict expired entries and enforce max_entries via LRU.
            keep_entries: list[CacheEntry] = []
            keep_vecs: list[np.ndarray] = []
            evicted_ids: list[str] = []
            for e, v in zip(self._entries, self._vectors, strict=True):
                if now - e.created_at <= self.ttl_seconds:
                    keep_entries.append(e)
                    keep_vecs.append(v)
                else:
                    evicted_ids.append(e.entry_id)

            while len(keep_entries) >= self.max_entries:
                lru_idx = min(
                    range(len(keep_entries)), key=lambda i: keep_entries[i].last_access_at
                )
                evicted_ids.append(keep_entries[lru_idx].entry_id)
                keep_entries.pop(lru_idx)
                keep_vecs.pop(lru_idx)

            keep_entries.append(entry)
            keep_vecs.append(vec)
            self._entries = keep_entries
            self._vectors = keep_vecs
            self._rebuild_matrix()

            if evicted_ids:
                placeholders = ",".join("?" for _ in evicted_ids)
                self._conn.execute(
                    f"DELETE FROM semantic_cache WHERE entry_id IN ({placeholders})",
                    evicted_ids,
                )
            self._conn.execute(
                """
                INSERT OR REPLACE INTO semantic_cache (
                    entry_id, namespace, prompt_text, response_text, model_id,
                    prompt_tokens, completion_tokens, original_cost_usd,
                    embedding_blob, embedding_dim, created_at, last_access_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    entry.entry_id,
                    entry.namespace,
                    entry.prompt_text,
                    entry.response_text,
                    entry.model_id,
                    entry.prompt_tokens,
                    entry.completion_tokens,
                    entry.original_cost_usd,
                    vec.tobytes(),
                    int(vec.shape[0]),
                    entry.created_at,
                    entry.last_access_at,
                ),
            )
            return entry

    def clear(self) -> int:
        with self._lock:
            count = len(self._entries)
            self._entries.clear()
            self._vectors.clear()
            self._matrix = None
            self.hits = 0
            self.misses = 0
            self.saved_usd = 0.0
            self._hit_latencies_ms.clear()
            self._conn.execute("DELETE FROM semantic_cache")
            return count

    def stats(self) -> dict:
        with self._lock:
            total = self.hits + self.misses
            hit_rate = (self.hits / total) if total > 0 else 0.0
            avg_ms = (
                sum(self._hit_latencies_ms) / len(self._hit_latencies_ms)
                if self._hit_latencies_ms
                else 0.0
            )
            return {
                "embedder": self.embedder.name,
                "similarity_threshold": self.similarity_threshold,
                "entries": len(self._entries),
                "max_entries": self.max_entries,
                "ttl_seconds": self.ttl_seconds,
                "hits": self.hits,
                "misses": self.misses,
                "hit_rate": round(hit_rate, 4),
                "avg_hit_latency_ms": round(avg_ms, 2),
                "estimated_saved_usd": round(self.saved_usd, 6),
            }
