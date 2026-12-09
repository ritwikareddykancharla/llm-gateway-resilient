"""CLI server runner for both the Resilient LLM Gateway and Baseline proxy."""

from __future__ import annotations

import argparse

import uvicorn

from llm_gateway.app import create_app
from llm_gateway.baseline.app import create_baseline_app
from llm_gateway.config import GatewayConfig


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the Resilient LLM Gateway or Baseline proxy.")
    parser.add_argument(
        "--mode",
        choices=("resilient", "baseline"),
        default="resilient",
        help="Gateway mode to run.",
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--db-path", default=None)
    parser.add_argument("--embedder", choices=("fastembed", "ngram"), default=None)
    parser.add_argument("--enable-fault-admin", action="store_true")
    parser.add_argument("--warmup", action="store_true", help="Warm up ONNX embedder on startup.")
    args = parser.parse_args()

    cfg = GatewayConfig.from_env()
    if args.db_path:
        cfg.db_path = args.db_path
    if args.embedder:
        cfg.embedder_backend = args.embedder
    if args.enable_fault_admin:
        cfg.enable_fault_admin = True

    if args.mode == "baseline":
        app = create_baseline_app(cfg)
    else:
        app = create_app(cfg, warmup_embedder=args.warmup)

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
