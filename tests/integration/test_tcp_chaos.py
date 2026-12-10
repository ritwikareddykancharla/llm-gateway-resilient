"""Integration tests using a real local raw-TCP chaos server that severs sockets mid-stream."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from llm_gateway.app import create_app
from llm_gateway.baseline.app import create_baseline_app
from llm_gateway.config import GatewayConfig, ProviderSpec


class LocalTcpChaosServer:
    """Raw asyncio TCP HTTP/1.1 mock provider server capable of real mid-stream TCP aborts."""

    def __init__(self) -> None:
        self.server: asyncio.AbstractServer | None = None
        self.port: int = 0
        self.primary_mode: str = "kill_mid_stream"  # ok | kill_mid_stream | http_503
        self.primary_calls: int = 0
        self.fallback_calls: int = 0
        self.last_fallback_messages: list[dict[str, Any]] = []
        self.chunk_delay_s: float = 0.01

    async def start(self) -> None:
        self.server = await asyncio.start_server(self._handle, "127.0.0.1", 0)
        sock = self.server.sockets[0]
        self.port = sock.getsockname()[1]

    async def stop(self) -> None:
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            head_bytes = await reader.readuntil(b"\r\n\r\n")
            head_text = head_bytes.decode("utf-8", errors="replace")
            lines = head_text.split("\r\n")
            req_line = lines[0]
            path = req_line.split(" ")[1]
            content_length = 0
            for ln in lines[1:]:
                if ln.lower().startswith("content-length:"):
                    content_length = int(ln.split(":", 1)[1].strip())
            body_bytes = await reader.readexactly(content_length) if content_length > 0 else b"{}"
            payload = json.loads(body_bytes.decode("utf-8"))
        except Exception:
            writer.close()
            return

        if path == "/primary":
            self.primary_calls += 1
            if self.primary_mode == "http_503":
                body = json.dumps({"error": "primary unavailable"}).encode()
                writer.write(
                    b"HTTP/1.1 503 Service Unavailable\r\n"
                    b"Content-Type: application/json\r\n"
                    + f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
                    + body
                )
                await writer.drain()
                writer.close()
                return

            writer.write(
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: text/event-stream\r\n"
                b"Cache-Control: no-cache\r\n"
                b"Connection: close\r\n\r\n"
            )
            await writer.drain()

            prefix_tokens = ["TCP ", "establishes ", "connections ", "via "]
            for tok in prefix_tokens:
                chunk = {
                    "id": "mock-p",
                    "object": "chat.completion.chunk",
                    "model": payload.get("model", "primary"),
                    "choices": [{"index": 0, "delta": {"content": tok}, "finish_reason": None}],
                }
                writer.write(f"data: {json.dumps(chunk)}\n\n".encode())
                await writer.drain()
                await asyncio.sleep(self.chunk_delay_s)

            if self.primary_mode == "kill_mid_stream":
                # Literally abort the TCP socket mid-stream (RST / hard close without [DONE]).
                writer.transport.abort()
                return

            tail_tokens = ["a three-way ", "handshake ", "using SYN, ", "SYN-ACK, and ACK."]
            for tok in tail_tokens:
                chunk = {
                    "id": "mock-p",
                    "object": "chat.completion.chunk",
                    "model": payload.get("model", "primary"),
                    "choices": [{"index": 0, "delta": {"content": tok}, "finish_reason": None}],
                }
                writer.write(f"data: {json.dumps(chunk)}\n\n".encode())
                await writer.drain()
                await asyncio.sleep(self.chunk_delay_s)
            end_chunk = {
                "id": "mock-p",
                "object": "chat.completion.chunk",
                "model": payload.get("model", "primary"),
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 16, "completion_tokens": 18, "total_tokens": 34},
            }
            writer.write(f"data: {json.dumps(end_chunk)}\n\ndata: [DONE]\n\n".encode())
            await writer.drain()
            writer.close()
            return

        if path == "/fallback":
            self.fallback_calls += 1
            self.last_fallback_messages = payload.get("messages", [])
            writer.write(
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: text/event-stream\r\n"
                b"Cache-Control: no-cache\r\n"
                b"Connection: close\r\n\r\n"
            )
            await writer.drain()

            # Deliberately echo the last word ("via ") to also verify overlap deduplication!
            has_prefix = any(m.get("role") == "assistant" for m in self.last_fallback_messages)
            tokens = (
                ["via ", "a three-way ", "handshake ", "(SYN, SYN-ACK, ACK)."]
                if has_prefix
                else ["Recovered ", "from ", "primary ", "outage cleanly."]
            )
            for tok in tokens:
                chunk = {
                    "id": "mock-fb",
                    "object": "chat.completion.chunk",
                    "model": payload.get("model", "fallback"),
                    "choices": [{"index": 0, "delta": {"content": tok}, "finish_reason": None}],
                }
                writer.write(f"data: {json.dumps(chunk)}\n\n".encode())
                await writer.drain()
                await asyncio.sleep(self.chunk_delay_s)

            end_chunk = {
                "id": "mock-fb",
                "object": "chat.completion.chunk",
                "model": payload.get("model", "fallback"),
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 24, "completion_tokens": 14, "total_tokens": 38},
            }
            writer.write(f"data: {json.dumps(end_chunk)}\n\ndata: [DONE]\n\n".encode())
            await writer.drain()
            writer.close()
            return

        writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
        await writer.drain()
        writer.close()


def _make_config(port: int, db_path: str) -> GatewayConfig:
    providers = [
        ProviderSpec(
            name="primary",
            model_id="Qwen/Qwen2.5-72B-Instruct",
            base_url=f"http://127.0.0.1:{port}/primary",
            input_cost_per_1m=0.35,
            output_cost_per_1m=0.40,
            tier="primary",
            priority=0,
        ),
        ProviderSpec(
            name="fallback_1",
            model_id="meta-llama/Llama-3.3-70B-Instruct",
            base_url=f"http://127.0.0.1:{port}/fallback",
            input_cost_per_1m=0.30,
            output_cost_per_1m=0.40,
            tier="fallback",
            priority=1,
        ),
    ]
    return GatewayConfig(
        providers=providers,
        db_path=db_path,
        embedder_backend="ngram",
        cache_similarity_threshold=0.80,
        enable_fault_admin=True,
    )


async def _consume_sse(resp: httpx.Response) -> dict[str, Any]:
    text = ""
    finish_reason = None
    saw_done = False
    saw_error = False
    chunks = 0
    gateway_meta: dict[str, Any] = {}
    async for line in resp.aiter_lines():
        s = line.strip()
        if not s.startswith("data:"):
            continue
        raw = s[5:].strip()
        if raw == "[DONE]":
            saw_done = True
            break
        obj = json.loads(raw)
        if "error" in obj:
            saw_error = True
            continue
        if "x_gateway" in obj:
            gateway_meta.update(obj["x_gateway"])
        choices = obj.get("choices") or []
        if choices:
            c = (choices[0].get("delta") or {}).get("content")
            if c:
                text += c
                chunks += 1
            if choices[0].get("finish_reason"):
                finish_reason = choices[0]["finish_reason"]
    return {
        "status_code": resp.status_code,
        "text": text,
        "finish_reason": finish_reason,
        "saw_done": saw_done,
        "saw_error": saw_error,
        "chunks": chunks,
        "gateway_meta": gateway_meta,
    }


@pytest.mark.asyncio
async def test_real_tcp_mid_stream_kill_failover_vs_baseline(tmp_path) -> None:
    chaos = LocalTcpChaosServer()
    await chaos.start()
    try:
        # 1. Resilient Gateway survives a real mid-stream TCP abort seamlessly over 1 HTTP 200 SSE.
        cfg = _make_config(chaos.port, str(tmp_path / "resilient.db"))
        app = create_app(cfg)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            async with client.stream(
                "POST",
                "/v1/chat/completions",
                headers={"X-User-Id": "u-chaos"},
                json={
                    "model": "auto",
                    "messages": [
                        {"role": "user", "content": "How does TCP establish connections?"}
                    ],
                    "stream": True,
                    "max_tokens": 64,
                },
            ) as resp:
                result = await _consume_sse(resp)

            assert result["status_code"] == 200
            assert result["saw_done"] is True
            assert result["saw_error"] is False
            assert result["finish_reason"] == "stop"
            assert result["gateway_meta"]["mid_stream_recovered"] is True
            assert result["gateway_meta"]["provider"] == "fallback_1"
            # Prefix + deduplicated continuation seamlessly joined!
            assert result["text"] == (
                "TCP establishes connections via a three-way handshake (SYN, SYN-ACK, ACK)."
            )
            assert chaos.primary_calls == 1
            assert chaos.fallback_calls == 1
            assert any(
                m.get("role") == "assistant"
                and "TCP establishes connections via" in m.get("content", "")
                for m in chaos.last_fallback_messages
            )

            # Verify health & trace endpoints recorded the mid-stream kill and recovery.
            health = (await client.get("/v1/health")).json()
            primary_health = next(p for p in health["providers"] if p["provider"] == "primary")
            assert primary_health["mid_stream_kills"] == 1

            traces = (await client.get("/v1/traces")).json()["traces"]
            assert len(traces) == 1
            assert traces[0]["mid_stream_recovered"] is True
            assert traces[0]["failover_events"][0]["tokens_emitted_before_kill"] == 4

            # 2. Paraphrased follow-up hits Semantic Cache in <15ms with 0 upstream calls!
            prev_primary = chaos.primary_calls
            prev_fallback = chaos.fallback_calls
            async with client.stream(
                "POST",
                "/v1/chat/completions",
                headers={"X-User-Id": "u-chaos"},
                json={
                    "model": "auto",
                    "messages": [
                        {"role": "user", "content": "How does TCP establish connections!"}
                    ],
                    "stream": True,
                    "max_tokens": 64,
                },
            ) as resp_cached:
                assert resp_cached.headers["X-Gateway-Cache"] == "hit"
                cached = await _consume_sse(resp_cached)
            assert cached["saw_done"] is True
            assert cached["gateway_meta"]["cost_usd"] == 0.0
            assert cached["text"] == result["text"]
            assert chaos.primary_calls == prev_primary
            assert chaos.fallback_calls == prev_fallback

        await app.state.runtime.aclose()

        # 3. Baseline proxy fails the exact same mid-stream TCP abort (truncated stream, no [DONE]).
        base_cfg = _make_config(chaos.port, str(tmp_path / "baseline.db"))
        base_app = create_baseline_app(base_cfg)
        base_transport = httpx.ASGITransport(app=base_app)
        async with httpx.AsyncClient(transport=base_transport, base_url="http://test") as client:
            async with client.stream(
                "POST",
                "/v1/chat/completions",
                headers={"X-User-Id": "u-base"},
                json={
                    "model": "auto",
                    "messages": [
                        {"role": "user", "content": "How does TCP establish connections?"}
                    ],
                    "stream": True,
                    "max_tokens": 64,
                },
            ) as resp_base:
                base_res = await _consume_sse(resp_base)
            assert base_res["saw_error"] is True
            assert base_res["saw_done"] is False
            assert base_res["finish_reason"] is None
    finally:
        await chaos.stop()


@pytest.mark.asyncio
async def test_primary_503_outage_and_concurrent_budget_402(tmp_path) -> None:
    chaos = LocalTcpChaosServer()
    chaos.primary_mode = "http_503"
    await chaos.start()
    try:
        cfg = _make_config(chaos.port, str(tmp_path / "outage.db"))
        app = create_app(cfg)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Non-streaming request transparently fails over from 503 primary to fallback_1.
            r = await client.post(
                "/v1/chat/completions",
                headers={"X-User-Id": "u-outage"},
                json={
                    "model": "auto",
                    "messages": [{"role": "user", "content": "Check failover on 503."}],
                    "stream": False,
                    "max_tokens": 32,
                },
            )
            assert r.status_code == 200
            body = r.json()
            assert (
                "Recovered from primary outage cleanly." in body["choices"][0]["message"]["content"]
            )
            assert body["x_gateway"]["provider"] == "fallback_1"

            # Set tight budget and fire 20 concurrent requests -> HTTP 402 & $0.00 overrun!
            chaos.primary_mode = "ok"
            chaos.chunk_delay_s = 0.015
            await client.put(
                "/v1/budgets/tight-user",
                json={"limit_usd": 0.00010, "reset_spent": True},
            )

            async def one_req(i: int) -> int:
                resp = await client.post(
                    "/v1/chat/completions",
                    headers={"X-User-Id": "tight-user", "X-Cache-Bypass": "true"},
                    json={
                        "model": "auto",
                        "messages": [{"role": "user", "content": f"Unique budget probe #{i}"}],
                        "stream": False,
                        "max_tokens": 64,
                    },
                )
                return resp.status_code

            statuses = await asyncio.gather(*(one_req(i) for i in range(20)))
            assert 200 in statuses
            assert 402 in statuses

            budget = (await client.get("/v1/budgets/tight-user")).json()
            assert budget["overrun_usd"] == 0.0
            assert budget["spent_usd"] <= budget["limit_usd"] + 1e-9
            assert budget["reserved_usd"] == 0.0

            # Prometheus metrics and models list work cleanly.
            metrics_resp = await client.get("/metrics")
            assert metrics_resp.status_code == 200
            assert "gateway_budget_rejections_total" in metrics_resp.text
            models_resp = await client.get("/v1/models")
            assert models_resp.status_code == 200
            assert len(models_resp.json()["data"]) == 2

        await app.state.runtime.aclose()
    finally:
        await chaos.stop()


@pytest.mark.asyncio
async def test_client_disconnect_mid_stream_bills_partial_tokens(tmp_path) -> None:
    """Disconnecting after receiving partial SSE chunks must settle partial cost, not $0.00."""
    chaos = LocalTcpChaosServer()
    chaos.primary_mode = "ok"
    chaos.chunk_delay_s = 0.01
    await chaos.start()
    try:
        cfg = _make_config(chaos.port, str(tmp_path / "disconnect.db"))
        app = create_app(cfg)
        rt = app.state.runtime
        rt.budget_store.set_budget("u-drop", limit_usd=1.0, reset_spent=True)

        messages = [{"role": "user", "content": "Explain TCP three-way handshake."}]
        trace, cache_res, reservation = rt.orchestrator.prepare_request(
            user_id="u-drop",
            messages=messages,
            requested_model="auto",
            max_tokens=64,
            temperature=0.2,
            stream=True,
            bypass_cache=True,
        )
        gen = rt.orchestrator.stream_response(
            trace=trace,
            cache_res=cache_res,
            reservation=reservation,
            messages=messages,
            requested_model="auto",
            max_tokens=64,
            temperature=0.2,
            bypass_cache=True,
        )
        # Consume role frame + 2 content chunks, then close generator to simulate client drop.
        emitted = 0
        async for frame in gen:
            if '"content":"' in frame and '"content":""' not in frame:
                emitted += 1
                if emitted >= 2:
                    break
        await gen.aclose()

        snap = rt.budget_store.get_budget("u-drop")
        assert snap.reserved_usd == pytest.approx(0.0)
        assert snap.spent_usd > 0.0
        assert snap.spent_tokens > 0
        await rt.aclose()
    finally:
        await chaos.stop()


@pytest.mark.asyncio
async def test_half_open_probe_reaches_primary_and_closes_breaker_end_to_end(tmp_path) -> None:
    """End-to-end orchestrator regression test: prepare_request() followed by stream_response()
    after cooldown must dispatch the HALF_OPEN probe to primary and close its breaker."""
    chaos = LocalTcpChaosServer()
    chaos.primary_mode = "ok"
    chaos.chunk_delay_s = 0.005
    await chaos.start()
    try:
        clock_now = [100.0]

        def fake_clock() -> float:
            return clock_now[0]

        cfg = _make_config(chaos.port, str(tmp_path / "probe_e2e.db"))
        cfg.circuit_failure_threshold = 2
        cfg.circuit_cooldown_seconds = 10.0
        app = create_app(cfg)
        rt = app.state.runtime
        # Inject deterministic clock on primary breaker so we can advance past cooldown cleanly.
        primary_breaker = rt.router.breakers["primary"]
        primary_breaker._clock = fake_clock

        # Trip primary breaker OPEN.
        primary_breaker.record_failure("http_503")
        primary_breaker.record_failure("http_503")
        assert primary_breaker.state().value == "open"

        # Advance past cooldown and run full prepare_request -> stream_response cycle.
        clock_now[0] += 12.0
        messages = [{"role": "user", "content": "Explain TCP three-way handshake."}]
        trace, cache_res, reservation = rt.orchestrator.prepare_request(
            user_id="u-probe",
            messages=messages,
            requested_model="auto",
            max_tokens=64,
            temperature=0.2,
            stream=True,
            bypass_cache=True,
        )
        frames = []
        async for frame in rt.orchestrator.stream_response(
            trace=trace,
            cache_res=cache_res,
            reservation=reservation,
            messages=messages,
            requested_model="auto",
            max_tokens=64,
            temperature=0.2,
            bypass_cache=True,
        ):
            frames.append(frame)

        assert chaos.primary_calls == 1
        assert chaos.fallback_calls == 0
        assert trace.final_provider == "primary"
        assert primary_breaker.state().value == "closed"
        assert any("[DONE]" in f for f in frames)
        await rt.aclose()
    finally:
        await chaos.stop()
