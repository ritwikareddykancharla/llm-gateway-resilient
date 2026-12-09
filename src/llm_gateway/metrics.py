"""Lightweight Prometheus text-format metrics collector."""

from __future__ import annotations

import threading
from collections import defaultdict


class MetricsRegistry:
    """Thread-safe counter, gauge, and latency histogram registry."""

    LATENCY_BUCKETS_MS = (5.0, 15.0, 50.0, 150.0, 500.0, 1000.0, 2500.0, 5000.0, 15000.0)

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._counters: dict[tuple[str, tuple[tuple[str, str], ...]], float] = defaultdict(float)
        self._hist_counts: dict[tuple[str, tuple[tuple[str, str], ...]], list[int]] = {}
        self._hist_sums: dict[tuple[str, tuple[tuple[str, str], ...]], float] = defaultdict(float)
        self._hist_totals: dict[tuple[str, tuple[tuple[str, str], ...]], int] = defaultdict(int)

    def inc(self, name: str, value: float = 1.0, **labels: str) -> None:
        key = (name, tuple(sorted((k, str(v)) for k, v in labels.items())))
        with self._lock:
            self._counters[key] += value

    def observe_ms(self, name: str, value_ms: float, **labels: str) -> None:
        key = (name, tuple(sorted((k, str(v)) for k, v in labels.items())))
        with self._lock:
            buckets = self._hist_counts.get(key)
            if buckets is None:
                buckets = [0] * (len(self.LATENCY_BUCKETS_MS) + 1)
                self._hist_counts[key] = buckets
            for i, bound in enumerate(self.LATENCY_BUCKETS_MS):
                if value_ms <= bound:
                    buckets[i] += 1
            buckets[-1] += 1
            self._hist_sums[key] += value_ms
            self._hist_totals[key] += 1

    def render_prometheus(self) -> str:
        lines: list[str] = []
        with self._lock:
            seen_counters: set[str] = set()
            for (name, labels), val in sorted(self._counters.items()):
                if name not in seen_counters:
                    lines.append(f"# TYPE {name} counter")
                    seen_counters.add(name)
                lbl = self._fmt_labels(labels)
                lines.append(f"{name}{lbl} {val}")

            seen_hists: set[str] = set()
            for (name, labels), buckets in sorted(self._hist_counts.items()):
                if name not in seen_hists:
                    lines.append(f"# TYPE {name} histogram")
                    seen_hists.add(name)
                for bound, count in zip(self.LATENCY_BUCKETS_MS, buckets[:-1], strict=True):
                    lbl = self._fmt_labels(labels + (("le", str(bound)),))
                    lines.append(f"{name}_bucket{lbl} {count}")
                inf_lbl = self._fmt_labels(labels + (("le", "+Inf"),))
                lines.append(f"{name}_bucket{inf_lbl} {buckets[-1]}")
                base_lbl = self._fmt_labels(labels)
                lines.append(f"{name}_sum{base_lbl} {self._hist_sums[(name, labels)]:.3f}")
                lines.append(f"{name}_count{base_lbl} {self._hist_totals[(name, labels)]}")
        return "\n".join(lines) + ("\n" if lines else "")

    @staticmethod
    def _fmt_labels(labels: tuple[tuple[str, str], ...]) -> str:
        if not labels:
            return ""
        inner = ",".join(f'{k}="{v}"' for k, v in labels)
        return "{" + inner + "}"
