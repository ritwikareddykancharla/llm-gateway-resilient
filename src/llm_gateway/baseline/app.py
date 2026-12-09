"""Naive single-provider baseline gateway (no mid-stream failover, no cache, non-atomic budgets)."""

from __future__ import annotations

import json
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from llm_gateway.app import (
    BudgetUpdateRequest,
    ChatCompletionRequest,
    FaultUpdateRequest,
    _parse_chaos_headers,
)
from llm_gateway.budget import BudgetExhaustedError, NaiveBudgetStore
from llm_gateway.config import (
    GatewayConfig,
    estimate_messages_tokens,
    estimate_tokens,
)
from llm_gateway.providers import (
    FaultInjector,
    MidStreamAbortError,
    OpenAICompatibleProviderClient,
    ProviderError,
    ProviderFault,
)
from llm_gateway.streaming import RequestTrace, TraceBuffer, format_sse_chunk


def create_baseline_app(config: GatewayConfig | None = None) -> FastAPI:
    """Create the naive baseline FastAPI app exposing the identical OpenAI API surface."""
    cfg = config or GatewayConfig.from_env()
    primary = cfg.providers[0]
    fault_injector = FaultInjector()
    provider_client = OpenAICompatibleProviderClient(
        connect_timeout_s=cfg.connect_timeout_seconds,
        first_token_timeout_s=cfg.first_token_timeout_seconds,
        inter_token_timeout_s=cfg.inter_token_timeout_seconds,
        fault_injector=fault_injector,
    )
    budget_store = NaiveBudgetStore(default_limit_usd=cfg.default_user_budget_usd)
    trace_buffer = TraceBuffer(max_size=cfg.trace_buffer_size)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield
        await provider_client.aclose()

    app = FastAPI(title="Baseline Single-Provider LLM Proxy", version="0.1.0", lifespan=lifespan)

    @app.post("/v1/chat/completions")
    async def chat_completions(
        body: ChatCompletionRequest,
        request: Request,
        x_user_id: str | None = Header(default=None, alias="X-User-Id"),
    ):
        user_id = x_user_id or body.user or "default"
        messages = [m.model_dump() for m in body.messages]
        request_chaos = _parse_chaos_headers(request, cfg.enable_fault_admin)
        prompt_tokens_est = estimate_messages_tokens(messages)
        est_usd = primary.cost_usd(prompt_tokens_est, body.max_tokens)

        # Naive non-atomic check: checks spent < limit without locking or reserving.
        try:
            budget_store.check_pre_call(user_id, est_usd)
        except BudgetExhaustedError as exc:
            return JSONResponse(
                status_code=402,
                content={
                    "error": {
                        "message": str(exc),
                        "type": "budget_exhausted",
                        "user_id": exc.user_id,
                    }
                },
            )

        req_id = f"base-{uuid.uuid4().hex[:18]}"
        prompt_preview = " ".join(str(m.get("content", "")) for m in messages)[:140]
        trace = RequestTrace(
            request_id=req_id,
            user_id=user_id,
            started_at=time.time(),
            stream=body.stream,
            requested_model=body.model,
            prompt_preview=prompt_preview,
            providers_tried=[primary.name],
            models_tried=[primary.model_id],
        )

        async def _stream_gen():
            t0 = time.perf_counter()
            created = int(time.time())
            accumulated = ""
            p_tok = prompt_tokens_est
            c_tok = 0
            finish_reason = None
            sent_role = False

            try:
                async for delta in provider_client.stream_chat(
                    primary,
                    messages,
                    max_tokens=body.max_tokens,
                    temperature=body.temperature,
                    request_chaos=request_chaos,
                ):
                    if delta.prompt_tokens is not None:
                        p_tok = delta.prompt_tokens
                    if delta.completion_tokens is not None:
                        c_tok = delta.completion_tokens
                    if delta.content:
                        if trace.ttft_ms is None:
                            trace.ttft_ms = (time.perf_counter() - t0) * 1000.0
                        if not sent_role:
                            sent_role = True
                            yield format_sse_chunk(
                                completion_id=req_id,
                                created=created,
                                model=primary.model_id,
                                role="assistant",
                                content="",
                            )
                        accumulated += delta.content
                        trace.chunks_emitted += 1
                        yield format_sse_chunk(
                            completion_id=req_id,
                            created=created,
                            model=primary.model_id,
                            content=delta.content,
                        )
                    if delta.finish_reason:
                        finish_reason = delta.finish_reason

                if c_tok == 0:
                    c_tok = estimate_tokens(accumulated)
                cost = primary.cost_usd(p_tok, c_tok)
                budget_store.record_post_call(user_id, cost, p_tok + c_tok)

                yield format_sse_chunk(
                    completion_id=req_id,
                    created=created,
                    model=primary.model_id,
                    finish_reason=finish_reason or "stop",
                    usage={
                        "prompt_tokens": p_tok,
                        "completion_tokens": c_tok,
                        "total_tokens": p_tok + c_tok,
                    },
                )
                yield "data: [DONE]\n\n"
                trace.status = "completed"
                trace.final_provider = primary.name
                trace.final_model = primary.model_id
                trace.prompt_tokens = p_tok
                trace.completion_tokens = c_tok
                trace.cost_usd = cost
                trace.response_preview = accumulated[:200]
            except (MidStreamAbortError, ProviderError) as exc:
                # Baseline has no failover: emit error and terminate truncated stream.
                c_tok = estimate_tokens(accumulated)
                cost = primary.cost_usd(p_tok, c_tok)
                if accumulated:
                    budget_store.record_post_call(user_id, cost, p_tok + c_tok)
                trace.status = (
                    "aborted_mid_stream" if isinstance(exc, MidStreamAbortError) else "failed"
                )
                trace.error = exc.reason
                trace.cost_usd = cost
                trace.response_preview = accumulated[:200]
                err_json = json.dumps({"error": {"type": "stream_aborted", "message": str(exc)}})
                yield f"data: {err_json}\n\n"
            finally:
                trace.total_ms = (time.perf_counter() - t0) * 1000.0
                trace_buffer.add(trace)

        if body.stream:
            return StreamingResponse(
                _stream_gen(),
                media_type="text/event-stream",
                headers={
                    "Cache-Control": "no-cache",
                    "X-Gateway-Mode": "baseline",
                    "X-Gateway-Request-Id": req_id,
                },
            )

        parts: list[str] = []
        err: dict[str, Any] | None = None
        usage: dict[str, int] = {}
        async for frame in _stream_gen():
            line = frame.strip()
            if not line.startswith("data:"):
                continue
            raw = line[5:].strip()
            if raw == "[DONE]":
                break
            obj = json.loads(raw)
            if "error" in obj:
                err = obj["error"]
                continue
            if "usage" in obj:
                usage = obj["usage"]
            choices = obj.get("choices") or []
            if choices:
                c = (choices[0].get("delta") or {}).get("content")
                if c:
                    parts.append(c)

        if err is not None:
            return JSONResponse(status_code=502, content={"error": err})
        return JSONResponse(
            content={
                "id": req_id,
                "object": "chat.completion",
                "created": int(trace.started_at),
                "model": primary.model_id,
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "".join(parts)},
                        "finish_reason": "stop",
                    }
                ],
                "usage": usage,
            },
            headers={"X-Gateway-Mode": "baseline", "X-Gateway-Request-Id": req_id},
        )

    @app.get("/health")
    @app.get("/v1/health")
    async def health():
        return {"status": "ok", "mode": "baseline", "primary_model": primary.model_id}

    @app.get("/v1/budgets")
    async def list_budgets():
        return {"budgets": [b.to_dict() for b in budget_store.list_budgets()]}

    @app.get("/v1/budgets/{user_id}")
    async def get_budget(user_id: str):
        return budget_store.get_budget(user_id).to_dict()

    @app.put("/v1/budgets/{user_id}")
    async def put_budget(user_id: str, body: BudgetUpdateRequest):
        return budget_store.set_budget(
            user_id, body.limit_usd, reset_spent=body.reset_spent
        ).to_dict()

    @app.get("/v1/traces")
    async def list_traces(limit: int = 100):
        return {"traces": trace_buffer.recent(limit=limit)}

    @app.post("/admin/faults")
    async def set_fault(body: FaultUpdateRequest):
        if not cfg.enable_fault_admin:
            raise HTTPException(status_code=404, detail="Fault admin disabled")
        fault_injector.set_fault(
            body.provider,
            ProviderFault(
                outage=body.outage,
                status_code=body.status_code,
                kill_after_tokens=body.kill_after_tokens,
                extra_delay_ms=body.extra_delay_ms,
            ),
        )
        return {"faults": fault_injector.snapshot()}

    @app.delete("/admin/faults")
    async def clear_faults(provider: str | None = None):
        if not cfg.enable_fault_admin:
            raise HTTPException(status_code=404, detail="Fault admin disabled")
        fault_injector.clear(provider)
        return {"faults": fault_injector.snapshot()}

    return app
