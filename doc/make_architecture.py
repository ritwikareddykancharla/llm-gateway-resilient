"""Generates doc/architecture.excalidraw. Run from repository root:

    python3 doc/make_architecture.py
    node ../scripts/excalidraw-render/render.mjs doc/architecture.excalidraw doc/architecture.svg
"""

from __future__ import annotations

import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from excal import (  # noqa: E402
    BG_BLUE,
    BG_GRAY,
    BG_GREEN,
    BG_RED,
    BG_VIOLET,
    BG_YELLOW,
    GRAY,
    RED,
    STROKE_BLUE,
    STROKE_GREEN,
    STROKE_VIOLET,
    STROKE_YELLOW,
    Diagram,
)

d = Diagram()
d.title(
    "Resilient LLM Gateway",
    "Black arrows: normal & semantic-cache path.   Red dashed arrows: mid-stream primary kill -> continuation failover on same HTTP 200 SSE.",
)

# Column 1: OpenAI-compatible client
d.box(
    "client",
    36,
    315,
    224,
    110,
    "OpenAI Client\nPOST /v1/chat/completions\n(SSE stream or JSON)",
    bg=BG_GRAY,
    size=14,
)

# Column 2: Admission + Semantic Cache
d.group(330, 240, 290, 445, "Admission & Cache")
d.box(
    "api",
    350,
    295,
    250,
    150,
    "FastAPI Gateway\nX-User-Id / X-Cache-Bypass\nSSE Stream Orchestrator\nOverlap Prefix Trimmer",
    bg=BG_BLUE,
    stroke=STROKE_BLUE,
    size=14,
)
d.box(
    "cache",
    350,
    530,
    250,
    130,
    "Semantic Cache\nfastembed BGE-small ONNX\ncosine >= 0.92\n<15 ms latency, $0 cost",
    bg=BG_GREEN,
    stroke=STROKE_GREEN,
    size=14,
)

d.arrow(
    [(260, 370), (350, 370)],
    start="client",
    end="api",
    label="HTTP/SSE",
    label_at=(268, 344),
)
d.arrow(
    [(475, 445), (475, 530)],
    start="api",
    end="cache",
    both=True,
    label="embed + lookup\nhit -> SSE",
    label_at=(488, 466),
)

# Column 3: Atomic Budget + Circuit Breaker Router
d.group(690, 240, 310, 445, "Budgets & Routing")
d.box(
    "budget",
    710,
    295,
    270,
    150,
    "Atomic Budget Ledger\nSQLite BEGIN IMMEDIATE\nreserve -> finalize | release\nHTTP 402, $0.00 overrun",
    bg=BG_YELLOW,
    stroke=STROKE_YELLOW,
    size=14,
)
d.box(
    "router",
    710,
    530,
    270,
    130,
    "Multi-Provider Router\nSliding-Window Breakers\nCLOSED / OPEN / HALF_OPEN\nEWMA TTFT health tracking",
    bg=BG_VIOLET,
    stroke=STROKE_VIOLET,
    size=14,
)

d.arrow(
    [(600, 370), (710, 370)],
    start="api",
    end="budget",
    label="cache miss",
    label_at=(616, 344),
)
d.arrow(
    [(845, 445), (845, 530)],
    start="budget",
    end="router",
    label="reserved",
    label_at=(858, 476),
)

# Column 4: Live Upstream Providers (Hugging Face Router)
d.group(1120, 240, 390, 445, "Live Providers (HF Router)")
d.box(
    "p1",
    1140,
    285,
    350,
    78,
    "Primary: Qwen2.5-72B-Instruct\n$0.35 in / $0.40 out per 1M tok",
    bg=BG_BLUE,
    stroke=STROKE_BLUE,
    size=14,
)
d.box(
    "p2",
    1140,
    383,
    350,
    78,
    "Fallback 1: Llama-3.3-70B-Instruct\n$0.30 in / $0.40 out per 1M tok",
    bg=BG_GREEN,
    stroke=STROKE_GREEN,
    size=14,
)
d.box(
    "p3",
    1140,
    481,
    350,
    78,
    "Secondary: DeepSeek-V3\n$0.27 in / $1.10 out per 1M tok",
    size=14,
)
d.box(
    "p4",
    1140,
    579,
    350,
    78,
    "Fast Tier: Llama-3.1-8B-Instruct\n$0.05 in / $0.08 out per 1M tok",
    size=14,
)

# Normal route from router to primary (corridor x=1030)
d.arrow(
    [(980, 565), (1030, 565), (1030, 324), (1140, 324)],
    start="router",
    end="p1",
    label="primary SSE",
    label_at=(1038, 296),
)

# Mid-stream failure & seamless recovery path (red dashed, zero crossings)
d.box(
    "kill",
    1140,
    108,
    350,
    88,
    "Primary Dies Mid-Stream\nTCP abort / EOF / 503 after N tokens\nprefix already streamed to client",
    bg=BG_RED,
    stroke=RED,
    size=14,
)
d.box(
    "resume",
    690,
    108,
    360,
    88,
    "Mid-Stream Failover Recovery\npreserve already_generated_prefix\ncontinue on fallback -> same HTTP 200 SSE",
    bg=BG_RED,
    stroke=RED,
    size=14,
)

# p1 -> kill (vertical up at x=1380, well to the right of group title text)
d.arrow(
    [(1380, 285), (1380, 196)],
    start="p1",
    end="kill",
    color=RED,
    dashed=True,
    label="mid-stream\nabort",
    label_at=(1392, 214),
)
# kill -> resume (horizontal left)
d.arrow(
    [(1140, 152), (1050, 152)],
    start="kill",
    end="resume",
    color=RED,
    dashed=True,
    label="catch",
    label_at=(1074, 126),
)
# resume -> api (enters at x=535, completely clear of "Admission & Cache" title text)
d.arrow(
    [(690, 152), (535, 152), (535, 295)],
    start="resume",
    end="api",
    color=RED,
    dashed=True,
    label="keep SSE open\nstrip echo overlap",
    label_at=(548, 162),
)
# router -> fallback_1 (corridor x=1080, starts at y=608 BELOW y=565 so zero crossings!)
d.arrow(
    [(980, 608), (1080, 608), (1080, 422), (1140, 422)],
    start="router",
    end="p2",
    color=RED,
    dashed=True,
    label="continuation\nfailover",
    label_at=(1010, 620),
)

# Bottom observability & persistence bar (two lines, generous width)
d.box(
    "obs",
    350,
    728,
    630,
    76,
    "Persistence & Telemetry\nSQLite WAL (budgets + cache)  |  /v1/traces  |  /metrics (Prometheus)  |  Static UI",
    bg=BG_GRAY,
    stroke=GRAY,
    size=13,
)
d.arrow([(475, 660), (475, 728)], start="cache", end="obs", color=GRAY, dashed=True)
d.arrow([(845, 660), (845, 728)], start="router", end="obs", color=GRAY, dashed=True)

d.save(str(pathlib.Path(__file__).resolve().parent / "architecture.excalidraw"))
