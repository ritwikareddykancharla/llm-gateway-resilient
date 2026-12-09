"""FastAPI application for the Resilient LLM Gateway."""

from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from llm_gateway.budget import AtomicBudgetStore, BudgetExhaustedError
from llm_gateway.circuit_breaker import ProviderRouter
from llm_gateway.config import GatewayConfig
from llm_gateway.metrics import MetricsRegistry
from llm_gateway.providers import (
    FaultInjector,
    OpenAICompatibleProviderClient,
    ProviderError,
    ProviderFault,
)
from llm_gateway.semantic_cache import Embedder, FastEmbedder, SemanticCache, create_embedder
from llm_gateway.streaming import ResilientGatewayOrchestrator, TraceBuffer


class ChatMessage(BaseModel):
    role: str
    content: str | list[dict[str, Any]]


class ChatCompletionRequest(BaseModel):
    model: str = "auto"
    messages: list[ChatMessage] = Field(min_length=1)
    max_tokens: int = Field(default=256, ge=1, le=4096)
    temperature: float = Field(default=0.2, ge=0.0, le=2.0)
    stream: bool = False
    user: str | None = None


class BudgetUpdateRequest(BaseModel):
    limit_usd: float = Field(ge=0.0)
    token_limit: int | None = Field(default=None, ge=0)
    reset_spent: bool = False


class FaultUpdateRequest(BaseModel):
    provider: str = "primary"
    outage: bool = False
    status_code: int = 503
    kill_after_tokens: int | None = Field(default=None, ge=1)
    extra_delay_ms: float = Field(default=0.0, ge=0.0)


class GatewayRuntime:
    """Owns gateway components and lifecycle."""

    def __init__(
        self,
        config: GatewayConfig,
        *,
        embedder: Embedder | None = None,
        ui_dir: Path | None = None,
    ) -> None:
        self.config = config
        self.fault_injector = FaultInjector()
        self.router = ProviderRouter(
            config.providers,
            window_seconds=config.circuit_window_seconds,
            failure_threshold=config.circuit_failure_threshold,
            min_samples=config.circuit_min_samples,
            failure_rate_threshold=config.circuit_failure_rate_threshold,
            cooldown_seconds=config.circuit_cooldown_seconds,
            max_cooldown_seconds=config.circuit_max_cooldown_seconds,
        )
        self.provider_client = OpenAICompatibleProviderClient(
            connect_timeout_s=config.connect_timeout_seconds,
            first_token_timeout_s=config.first_token_timeout_seconds,
            inter_token_timeout_s=config.inter_token_timeout_seconds,
            fault_injector=self.fault_injector,
        )
        self.budget_store = AtomicBudgetStore(
            db_path=config.db_path,
            default_limit_usd=config.default_user_budget_usd,
            default_token_limit=config.default_user_token_limit,
        )
        self.embedder = embedder or create_embedder(
            config.embedder_backend, model_name=config.embedder_model
        )
        self.semantic_cache = SemanticCache(
            self.embedder,
            db_path=config.db_path,
            similarity_threshold=config.cache_similarity_threshold,
            ttl_seconds=config.cache_ttl_seconds,
            max_entries=config.cache_max_entries,
        )
        self.metrics = MetricsRegistry()
        self.trace_buffer = TraceBuffer(max_size=config.trace_buffer_size)
        self.orchestrator = ResilientGatewayOrchestrator(
            config=config,
            router=self.router,
            provider_client=self.provider_client,
            budget_store=self.budget_store,
            semantic_cache=self.semantic_cache,
            metrics=self.metrics,
            trace_buffer=self.trace_buffer,
        )
        self.ui_dir = ui_dir or (Path(__file__).resolve().parents[2] / "ui")

    def warmup(self) -> None:
        if isinstance(self.embedder, FastEmbedder):
            self.embedder.warmup()

    async def aclose(self) -> None:
        await self.provider_client.aclose()
        self.semantic_cache.close()
        self.budget_store.close()


def _parse_chaos_headers(request: Request, enabled: bool) -> dict[str, Any] | None:
    if not enabled:
        return None
    kill_raw = request.headers.get("X-Chaos-Kill-After-Tokens")
    outage_raw = request.headers.get("X-Chaos-Outage")
    provider = request.headers.get("X-Chaos-Kill-Provider", "primary")
    delay_raw = request.headers.get("X-Chaos-Delay-Ms")

    if not any((kill_raw, outage_raw, delay_raw)):
        return None
    chaos: dict[str, Any] = {"kill_provider": provider}
    if kill_raw is not None:
        chaos["kill_after_tokens"] = int(kill_raw)
    if outage_raw and outage_raw.lower() in ("1", "true", "yes"):
        chaos["outage"] = True
        chaos["status_code"] = int(request.headers.get("X-Chaos-Status-Code", "503"))
    if delay_raw is not None:
        chaos["extra_delay_ms"] = float(delay_raw)
    return chaos


def create_app(
    config: GatewayConfig | None = None,
    *,
    embedder: Embedder | None = None,
    warmup_embedder: bool = False,
) -> FastAPI:
    cfg = config or GatewayConfig.from_env()
    runtime = GatewayRuntime(cfg, embedder=embedder)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if warmup_embedder:
            runtime.warmup()
        yield
        await runtime.aclose()

    app = FastAPI(
        title="Resilient LLM Gateway",
        version="0.1.0",
        lifespan=lifespan,
    )
    app.state.runtime = runtime

    @app.post("/v1/chat/completions")
    async def chat_completions(
        body: ChatCompletionRequest,
        request: Request,
        x_user_id: str | None = Header(default=None, alias="X-User-Id"),
        x_cache_bypass: str | None = Header(default=None, alias="X-Cache-Bypass"),
    ):
        user_id = x_user_id or body.user or "default"
        bypass_cache = bool(x_cache_bypass and x_cache_bypass.lower() in ("1", "true", "yes"))
        messages = [m.model_dump() for m in body.messages]
        request_chaos = _parse_chaos_headers(request, cfg.enable_fault_admin)

        try:
            trace, cache_res, reservation = runtime.orchestrator.prepare_request(
                user_id=user_id,
                messages=messages,
                requested_model=body.model,
                max_tokens=body.max_tokens,
                temperature=body.temperature,
                stream=body.stream,
                bypass_cache=bypass_cache,
            )
        except BudgetExhaustedError as exc:
            runtime.metrics.inc("gateway_budget_rejections_total", user_id=user_id)
            return JSONResponse(
                status_code=402,
                content={
                    "error": {
                        "message": str(exc),
                        "type": "budget_exhausted",
                        "code": exc.reason,
                        "user_id": exc.user_id,
                        "limit_usd": round(exc.limit_usd, 6),
                        "spent_usd": round(exc.spent_usd, 6),
                        "reserved_usd": round(exc.reserved_usd, 6),
                        "requested_usd": round(exc.requested_usd, 6),
                    }
                },
            )

        if body.stream:
            headers = {
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
                "X-Gateway-Request-Id": trace.request_id,
                "X-Gateway-Cache": "hit" if trace.cache_hit else "miss",
                "X-Gateway-Mode": "resilient",
            }
            return StreamingResponse(
                runtime.orchestrator.stream_response(
                    trace=trace,
                    cache_res=cache_res,
                    reservation=reservation,
                    messages=messages,
                    requested_model=body.model,
                    max_tokens=body.max_tokens,
                    temperature=body.temperature,
                    bypass_cache=bypass_cache,
                    request_chaos=request_chaos,
                ),
                media_type="text/event-stream",
                headers=headers,
            )

        try:
            result = await runtime.orchestrator.complete_response(
                trace=trace,
                cache_res=cache_res,
                reservation=reservation,
                messages=messages,
                requested_model=body.model,
                max_tokens=body.max_tokens,
                temperature=body.temperature,
                bypass_cache=bypass_cache,
                request_chaos=request_chaos,
            )
        except ProviderError as exc:
            return JSONResponse(
                status_code=502,
                content={"error": {"message": str(exc), "type": "upstream_unavailable"}},
            )
        return JSONResponse(
            content=result,
            headers={
                "X-Gateway-Request-Id": trace.request_id,
                "X-Gateway-Cache": "hit" if trace.cache_hit else "miss",
                "X-Gateway-Mode": "resilient",
            },
        )

    @app.get("/v1/models")
    async def list_models():
        return {
            "object": "list",
            "data": [
                {
                    "id": p.model_id,
                    "object": "model",
                    "owned_by": p.name,
                    "tier": p.tier,
                    "priority": p.priority,
                    "pricing_per_1m_usd": {
                        "input": p.input_cost_per_1m,
                        "output": p.output_cost_per_1m,
                    },
                }
                for p in runtime.router.providers
            ],
        }

    @app.get("/health")
    @app.get("/v1/health")
    async def health():
        return {
            "status": "ok",
            "mode": "resilient",
            "providers": runtime.router.health_snapshot(),
            "cache": runtime.semantic_cache.stats(),
            "faults": runtime.fault_injector.snapshot() if cfg.enable_fault_admin else {},
        }

    @app.get("/v1/budgets")
    async def list_budgets():
        return {"budgets": [b.to_dict() for b in runtime.budget_store.list_budgets()]}

    @app.get("/v1/budgets/{user_id}")
    async def get_budget(user_id: str):
        return runtime.budget_store.get_budget(user_id).to_dict()

    @app.put("/v1/budgets/{user_id}")
    async def put_budget(user_id: str, body: BudgetUpdateRequest):
        snap = runtime.budget_store.set_budget(
            user_id,
            body.limit_usd,
            token_limit=body.token_limit,
            reset_spent=body.reset_spent,
        )
        return snap.to_dict()

    @app.get("/v1/cache/stats")
    async def cache_stats():
        return runtime.semantic_cache.stats()

    @app.delete("/v1/cache")
    async def clear_cache():
        removed = runtime.semantic_cache.clear()
        return {"cleared_entries": removed}

    @app.get("/v1/traces")
    async def list_traces(limit: int = 100):
        return {"traces": runtime.trace_buffer.recent(limit=max(1, min(limit, 500)))}

    @app.delete("/v1/traces")
    async def clear_traces():
        runtime.trace_buffer.clear()
        return {"cleared": True}

    @app.get("/metrics")
    async def metrics():
        return PlainTextResponse(
            runtime.metrics.render_prometheus(),
            media_type="text/plain; version=0.0.4; charset=utf-8",
        )

    @app.get("/admin/faults")
    async def get_faults():
        if not cfg.enable_fault_admin:
            raise HTTPException(status_code=404, detail="Fault admin disabled")
        return {"faults": runtime.fault_injector.snapshot()}

    @app.post("/admin/faults")
    async def set_fault(body: FaultUpdateRequest):
        if not cfg.enable_fault_admin:
            raise HTTPException(status_code=404, detail="Fault admin disabled")
        runtime.fault_injector.set_fault(
            body.provider,
            ProviderFault(
                outage=body.outage,
                status_code=body.status_code,
                kill_after_tokens=body.kill_after_tokens,
                extra_delay_ms=body.extra_delay_ms,
            ),
        )
        return {"faults": runtime.fault_injector.snapshot()}

    @app.delete("/admin/faults")
    async def clear_faults(provider: str | None = None):
        if not cfg.enable_fault_admin:
            raise HTTPException(status_code=404, detail="Fault admin disabled")
        runtime.fault_injector.clear(provider)
        runtime.router.reset_all()
        return {"faults": runtime.fault_injector.snapshot()}

    ui_dir = runtime.ui_dir
    if ui_dir.is_dir():
        @app.get("/")
        async def ui_index():
            return FileResponse(ui_dir / "index.html")

        app.mount("/static", StaticFiles(directory=str(ui_dir)), name="static")
        if (ui_dir / "data").is_dir():
            app.mount("/data", StaticFiles(directory=str(ui_dir / "data")), name="data")
        doc_dir = ui_dir.parent / "doc"
        if doc_dir.is_dir():
            app.mount("/doc", StaticFiles(directory=str(doc_dir)), name="doc")

    return app
