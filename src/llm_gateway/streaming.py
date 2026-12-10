"""Mid-stream failover orchestrator, continuation context builder, and trace store."""

from __future__ import annotations

import json
import threading
import time
import uuid
from collections import deque
from collections.abc import AsyncIterator
from dataclasses import asdict, dataclass, field
from typing import Any

from llm_gateway.budget import AtomicBudgetStore, BudgetReservation
from llm_gateway.circuit_breaker import ProviderRouter
from llm_gateway.config import (
    GatewayConfig,
    ProviderSpec,
    estimate_messages_tokens,
    estimate_tokens,
)
from llm_gateway.metrics import MetricsRegistry
from llm_gateway.providers import (
    MidStreamAbortError,
    OpenAICompatibleProviderClient,
    ProviderError,
)
from llm_gateway.semantic_cache import SemanticCache


@dataclass
class FailoverEvent:
    timestamp: float
    elapsed_ms: float
    failed_provider: str
    failed_model: str
    reason: str
    mid_stream: bool
    tokens_emitted_before_kill: int
    prefix_chars: int
    fallback_provider: str | None = None
    fallback_model: str | None = None
    recovery_ms: float | None = None


@dataclass
class RequestTrace:
    request_id: str
    user_id: str
    started_at: float
    stream: bool
    requested_model: str
    prompt_preview: str
    status: str = "in_progress"
    http_status: int = 200
    cache_hit: bool = False
    cache_similarity: float = 0.0
    cache_lookup_ms: float = 0.0
    providers_tried: list[str] = field(default_factory=list)
    models_tried: list[str] = field(default_factory=list)
    final_provider: str | None = None
    final_model: str | None = None
    failover_events: list[FailoverEvent] = field(default_factory=list)
    mid_stream_recovered: bool = False
    chunks_emitted: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    cost_usd: float = 0.0
    ttft_ms: float | None = None
    total_ms: float = 0.0
    response_preview: str = ""
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["ttft_ms"] = round(self.ttft_ms, 2) if self.ttft_ms is not None else None
        d["total_ms"] = round(self.total_ms, 2)
        d["cache_lookup_ms"] = round(self.cache_lookup_ms, 2)
        d["cache_similarity"] = round(self.cache_similarity, 4)
        d["cost_usd"] = round(self.cost_usd, 6)
        return d


class TraceBuffer:
    """Thread-safe bounded ring buffer of structured request traces."""

    def __init__(self, max_size: int = 500) -> None:
        self._lock = threading.Lock()
        self._buf: deque[RequestTrace] = deque(maxlen=max_size)

    def add(self, trace: RequestTrace) -> None:
        with self._lock:
            self._buf.append(trace)

    def recent(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            items = list(self._buf)[-limit:]
            return [t.to_dict() for t in reversed(items)]

    def clear(self) -> None:
        with self._lock:
            self._buf.clear()


def build_continuation_messages(
    original_messages: list[dict[str, Any]],
    already_generated_prefix: str,
) -> list[dict[str, Any]]:
    """Construct continuation prompt preserving the exact already-streamed prefix."""
    continuation = [dict(m) for m in original_messages]
    continuation.append({"role": "assistant", "content": already_generated_prefix})
    continuation.append(
        {
            "role": "user",
            "content": (
                "The previous response was cut off mid-stream. Continue seamlessly from the "
                "exact character where your previous assistant message stopped. Output ONLY "
                "the remaining continuation text; do NOT repeat any words already written."
            ),
        }
    )
    return continuation


def strip_prefix_overlap(already_emitted: str, continuation_chunk: str) -> str:
    """Remove accidental full-prefix or tail-suffix echo from a fallback continuation."""
    if not already_emitted or not continuation_chunk:
        return continuation_chunk

    # Case 1: fallback echoed the entire emitted prefix.
    stripped_prefix = already_emitted.strip()
    if stripped_prefix and continuation_chunk.lstrip().startswith(stripped_prefix):
        idx = continuation_chunk.find(stripped_prefix)
        return continuation_chunk[idx + len(stripped_prefix) :]

    # Case 2: fallback echoed the trailing N characters of already_emitted.
    max_overlap = min(len(already_emitted), len(continuation_chunk), 96)
    for k in range(max_overlap, 3, -1):
        if already_emitted.endswith(continuation_chunk[:k]):
            return continuation_chunk[k:]

    return continuation_chunk


def format_sse_chunk(
    *,
    completion_id: str,
    created: int,
    model: str,
    content: str | None = None,
    role: str | None = None,
    finish_reason: str | None = None,
    usage: dict[str, int] | None = None,
    gateway_meta: dict[str, Any] | None = None,
) -> str:
    """Encode an OpenAI-compatible chat.completion.chunk SSE frame."""
    delta: dict[str, Any] = {}
    if role is not None:
        delta["role"] = role
    if content is not None:
        delta["content"] = content

    payload: dict[str, Any] = {
        "id": completion_id,
        "object": "chat.completion.chunk",
        "created": created,
        "model": model,
        "choices": [
            {
                "index": 0,
                "delta": delta,
                "finish_reason": finish_reason,
            }
        ],
    }
    if usage is not None:
        payload["usage"] = usage
    if gateway_meta is not None:
        payload["x_gateway"] = gateway_meta
    return f"data: {json.dumps(payload, separators=(',', ':'))}\n\n"


class ResilientGatewayOrchestrator:
    """Coordinates semantic cache, atomic budgets, circuit breakers, and mid-stream failover."""

    def __init__(
        self,
        config: GatewayConfig,
        router: ProviderRouter,
        provider_client: OpenAICompatibleProviderClient,
        budget_store: AtomicBudgetStore,
        semantic_cache: SemanticCache,
        metrics: MetricsRegistry,
        trace_buffer: TraceBuffer,
    ) -> None:
        self.config = config
        self.router = router
        self.provider_client = provider_client
        self.budget_store = budget_store
        self.semantic_cache = semantic_cache
        self.metrics = metrics
        self.trace_buffer = trace_buffer

    def _estimate_worst_case(
        self,
        messages: list[dict[str, Any]],
        max_tokens: int,
        candidates: list[ProviderSpec],
    ) -> tuple[float, int]:
        prompt_tokens = estimate_messages_tokens(messages)
        est_total_tokens = prompt_tokens + max_tokens
        if not candidates:
            return 0.0, est_total_tokens
        worst_cost = max(c.cost_usd(prompt_tokens, max_tokens) for c in candidates)
        return worst_cost * self.config.reservation_safety_factor, est_total_tokens

    def _can_use_cache(self, temperature: float, bypass_cache: bool) -> bool:
        return self.config.cache_enabled and not bypass_cache and temperature <= 0.3

    def prepare_request(
        self,
        *,
        user_id: str,
        messages: list[dict[str, Any]],
        requested_model: str,
        max_tokens: int,
        temperature: float,
        stream: bool,
        bypass_cache: bool,
    ) -> tuple[RequestTrace, Any, BudgetReservation | None]:
        """Run semantic cache lookup and atomic budget reservation before streaming.

        Doing this synchronously before returning `StreamingResponse` guarantees that
        exhausted budgets always receive a clean `HTTP 402 Payment Required` status code.
        """
        req_id = f"chatcmpl-{uuid.uuid4().hex[:18]}"
        _, prompt_preview = self.semantic_cache.build_cache_key(messages)
        trace = RequestTrace(
            request_id=req_id,
            user_id=user_id,
            started_at=time.time(),
            stream=stream,
            requested_model=requested_model,
            prompt_preview=prompt_preview[:140],
        )

        # 1. Semantic cache lookup ($0 upstream cost; local ONNX cosine >= 0.92).
        cache_res = None
        if self._can_use_cache(temperature, bypass_cache):
            cache_res = self.semantic_cache.lookup(messages)
            trace.cache_lookup_ms = cache_res.lookup_ms
            trace.cache_similarity = cache_res.similarity
            if cache_res.hit and cache_res.entry is not None:
                trace.cache_hit = True
                trace.final_provider = "semantic_cache"
                trace.final_model = cache_res.entry.model_id
                self.metrics.inc("gateway_cache_hits_total")
                self.metrics.observe_ms("gateway_cache_lookup_ms", cache_res.lookup_ms)
                return trace, cache_res, None
            self.metrics.inc("gateway_cache_misses_total")

        # 2. Atomic pre-call budget reservation (raises BudgetExhaustedError -> HTTP 402).
        candidates = self.router.ordered_candidates(requested_model=requested_model)
        est_usd, est_tokens = self._estimate_worst_case(messages, max_tokens, candidates)
        reservation = self.budget_store.reserve(user_id, est_usd, est_tokens)
        return trace, cache_res, reservation

    async def stream_response(
        self,
        *,
        trace: RequestTrace,
        cache_res: Any,
        reservation: BudgetReservation | None,
        messages: list[dict[str, Any]],
        requested_model: str,
        max_tokens: int,
        temperature: float,
        bypass_cache: bool,
        request_chaos: dict[str, Any] | None = None,
    ) -> AsyncIterator[str]:
        """Yield OpenAI SSE frames with mid-stream provider kill detection and recovery."""
        t_start = time.perf_counter()
        created = int(time.time())

        # Fast path: semantic cache hit served as SSE at $0 upstream cost.
        if trace.cache_hit and cache_res is not None and cache_res.entry is not None:
            entry = cache_res.entry
            yield format_sse_chunk(
                completion_id=trace.request_id,
                created=created,
                model=entry.model_id,
                role="assistant",
                content="",
                gateway_meta={
                    "cache": "hit",
                    "similarity": round(cache_res.similarity, 4),
                    "provider": "semantic_cache",
                    "cost_usd": 0.0,
                },
            )
            ttft_ms = (time.perf_counter() - t_start) * 1000.0
            trace.ttft_ms = ttft_ms
            # Emit response in clean chunks so SSE clients behave identically to live streams.
            words = entry.response_text.split(" ")
            chunk_size = 8
            for i in range(0, len(words), chunk_size):
                piece = " ".join(words[i : i + chunk_size])
                if i + chunk_size < len(words):
                    piece += " "
                trace.chunks_emitted += 1
                yield format_sse_chunk(
                    completion_id=trace.request_id,
                    created=created,
                    model=entry.model_id,
                    content=piece,
                )
            trace.status = "completed"
            trace.total_ms = (time.perf_counter() - t_start) * 1000.0
            trace.response_preview = entry.response_text[:200]
            self.metrics.inc(
                "gateway_requests_total", status="cache_hit", provider="semantic_cache"
            )
            self.metrics.observe_ms("gateway_ttft_ms", trace.ttft_ms, provider="semantic_cache")
            self.metrics.observe_ms("gateway_request_ms", trace.total_ms, provider="semantic_cache")
            self.trace_buffer.add(trace)
            yield format_sse_chunk(
                completion_id=trace.request_id,
                created=created,
                model=entry.model_id,
                finish_reason="stop",
                usage={
                    "prompt_tokens": 0,
                    "completion_tokens": 0,
                    "total_tokens": 0,
                },
            )
            yield "data: [DONE]\n\n"
            return

        # Live upstream path with multi-provider routing + mid-stream failover.
        tried: set[str] = set()
        accumulated_text = ""
        sent_role_header = False
        total_prompt_tokens = 0
        total_completion_tokens = 0
        total_cost_usd = 0.0
        finish_reason: str | None = None
        last_error: str | None = None
        active_model_id = requested_model
        completed_cleanly = False
        reservation_settled = False
        active_attempt_spec: ProviderSpec | None = None
        active_attempt_prompt_tokens = 0
        active_attempt_emitted_text = ""
        active_attempt_settled = True

        try:
            for attempt in range(self.config.max_failover_attempts):
                candidates = self.router.ordered_candidates(
                    requested_model=requested_model, exclude=tried
                )
                if not candidates:
                    break
                # Acquire a dispatch slot (claiming the single HALF_OPEN probe only for
                # the provider actually dispatched); fall back to fail-open soonest candidate
                # if every remaining breaker is OPEN or already probing.
                spec: ProviderSpec | None = None
                acquired_slot = False
                for cand in candidates:
                    if self.router.breakers[cand.name].allow_request():
                        spec = cand
                        acquired_slot = True
                        break
                if spec is None:
                    spec = candidates[0]
                tried.add(spec.name)
                trace.providers_tried.append(spec.name)
                trace.models_tried.append(spec.model_id)
                active_model_id = spec.model_id

                is_continuation = len(accumulated_text) > 0
                call_messages = (
                    build_continuation_messages(messages, accumulated_text)
                    if is_continuation
                    else messages
                )
                remaining_tokens = max(
                    16, max_tokens - estimate_tokens(accumulated_text)
                )

                attempt_start = time.perf_counter()
                attempt_first_tok_ms: float | None = None
                attempt_prompt_tokens = estimate_messages_tokens(call_messages)
                attempt_completion_tokens = 0
                overlap_buffer = ""
                overlap_flushed = not is_continuation

                active_attempt_spec = spec
                active_attempt_prompt_tokens = attempt_prompt_tokens
                active_attempt_emitted_text = ""
                active_attempt_settled = False
                outcome_recorded = False

                try:
                    async for delta in self.provider_client.stream_chat(
                        spec,
                        call_messages,
                        max_tokens=remaining_tokens,
                        temperature=temperature,
                        request_chaos=request_chaos if attempt == 0 else None,
                    ):
                        if delta.prompt_tokens is not None:
                            attempt_prompt_tokens = delta.prompt_tokens
                            active_attempt_prompt_tokens = attempt_prompt_tokens
                        if delta.completion_tokens is not None:
                            attempt_completion_tokens = delta.completion_tokens

                        if delta.content:
                            text_piece = delta.content
                            if not overlap_flushed:
                                overlap_buffer += text_piece
                                if len(overlap_buffer) < 40 and delta.finish_reason is None:
                                    continue
                                text_piece = strip_prefix_overlap(accumulated_text, overlap_buffer)
                                overlap_buffer = ""
                                overlap_flushed = True
                                if not text_piece:
                                    continue

                            if attempt_first_tok_ms is None:
                                attempt_first_tok_ms = (
                                    time.perf_counter() - attempt_start
                                ) * 1000.0
                                if trace.ttft_ms is None:
                                    trace.ttft_ms = (time.perf_counter() - t_start) * 1000.0
                                if is_continuation and trace.failover_events:
                                    ev = trace.failover_events[-1]
                                    ev.fallback_provider = spec.name
                                    ev.fallback_model = spec.model_id
                                    ev.recovery_ms = round(attempt_first_tok_ms, 2)

                            if not sent_role_header:
                                sent_role_header = True
                                yield format_sse_chunk(
                                    completion_id=trace.request_id,
                                    created=created,
                                    model=spec.model_id,
                                    role="assistant",
                                    content="",
                                    gateway_meta={"cache": "miss", "provider": spec.name},
                                )

                            accumulated_text += text_piece
                            active_attempt_emitted_text += text_piece
                            trace.chunks_emitted += 1
                            yield format_sse_chunk(
                                completion_id=trace.request_id,
                                created=created,
                                model=spec.model_id,
                                content=text_piece,
                            )

                        if delta.finish_reason:
                            finish_reason = delta.finish_reason

                    # Flush any remaining short continuation buffer if stream ended quickly.
                    if not overlap_flushed and overlap_buffer:
                        text_piece = strip_prefix_overlap(accumulated_text, overlap_buffer)
                        if text_piece:
                            if attempt_first_tok_ms is None:
                                attempt_first_tok_ms = (
                                    time.perf_counter() - attempt_start
                                ) * 1000.0
                                if is_continuation and trace.failover_events:
                                    ev = trace.failover_events[-1]
                                    ev.fallback_provider = spec.name
                                    ev.fallback_model = spec.model_id
                                    ev.recovery_ms = round(attempt_first_tok_ms, 2)
                            accumulated_text += text_piece
                            active_attempt_emitted_text += text_piece
                            trace.chunks_emitted += 1
                            yield format_sse_chunk(
                                completion_id=trace.request_id,
                                created=created,
                                model=spec.model_id,
                                content=text_piece,
                            )

                    if attempt_completion_tokens == 0:
                        attempt_completion_tokens = estimate_tokens(active_attempt_emitted_text)
                    total_prompt_tokens += attempt_prompt_tokens
                    total_completion_tokens += attempt_completion_tokens
                    total_cost_usd += spec.cost_usd(
                        attempt_prompt_tokens, attempt_completion_tokens
                    )
                    active_attempt_settled = True

                    self.router.breakers[spec.name].record_success(ttft_ms=attempt_first_tok_ms)
                    outcome_recorded = True
                    trace.final_provider = spec.name
                    trace.final_model = spec.model_id
                    if is_continuation:
                        trace.mid_stream_recovered = True
                        self.metrics.inc(
                            "gateway_mid_stream_recoveries_total",
                            fallback=spec.name,
                        )
                    completed_cleanly = True
                    break

                except MidStreamAbortError as exc:
                    last_error = exc.reason
                    partial_out = max(1, estimate_tokens(active_attempt_emitted_text))
                    total_prompt_tokens += attempt_prompt_tokens
                    total_completion_tokens += partial_out
                    total_cost_usd += spec.cost_usd(attempt_prompt_tokens, partial_out)
                    active_attempt_settled = True

                    self.router.breakers[spec.name].record_failure(
                        exc.reason, mid_stream=True
                    )
                    outcome_recorded = True
                    self.metrics.inc(
                        "gateway_mid_stream_kills_total", provider=spec.name
                    )
                    trace.failover_events.append(
                        FailoverEvent(
                            timestamp=time.time(),
                            elapsed_ms=round((time.perf_counter() - t_start) * 1000.0, 2),
                            failed_provider=spec.name,
                            failed_model=spec.model_id,
                            reason=exc.reason,
                            mid_stream=True,
                            tokens_emitted_before_kill=exc.tokens_emitted,
                            prefix_chars=len(accumulated_text),
                        )
                    )
                    continue

                except ProviderError as exc:
                    last_error = exc.reason
                    active_attempt_settled = True
                    self.router.breakers[spec.name].record_failure(
                        exc.reason, mid_stream=False
                    )
                    outcome_recorded = True
                    self.metrics.inc(
                        "gateway_provider_errors_total", provider=spec.name
                    )
                    trace.failover_events.append(
                        FailoverEvent(
                            timestamp=time.time(),
                            elapsed_ms=round((time.perf_counter() - t_start) * 1000.0, 2),
                            failed_provider=spec.name,
                            failed_model=spec.model_id,
                            reason=exc.reason,
                            mid_stream=False,
                            tokens_emitted_before_kill=0,
                            prefix_chars=len(accumulated_text),
                        )
                    )
                    continue

                finally:
                    if acquired_slot and not outcome_recorded:
                        self.router.breakers[spec.name].release_probe()

            if completed_cleanly:
                trace.status = "completed"
                trace.prompt_tokens = total_prompt_tokens
                trace.completion_tokens = total_completion_tokens
                trace.cost_usd = total_cost_usd
                trace.response_preview = accumulated_text[:200]
                trace.total_ms = (time.perf_counter() - t_start) * 1000.0

                if reservation is not None and not reservation_settled:
                    self.budget_store.finalize(
                        reservation.reservation_id,
                        actual_usd=total_cost_usd,
                        actual_tokens=total_prompt_tokens + total_completion_tokens,
                    )
                    reservation_settled = True

                if self._can_use_cache(temperature, bypass_cache) and accumulated_text.strip():
                    self.semantic_cache.store(
                        messages,
                        response_text=accumulated_text,
                        model_id=active_model_id,
                        prompt_tokens=total_prompt_tokens,
                        completion_tokens=total_completion_tokens,
                        original_cost_usd=total_cost_usd,
                    )
                self.metrics.inc(
                    "gateway_requests_total",
                    status="ok",
                    provider=trace.final_provider or "unknown",
                )
                yield format_sse_chunk(
                    completion_id=trace.request_id,
                    created=created,
                    model=active_model_id,
                    finish_reason=finish_reason or "stop",
                    usage={
                        "prompt_tokens": total_prompt_tokens,
                        "completion_tokens": total_completion_tokens,
                        "total_tokens": total_prompt_tokens + total_completion_tokens,
                    },
                    gateway_meta={
                        "provider": trace.final_provider,
                        "mid_stream_recovered": trace.mid_stream_recovered,
                        "failovers": len(trace.failover_events),
                        "cost_usd": round(total_cost_usd, 6),
                    },
                )
                yield "data: [DONE]\n\n"
            else:
                trace.status = "failed"
                trace.http_status = 502 if not sent_role_header else 200
                trace.error = last_error or "all_providers_failed"
                if reservation is not None and not reservation_settled:
                    if accumulated_text:
                        self.budget_store.finalize(
                            reservation.reservation_id,
                            actual_usd=total_cost_usd,
                            actual_tokens=total_prompt_tokens + total_completion_tokens,
                        )
                    else:
                        self.budget_store.release(reservation.reservation_id)
                    reservation_settled = True
                err_frame = {
                    "error": {
                        "message": f"All upstream providers failed: {trace.error}",
                        "type": "upstream_unavailable",
                    }
                }
                self.metrics.inc("gateway_requests_total", status="failed", provider="none")
                yield f"data: {json.dumps(err_frame)}\n\n"
                yield "data: [DONE]\n\n"
        finally:
            if (
                not active_attempt_settled
                and active_attempt_spec is not None
                and active_attempt_emitted_text
            ):
                # Account for partial tokens already streamed before a client disconnect.
                partial_out = max(1, estimate_tokens(active_attempt_emitted_text))
                total_prompt_tokens += active_attempt_prompt_tokens
                total_completion_tokens += partial_out
                total_cost_usd += active_attempt_spec.cost_usd(
                    active_attempt_prompt_tokens, partial_out
                )
                trace.prompt_tokens = total_prompt_tokens
                trace.completion_tokens = total_completion_tokens
                trace.cost_usd = total_cost_usd
                active_attempt_settled = True
            if reservation is not None and not reservation_settled:
                if accumulated_text:
                    self.budget_store.finalize(
                        reservation.reservation_id,
                        actual_usd=total_cost_usd,
                        actual_tokens=total_prompt_tokens + total_completion_tokens,
                    )
                else:
                    self.budget_store.release(reservation.reservation_id)
                reservation_settled = True
            if trace.total_ms == 0.0:
                trace.total_ms = (time.perf_counter() - t_start) * 1000.0
            if trace.ttft_ms is not None:
                self.metrics.observe_ms(
                    "gateway_ttft_ms",
                    trace.ttft_ms,
                    provider=trace.final_provider or "unknown",
                )
            self.metrics.observe_ms(
                "gateway_request_ms",
                trace.total_ms,
                provider=trace.final_provider or "unknown",
            )
            self.trace_buffer.add(trace)

    async def complete_response(
        self,
        *,
        trace: RequestTrace,
        cache_res: Any,
        reservation: BudgetReservation | None,
        messages: list[dict[str, Any]],
        requested_model: str,
        max_tokens: int,
        temperature: float,
        bypass_cache: bool,
        request_chaos: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Collect resilient streaming response into a standard non-streaming JSON body."""
        parts: list[str] = []
        finish_reason = "stop"
        usage: dict[str, int] = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
        model_id = requested_model
        error_payload: dict[str, Any] | None = None

        async for frame in self.stream_response(
            trace=trace,
            cache_res=cache_res,
            reservation=reservation,
            messages=messages,
            requested_model=requested_model,
            max_tokens=max_tokens,
            temperature=temperature,
            bypass_cache=bypass_cache,
            request_chaos=request_chaos,
        ):
            line = frame.strip()
            if not line.startswith("data:"):
                continue
            raw = line[5:].strip()
            if raw == "[DONE]":
                break
            obj = json.loads(raw)
            if "error" in obj:
                error_payload = obj["error"]
                continue
            model_id = obj.get("model", model_id)
            if "usage" in obj:
                usage = obj["usage"]
            choices = obj.get("choices") or []
            if choices:
                delta = choices[0].get("delta") or {}
                if delta.get("content"):
                    parts.append(delta["content"])
                if choices[0].get("finish_reason"):
                    finish_reason = choices[0]["finish_reason"]

        if error_payload is not None and trace.status == "failed":
            msg = error_payload.get("message", "all_providers_failed")
            raise ProviderError("gateway", msg, 502)

        return {
            "id": trace.request_id,
            "object": "chat.completion",
            "created": int(trace.started_at),
            "model": model_id,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": "".join(parts)},
                    "finish_reason": finish_reason,
                }
            ],
            "usage": usage,
            "x_gateway": {
                "cache": "hit" if trace.cache_hit else "miss",
                "cache_similarity": round(trace.cache_similarity, 4),
                "provider": trace.final_provider,
                "providers_tried": trace.providers_tried,
                "mid_stream_recovered": trace.mid_stream_recovered,
                "failovers": len(trace.failover_events),
                "cost_usd": round(trace.cost_usd, 6),
                "ttft_ms": round(trace.ttft_ms, 2) if trace.ttft_ms is not None else None,
                "total_ms": round(trace.total_ms, 2),
            },
        }
