"""Unit tests for atomic SQLite per-user budgets and concurrency contention."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from llm_gateway.budget import AtomicBudgetStore, BudgetExhaustedError, NaiveBudgetStore


def test_atomic_budget_reserve_finalize_and_release(tmp_path) -> None:
    store = AtomicBudgetStore(str(tmp_path / "budget.db"), default_limit_usd=1.0)
    try:
        store.set_budget("alice", limit_usd=0.01, token_limit=500, reset_spent=True)
        res = store.reserve("alice", estimated_usd=0.004, estimated_tokens=200)
        snap_mid = store.get_budget("alice")
        assert snap_mid.reserved_usd == pytest.approx(0.004)
        assert snap_mid.remaining_usd == pytest.approx(0.006)

        snap_done = store.finalize(res.reservation_id, actual_usd=0.0025, actual_tokens=120)
        assert snap_done is not None
        assert snap_done.spent_usd == pytest.approx(0.0025)
        assert snap_done.reserved_usd == pytest.approx(0.0)
        assert snap_done.spent_tokens == 120

        # Reserve and release refunds cleanly.
        res2 = store.reserve("alice", estimated_usd=0.005, estimated_tokens=200)
        store.release(res2.reservation_id)
        snap_after = store.get_budget("alice")
        assert snap_after.reserved_usd == pytest.approx(0.0)
        assert snap_after.spent_usd == pytest.approx(0.0025)

        # Exceeding remaining USD raises BudgetExhaustedError.
        with pytest.raises(BudgetExhaustedError) as exc_info:
            store.reserve("alice", estimated_usd=0.009, estimated_tokens=50)
        assert exc_info.value.reason == "usd_budget_exhausted"

        # Exceeding token limit raises BudgetExhaustedError.
        with pytest.raises(BudgetExhaustedError) as exc_info_tok:
            store.reserve("alice", estimated_usd=0.001, estimated_tokens=400)
        assert exc_info_tok.value.reason == "token_budget_exhausted"
    finally:
        store.close()


def test_atomic_budget_zero_overrun_under_20_concurrent_threads(tmp_path) -> None:
    """20 concurrent threads contend for a $0.00050 budget (~4 calls worth) -> $0.00 overrun."""
    store = AtomicBudgetStore(str(tmp_path / "contention.db"))
    try:
        limit_usd = 0.00050
        est_usd = 0.00012
        actual_usd = 0.00010
        store.set_budget("burst-user", limit_usd=limit_usd, reset_spent=True)

        barrier = threading.Barrier(20)
        accepted = 0
        rejected = 0
        count_lock = threading.Lock()

        def worker() -> None:
            nonlocal accepted, rejected
            barrier.wait()
            try:
                res = store.reserve("burst-user", estimated_usd=est_usd, estimated_tokens=150)
            except BudgetExhaustedError:
                with count_lock:
                    rejected += 1
                return
            # Simulate upstream LLM call latency while reservation is held.
            time.sleep(0.02)
            store.finalize(res.reservation_id, actual_usd=actual_usd, actual_tokens=120)
            with count_lock:
                accepted += 1

        with ThreadPoolExecutor(max_workers=20) as pool:
            futs = [pool.submit(worker) for _ in range(20)]
            for f in futs:
                f.result()

        snap = store.get_budget("burst-user")
        assert accepted + rejected == 20
        assert accepted == 4  # floor(0.00050 / 0.00012) == 4
        assert rejected == 16
        assert snap.reserved_usd == pytest.approx(0.0)
        assert snap.spent_usd <= limit_usd + 1e-12
        assert snap.to_dict()["overrun_usd"] == 0.0
    finally:
        store.close()


def test_naive_budget_overruns_under_concurrency() -> None:
    """Demonstrate why check-then-act without reservations overruns under concurrency."""
    naive = NaiveBudgetStore()
    limit_usd = 0.00050
    naive.set_budget("burst-user", limit_usd=limit_usd, reset_spent=True)
    barrier = threading.Barrier(10)

    def worker() -> None:
        barrier.wait()
        naive.check_pre_call("burst-user", estimated_usd=0.00012)
        time.sleep(0.02)
        naive.record_post_call("burst-user", actual_usd=0.00010, actual_tokens=100)

    with ThreadPoolExecutor(max_workers=10) as pool:
        for f in [pool.submit(worker) for _ in range(10)]:
            f.result()

    snap = naive.get_budget("burst-user")
    assert snap.spent_usd > limit_usd  # all 10 passed check before any recorded spend
