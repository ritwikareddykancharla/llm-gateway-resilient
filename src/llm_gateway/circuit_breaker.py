"""Sliding-window circuit breakers and provider health routing."""

from __future__ import annotations

import threading
import time
from collections import deque
from dataclasses import dataclass
from enum import StrEnum

from llm_gateway.config import ProviderSpec


class BreakerState(StrEnum):
    CLOSED = "closed"
    OPEN = "open"
    HALF_OPEN = "half_open"


@dataclass(frozen=True)
class OutcomeSample:
    ts: float
    success: bool
    ttft_ms: float | None
    error_kind: str | None


class SlidingWindowBreaker:
    """Per-provider sliding-window circuit breaker with half-open probe gating."""

    def __init__(
        self,
        provider_name: str,
        *,
        window_seconds: float = 30.0,
        failure_threshold: int = 3,
        min_samples: int = 4,
        failure_rate_threshold: float = 0.5,
        cooldown_seconds: float = 10.0,
        max_cooldown_seconds: float = 60.0,
        clock: callable | None = None,
    ) -> None:
        self.provider_name = provider_name
        self.window_seconds = window_seconds
        self.failure_threshold = failure_threshold
        self.min_samples = min_samples
        self.failure_rate_threshold = failure_rate_threshold
        self.base_cooldown_seconds = cooldown_seconds
        self.max_cooldown_seconds = max_cooldown_seconds
        self._clock = clock or time.monotonic

        self._lock = threading.Lock()
        self._state = BreakerState.CLOSED
        self._samples: deque[OutcomeSample] = deque()
        self._consecutive_failures = 0
        self._opened_at: float | None = None
        self._current_cooldown = cooldown_seconds
        self._half_open_in_flight = False

        self.total_requests = 0
        self.total_failures = 0
        self.mid_stream_kills = 0
        self.state_transitions = 0
        self._ewma_ttft_ms: float | None = None

    def _prune(self, now: float) -> None:
        cutoff = now - self.window_seconds
        while self._samples and self._samples[0].ts < cutoff:
            self._samples.popleft()

    def state(self) -> BreakerState:
        with self._lock:
            now = self._clock()
            if (
                self._state == BreakerState.OPEN
                and self._opened_at is not None
                and now - self._opened_at >= self._current_cooldown
            ):
                self._state = BreakerState.HALF_OPEN
                self._half_open_in_flight = False
                self.state_transitions += 1
            return self._state

    def can_route(self) -> bool:
        """Side-effect-free readiness check for candidate ordering/cost estimation."""
        with self._lock:
            now = self._clock()
            self._prune(now)
            if self._state == BreakerState.CLOSED:
                return True
            if self._state == BreakerState.OPEN:
                return (
                    self._opened_at is not None
                    and now - self._opened_at >= self._current_cooldown
                )
            return not self._half_open_in_flight

    def allow_request(self) -> bool:
        """Acquire permission to dispatch a request (claims single HALF_OPEN probe slot)."""
        with self._lock:
            now = self._clock()
            self._prune(now)
            if self._state == BreakerState.CLOSED:
                return True
            if self._state == BreakerState.OPEN:
                if self._opened_at is not None and now - self._opened_at >= self._current_cooldown:
                    self._state = BreakerState.HALF_OPEN
                    self._half_open_in_flight = True
                    self.state_transitions += 1
                    return True
                return False
            # HALF_OPEN: allow one concurrent probe at a time
            if not self._half_open_in_flight:
                self._half_open_in_flight = True
                return True
            return False

    def release_probe(self) -> None:
        """Release an acquired HALF_OPEN probe slot if the request was cancelled before outcome."""
        with self._lock:
            if self._state == BreakerState.HALF_OPEN and self._half_open_in_flight:
                self._half_open_in_flight = False

    def record_success(self, ttft_ms: float | None = None) -> None:
        with self._lock:
            now = self._clock()
            self._prune(now)
            self._samples.append(OutcomeSample(now, True, ttft_ms, None))
            self.total_requests += 1
            self._consecutive_failures = 0
            if ttft_ms is not None:
                if self._ewma_ttft_ms is None:
                    self._ewma_ttft_ms = ttft_ms
                else:
                    self._ewma_ttft_ms = 0.3 * ttft_ms + 0.7 * self._ewma_ttft_ms

            if self._state in (BreakerState.HALF_OPEN, BreakerState.OPEN):
                # Clear pre-open failure samples so a recovered provider does not
                # immediately re-trip on the sliding-window error rate from old errors.
                self._samples.clear()
                self._samples.append(OutcomeSample(now, True, ttft_ms, None))
                self._state = BreakerState.CLOSED
                self._opened_at = None
                self._current_cooldown = self.base_cooldown_seconds
                self._half_open_in_flight = False
                self.state_transitions += 1

    def record_failure(self, error_kind: str = "error", *, mid_stream: bool = False) -> None:
        with self._lock:
            now = self._clock()
            self._prune(now)
            self._samples.append(OutcomeSample(now, False, None, error_kind))
            self.total_requests += 1
            self.total_failures += 1
            if mid_stream:
                self.mid_stream_kills += 1
            self._consecutive_failures += 1

            if self._state == BreakerState.HALF_OPEN:
                self._state = BreakerState.OPEN
                self._opened_at = now
                self._half_open_in_flight = False
                self._current_cooldown = min(
                    self._current_cooldown * 2.0, self.max_cooldown_seconds
                )
                self.state_transitions += 1
                return

            if self._state == BreakerState.CLOSED:
                window_total = len(self._samples)
                window_failures = sum(1 for s in self._samples if not s.success)
                rate_tripped = (
                    window_total >= self.min_samples
                    and (window_failures / window_total) >= self.failure_rate_threshold
                )
                if self._consecutive_failures >= self.failure_threshold or rate_tripped:
                    self._state = BreakerState.OPEN
                    self._opened_at = now
                    self._half_open_in_flight = False
                    self.state_transitions += 1

    def reset(self) -> None:
        with self._lock:
            self._state = BreakerState.CLOSED
            self._samples.clear()
            self._consecutive_failures = 0
            self._opened_at = None
            self._current_cooldown = self.base_cooldown_seconds
            self._half_open_in_flight = False

    def time_until_retry(self) -> float:
        with self._lock:
            if self._state != BreakerState.OPEN or self._opened_at is None:
                return 0.0
            remaining = self._current_cooldown - (self._clock() - self._opened_at)
            return max(0.0, remaining)

    def snapshot(self) -> dict:
        with self._lock:
            now = self._clock()
            self._prune(now)
            if (
                self._state == BreakerState.OPEN
                and self._opened_at is not None
                and now - self._opened_at >= self._current_cooldown
            ):
                self._state = BreakerState.HALF_OPEN
                self._half_open_in_flight = False
                self.state_transitions += 1
            window_total = len(self._samples)
            window_failures = sum(1 for s in self._samples if not s.success)
            error_rate = (window_failures / window_total) if window_total > 0 else 0.0
            return {
                "provider": self.provider_name,
                "state": self._state.value,
                "window_samples": window_total,
                "window_error_rate": round(error_rate, 4),
                "consecutive_failures": self._consecutive_failures,
                "total_requests": self.total_requests,
                "total_failures": self.total_failures,
                "mid_stream_kills": self.mid_stream_kills,
                "ewma_ttft_ms": round(self._ewma_ttft_ms, 1) if self._ewma_ttft_ms else None,
                "cooldown_remaining_s": round(
                    max(0.0, self._current_cooldown - (now - self._opened_at))
                    if self._state == BreakerState.OPEN and self._opened_at is not None
                    else 0.0,
                    2,
                ),
                "state_transitions": self.state_transitions,
            }


class ProviderRouter:
    """Selects ordered provider candidates while respecting circuit-breaker state."""

    def __init__(
        self,
        providers: list[ProviderSpec],
        *,
        window_seconds: float = 30.0,
        failure_threshold: int = 3,
        min_samples: int = 4,
        failure_rate_threshold: float = 0.5,
        cooldown_seconds: float = 10.0,
        max_cooldown_seconds: float = 60.0,
        clock: callable | None = None,
    ) -> None:
        self.providers = sorted(providers, key=lambda p: p.priority)
        self.by_name: dict[str, ProviderSpec] = {p.name: p for p in self.providers}
        self.by_model: dict[str, ProviderSpec] = {p.model_id: p for p in self.providers}
        self.breakers: dict[str, SlidingWindowBreaker] = {
            p.name: SlidingWindowBreaker(
                p.name,
                window_seconds=window_seconds,
                failure_threshold=failure_threshold,
                min_samples=min_samples,
                failure_rate_threshold=failure_rate_threshold,
                cooldown_seconds=cooldown_seconds,
                max_cooldown_seconds=max_cooldown_seconds,
                clock=clock,
            )
            for p in self.providers
        }

    def ordered_candidates(
        self,
        requested_model: str | None = None,
        exclude: set[str] | None = None,
    ) -> list[ProviderSpec]:
        """Return candidate providers ordered by preference and circuit-breaker health."""
        excluded = exclude or set()
        ordered = list(self.providers)

        # Honor explicit model ID or tier hint as first preference.
        if requested_model and requested_model not in ("auto", "default"):
            preferred: ProviderSpec | None = None
            if requested_model in self.by_model:
                preferred = self.by_model[requested_model]
            elif requested_model in self.by_name:
                preferred = self.by_name[requested_model]
            elif requested_model in ("fast", "fast-tier", "cheap"):
                preferred = next((p for p in ordered if p.tier == "fast"), None)
            if preferred is not None:
                ordered = [preferred] + [p for p in ordered if p.name != preferred.name]

        allowed: list[ProviderSpec] = []
        blocked: list[ProviderSpec] = []
        for spec in ordered:
            if spec.name in excluded:
                continue
            if self.breakers[spec.name].can_route():
                allowed.append(spec)
            else:
                blocked.append(spec)

        if allowed:
            return allowed
        # If every circuit breaker is open, fail-open to the provider closest to recovery
        # so the gateway can still probe rather than permanently blackholing traffic.
        blocked.sort(key=lambda p: self.breakers[p.name].time_until_retry())
        return blocked

    def reset_all(self) -> None:
        for breaker in self.breakers.values():
            breaker.reset()

    def health_snapshot(self) -> list[dict]:
        rows = []
        for spec in self.providers:
            snap = self.breakers[spec.name].snapshot()
            snap["model_id"] = spec.model_id
            snap["tier"] = spec.tier
            snap["priority"] = spec.priority
            rows.append(snap)
        return rows
