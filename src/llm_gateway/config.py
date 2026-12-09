"""Configuration, provider catalog, and pricing helpers for the LLM Gateway."""

from __future__ import annotations

import math
import os
from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class ProviderSpec:
    """Configuration for a single upstream OpenAI-compatible LLM provider/model."""

    name: str
    model_id: str
    base_url: str
    input_cost_per_1m: float
    output_cost_per_1m: float
    tier: str = "primary"
    priority: int = 0
    api_key_env: str = "HF_TOKEN"

    def api_key(self) -> str:
        return os.environ.get(self.api_key_env, "")

    def cost_usd(self, prompt_tokens: int, completion_tokens: int) -> float:
        return (
            (max(0, prompt_tokens) * self.input_cost_per_1m)
            + (max(0, completion_tokens) * self.output_cost_per_1m)
        ) / 1_000_000.0


def default_providers(base_url: str | None = None) -> list[ProviderSpec]:
    """Return the default multi-provider routing chain backed by Hugging Face Router."""
    url = (
        base_url
        or os.environ.get(
            "LLM_ROUTER_BASE_URL",
            "https://router.huggingface.co/v1/chat/completions",
        )
    )
    return [
        ProviderSpec(
            name="primary",
            model_id=os.environ.get("PRIMARY_MODEL_ID", "Qwen/Qwen2.5-72B-Instruct"),
            base_url=os.environ.get("PRIMARY_BASE_URL", url),
            input_cost_per_1m=0.35,
            output_cost_per_1m=0.40,
            tier="primary",
            priority=0,
        ),
        ProviderSpec(
            name="fallback_1",
            model_id=os.environ.get("FALLBACK_1_MODEL_ID", "meta-llama/Llama-3.3-70B-Instruct"),
            base_url=os.environ.get("FALLBACK_1_BASE_URL", url),
            input_cost_per_1m=0.30,
            output_cost_per_1m=0.40,
            tier="fallback",
            priority=1,
        ),
        ProviderSpec(
            name="secondary",
            model_id=os.environ.get("SECONDARY_MODEL_ID", "deepseek-ai/DeepSeek-V3"),
            base_url=os.environ.get("SECONDARY_BASE_URL", url),
            input_cost_per_1m=0.27,
            output_cost_per_1m=1.10,
            tier="secondary",
            priority=2,
        ),
        ProviderSpec(
            name="fast_tier",
            model_id=os.environ.get("FAST_TIER_MODEL_ID", "meta-llama/Llama-3.1-8B-Instruct"),
            base_url=os.environ.get("FAST_TIER_BASE_URL", url),
            input_cost_per_1m=0.05,
            output_cost_per_1m=0.08,
            tier="fast",
            priority=3,
        ),
    ]


@dataclass
class GatewayConfig:
    """Runtime configuration for the Resilient LLM Gateway."""

    providers: list[ProviderSpec] = field(default_factory=default_providers)
    db_path: str = "gateway_state.db"
    database_url: str | None = None
    default_user_budget_usd: float = 10.0
    default_user_token_limit: int | None = None
    cache_enabled: bool = True
    cache_similarity_threshold: float = 0.92
    cache_ttl_seconds: float = 3600.0
    cache_max_entries: int = 2048
    embedder_backend: str = "fastembed"
    embedder_model: str = "BAAI/bge-small-en-v1.5"
    circuit_failure_threshold: int = 3
    circuit_window_seconds: float = 30.0
    circuit_min_samples: int = 4
    circuit_failure_rate_threshold: float = 0.5
    circuit_cooldown_seconds: float = 10.0
    circuit_max_cooldown_seconds: float = 60.0
    connect_timeout_seconds: float = 10.0
    first_token_timeout_seconds: float = 20.0
    inter_token_timeout_seconds: float = 15.0
    max_failover_attempts: int = 3
    reservation_safety_factor: float = 1.15
    enable_fault_admin: bool = False
    trace_buffer_size: int = 500

    @classmethod
    def from_env(cls) -> GatewayConfig:
        return cls(
            providers=default_providers(),
            db_path=os.environ.get("GATEWAY_DB_PATH", "gateway_state.db"),
            database_url=os.environ.get("DATABASE_URL") or None,
            default_user_budget_usd=float(os.environ.get("DEFAULT_USER_BUDGET_USD", "10.0")),
            cache_enabled=os.environ.get("CACHE_ENABLED", "1") not in ("0", "false", "False"),
            cache_similarity_threshold=float(
                os.environ.get("CACHE_SIMILARITY_THRESHOLD", "0.92")
            ),
            cache_ttl_seconds=float(os.environ.get("CACHE_TTL_SECONDS", "3600.0")),
            cache_max_entries=int(os.environ.get("CACHE_MAX_ENTRIES", "2048")),
            embedder_backend=os.environ.get("EMBEDDER_BACKEND", "fastembed"),
            embedder_model=os.environ.get("EMBEDDER_MODEL", "BAAI/bge-small-en-v1.5"),
            circuit_failure_threshold=int(os.environ.get("CIRCUIT_FAILURE_THRESHOLD", "3")),
            circuit_window_seconds=float(os.environ.get("CIRCUIT_WINDOW_SECONDS", "30.0")),
            circuit_cooldown_seconds=float(os.environ.get("CIRCUIT_COOLDOWN_SECONDS", "10.0")),
            first_token_timeout_seconds=float(
                os.environ.get("FIRST_TOKEN_TIMEOUT_SECONDS", "20.0")
            ),
            inter_token_timeout_seconds=float(
                os.environ.get("INTER_TOKEN_TIMEOUT_SECONDS", "15.0")
            ),
            enable_fault_admin=os.environ.get("ENABLE_FAULT_ADMIN", "0") in ("1", "true", "True"),
        )


def estimate_tokens(text: str) -> int:
    """Fast heuristic token estimator (~4 chars per token, minimum 1 for non-empty)."""
    if not text:
        return 0
    return max(1, math.ceil(len(text) / 4))


def estimate_messages_tokens(messages: list[dict[str, Any]]) -> int:
    """Estimate prompt token count across chat messages."""
    total = 3
    for msg in messages:
        content = msg.get("content", "")
        if isinstance(content, list):
            parts = [str(p.get("text", "")) for p in content if isinstance(p, dict)]
            content = " ".join(parts)
        total += 4 + estimate_tokens(str(content))
    return total
