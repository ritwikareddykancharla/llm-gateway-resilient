"""Unit tests for sliding-window circuit breakers and multi-provider routing."""

from __future__ import annotations

from llm_gateway.circuit_breaker import BreakerState, ProviderRouter, SlidingWindowBreaker
from llm_gateway.config import ProviderSpec


class FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _specs() -> list[ProviderSpec]:
    return [
        ProviderSpec(
            "primary", "Qwen/Qwen2.5-72B-Instruct", "http://x/1", 0.35, 0.40, "primary", 0
        ),
        ProviderSpec(
            "fallback_1",
            "meta-llama/Llama-3.3-70B-Instruct",
            "http://x/2",
            0.30,
            0.40,
            "fallback",
            1,
        ),
        ProviderSpec(
            "fast_tier", "meta-llama/Llama-3.1-8B-Instruct", "http://x/3", 0.05, 0.08, "fast", 2
        ),
    ]


def test_breaker_opens_on_consecutive_failures_and_recovers_via_half_open() -> None:
    clock = FakeClock()
    breaker = SlidingWindowBreaker(
        "primary",
        failure_threshold=3,
        cooldown_seconds=10.0,
        max_cooldown_seconds=40.0,
        clock=clock,
    )
    assert breaker.state() == BreakerState.CLOSED
    assert breaker.allow_request()

    breaker.record_failure("http_503")
    breaker.record_failure("http_503")
    assert breaker.state() == BreakerState.CLOSED

    breaker.record_failure("mid_stream_kill", mid_stream=True)
    assert breaker.state() == BreakerState.OPEN
    assert not breaker.allow_request()
    assert breaker.mid_stream_kills == 1

    # Advance past cooldown -> HALF_OPEN allows exactly one probe.
    clock.advance(10.5)
    assert breaker.allow_request()
    assert breaker.state() == BreakerState.HALF_OPEN
    assert not breaker.allow_request()  # second concurrent probe blocked

    # Probe fails -> re-opens with doubled cooldown (20s).
    breaker.record_failure("timeout")
    assert breaker.state() == BreakerState.OPEN
    clock.advance(15.0)
    assert not breaker.allow_request()
    clock.advance(6.0)
    assert breaker.allow_request()

    # Probe succeeds -> CLOSED and cooldown reset.
    breaker.record_success(ttft_ms=120.0)
    assert breaker.state() == BreakerState.CLOSED
    assert breaker.allow_request()
    snap = breaker.snapshot()
    assert snap["ewma_ttft_ms"] == 120.0


def test_breaker_trips_on_sliding_window_error_rate() -> None:
    clock = FakeClock()
    breaker = SlidingWindowBreaker(
        "primary",
        window_seconds=20.0,
        failure_threshold=5,
        min_samples=4,
        failure_rate_threshold=0.5,
        cooldown_seconds=10.0,
        clock=clock,
    )
    breaker.record_success(100.0)
    breaker.record_failure("err")
    breaker.record_success(110.0)
    assert breaker.state() == BreakerState.CLOSED

    # 4th sample makes 2/4 = 50% error rate -> trips OPEN.
    breaker.record_failure("err")
    assert breaker.state() == BreakerState.OPEN


def test_router_skips_open_breakers_and_honors_tier_preference() -> None:
    clock = FakeClock()
    router = ProviderRouter(_specs(), failure_threshold=2, cooldown_seconds=15.0, clock=clock)

    # Tier hint "fast" puts fast_tier first.
    fast_order = [p.name for p in router.ordered_candidates(requested_model="fast")]
    assert fast_order[0] == "fast_tier"

    # Trip primary breaker -> fallback_1 becomes first candidate.
    router.breakers["primary"].record_failure("kill", mid_stream=True)
    router.breakers["primary"].record_failure("kill", mid_stream=True)
    assert router.breakers["primary"].state() == BreakerState.OPEN

    candidates = [p.name for p in router.ordered_candidates(requested_model="auto")]
    assert candidates == ["fallback_1", "fast_tier"]

    # If every breaker is OPEN, router still returns soonest-recovering provider (fail-open).
    clock.advance(5.0)
    router.breakers["fallback_1"].record_failure("err")
    router.breakers["fallback_1"].record_failure("err")
    router.breakers["fast_tier"].record_failure("err")
    router.breakers["fast_tier"].record_failure("err")
    candidates_all_open = [p.name for p in router.ordered_candidates()]
    assert candidates_all_open[0] == "primary"  # opened earliest -> smallest remaining cooldown


def test_ordered_candidates_is_side_effect_free_across_half_open_cooldown() -> None:
    """Calling ordered_candidates() twice (e.g. prepare_request then stream_response)
    must not leak the single HALF_OPEN probe slot before actual dispatch."""
    clock = FakeClock()
    router = ProviderRouter(_specs(), failure_threshold=2, cooldown_seconds=10.0, clock=clock)

    router.breakers["primary"].record_failure("kill", mid_stream=True)
    router.breakers["primary"].record_failure("kill", mid_stream=True)
    assert router.breakers["primary"].state() == BreakerState.OPEN

    # Advance past cooldown; repeated candidate lookups must NOT consume the probe slot.
    clock.advance(11.0)
    first_lookup = [p.name for p in router.ordered_candidates()]
    second_lookup = [p.name for p in router.ordered_candidates()]
    assert first_lookup[0] == "primary"
    assert second_lookup[0] == "primary"

    # Explicit dispatch acquisition claims the single HALF_OPEN probe slot.
    assert router.breakers["primary"].allow_request() is True
    assert router.breakers["primary"].state() == BreakerState.HALF_OPEN
    assert router.breakers["primary"].can_route() is False

    # Releasing a cancelled probe frees the slot for the next caller.
    router.breakers["primary"].release_probe()
    assert router.breakers["primary"].can_route() is True
    assert router.breakers["primary"].allow_request() is True

    # Probe success closes the breaker and resets stale pre-open failure samples.
    router.breakers["primary"].record_success(ttft_ms=95.0)
    assert router.breakers["primary"].state() == BreakerState.CLOSED
    assert router.breakers["primary"].snapshot()["window_samples"] == 1
    assert router.breakers["primary"].snapshot()["window_error_rate"] == 0.0
