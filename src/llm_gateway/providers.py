"""Async OpenAI-compatible HTTP/SSE upstream provider client with fault injection."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

import httpx

from llm_gateway.config import ProviderSpec


class ProviderError(Exception):
    """Base error for upstream provider failures."""

    def __init__(self, provider: str, reason: str, status_code: int | None = None) -> None:
        self.provider = provider
        self.reason = reason
        self.status_code = status_code
        suffix = f" (HTTP {status_code})" if status_code else ""
        super().__init__(f"[{provider}] {reason}{suffix}")


class MidStreamAbortError(ProviderError):
    """Raised when an upstream provider dies after emitting one or more tokens."""

    def __init__(
        self,
        provider: str,
        reason: str,
        *,
        tokens_emitted: int,
        status_code: int | None = None,
    ) -> None:
        self.tokens_emitted = tokens_emitted
        super().__init__(provider, reason, status_code=status_code)


@dataclass(frozen=True)
class StreamDelta:
    content: str = ""
    finish_reason: str | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None


@dataclass
class ProviderFault:
    outage: bool = False
    status_code: int = 503
    kill_after_tokens: int | None = None
    extra_delay_ms: float = 0.0


class FaultInjector:
    """Thread-safe runtime fault configuration for controlled chaos experiments."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._faults: dict[str, ProviderFault] = {}

    def set_fault(self, provider: str, fault: ProviderFault) -> None:
        with self._lock:
            self._faults[provider] = fault

    def get_fault(self, provider: str) -> ProviderFault | None:
        with self._lock:
            return self._faults.get(provider)

    def clear(self, provider: str | None = None) -> None:
        with self._lock:
            if provider is None:
                self._faults.clear()
            else:
                self._faults.pop(provider, None)

    def snapshot(self) -> dict[str, dict]:
        with self._lock:
            return {
                k: {
                    "outage": v.outage,
                    "status_code": v.status_code,
                    "kill_after_tokens": v.kill_after_tokens,
                    "extra_delay_ms": v.extra_delay_ms,
                }
                for k, v in self._faults.items()
            }


class OpenAICompatibleProviderClient:
    """Streams or completes chat requests against OpenAI-compatible HTTP/SSE endpoints."""

    def __init__(
        self,
        *,
        connect_timeout_s: float = 10.0,
        first_token_timeout_s: float = 20.0,
        inter_token_timeout_s: float = 15.0,
        fault_injector: FaultInjector | None = None,
    ) -> None:
        self.connect_timeout_s = connect_timeout_s
        self.first_token_timeout_s = first_token_timeout_s
        self.inter_token_timeout_s = inter_token_timeout_s
        self.fault_injector = fault_injector or FaultInjector()
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(
                connect=connect_timeout_s,
                read=max(first_token_timeout_s, inter_token_timeout_s),
                write=10.0,
                pool=10.0,
            ),
            limits=httpx.Limits(max_connections=200, max_keepalive_connections=50),
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    def _effective_fault(
        self,
        spec: ProviderSpec,
        request_chaos: dict[str, Any] | None,
    ) -> ProviderFault | None:
        if request_chaos:
            target = request_chaos.get("kill_provider") or "primary"
            if target in (spec.name, spec.model_id, "*"):
                if request_chaos.get("outage"):
                    return ProviderFault(
                        outage=True,
                        status_code=int(request_chaos.get("status_code", 503)),
                    )
                if request_chaos.get("kill_after_tokens") is not None:
                    return ProviderFault(
                        kill_after_tokens=int(request_chaos["kill_after_tokens"]),
                        extra_delay_ms=float(request_chaos.get("extra_delay_ms", 0.0)),
                    )
        return self.fault_injector.get_fault(spec.name)

    async def stream_chat(
        self,
        spec: ProviderSpec,
        messages: list[dict[str, Any]],
        *,
        max_tokens: int = 256,
        temperature: float = 0.2,
        request_chaos: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamDelta]:
        """Yield StreamDelta frames from an upstream provider SSE stream.

        Raises `ProviderError` if the provider fails before emitting any content tokens,
        and `MidStreamAbortError` if the connection dies, times out, or terminates
        prematurely after content tokens have already been yielded.
        """
        fault = self._effective_fault(spec, request_chaos)
        if fault and fault.outage:
            raise ProviderError(
                spec.name,
                f"injected_outage_{fault.status_code}",
                status_code=fault.status_code,
            )

        if fault and fault.extra_delay_ms > 0:
            await asyncio.sleep(fault.extra_delay_ms / 1000.0)

        headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
        token = spec.api_key()
        if token:
            headers["Authorization"] = f"Bearer {token}"

        payload: dict[str, Any] = {
            "model": spec.model_id,
            "messages": messages,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "stream": True,
        }

        emitted_content_chunks = 0
        saw_done = False
        saw_finish_reason: str | None = None

        try:
            async with self._client.stream(
                "POST", spec.base_url, headers=headers, json=payload
            ) as resp:
                if resp.status_code >= 400:
                    body = (await resp.aread()).decode("utf-8", errors="replace")[:300]
                    raise ProviderError(
                        spec.name,
                        f"http_{resp.status_code}: {body}",
                        status_code=resp.status_code,
                    )

                line_iter = resp.aiter_lines()
                while True:
                    timeout = (
                        self.first_token_timeout_s
                        if emitted_content_chunks == 0
                        else self.inter_token_timeout_s
                    )
                    try:
                        line = await asyncio.wait_for(line_iter.__anext__(), timeout=timeout)
                    except StopAsyncIteration:
                        break
                    except TimeoutError as exc:
                        if emitted_content_chunks > 0:
                            raise MidStreamAbortError(
                                spec.name,
                                "inter_token_timeout",
                                tokens_emitted=emitted_content_chunks,
                            ) from exc
                        raise ProviderError(spec.name, "first_token_timeout") from exc

                    stripped = line.strip()
                    if not stripped or stripped.startswith(":"):
                        continue
                    if not stripped.startswith("data:"):
                        continue

                    data_str = stripped[5:].strip()
                    if data_str == "[DONE]":
                        saw_done = True
                        break

                    try:
                        obj = json.loads(data_str)
                    except json.JSONDecodeError as exc:
                        if emitted_content_chunks > 0:
                            raise MidStreamAbortError(
                                spec.name,
                                "malformed_sse_json",
                                tokens_emitted=emitted_content_chunks,
                            ) from exc
                        raise ProviderError(spec.name, "malformed_sse_json") from exc

                    if "error" in obj and obj["error"]:
                        err_msg = str(obj["error"])
                        if emitted_content_chunks > 0:
                            raise MidStreamAbortError(
                                spec.name,
                                f"upstream_sse_error: {err_msg}",
                                tokens_emitted=emitted_content_chunks,
                            )
                        raise ProviderError(spec.name, f"upstream_sse_error: {err_msg}")

                    usage = obj.get("usage") or {}
                    p_tok = usage.get("prompt_tokens")
                    c_tok = usage.get("completion_tokens")

                    choices = obj.get("choices") or []
                    content = ""
                    finish_reason = None
                    if choices:
                        choice = choices[0]
                        delta = choice.get("delta") or {}
                        content = delta.get("content") or ""
                        finish_reason = choice.get("finish_reason")
                        if finish_reason:
                            saw_finish_reason = finish_reason

                    if content:
                        emitted_content_chunks += 1
                        yield StreamDelta(
                            content=content,
                            finish_reason=finish_reason,
                            prompt_tokens=p_tok,
                            completion_tokens=c_tok,
                        )
                        if (
                            fault
                            and fault.kill_after_tokens is not None
                            and emitted_content_chunks >= fault.kill_after_tokens
                        ):
                            # Sever the live upstream stream mid-flight to trigger failover.
                            await resp.aclose()
                            raise MidStreamAbortError(
                                spec.name,
                                f"injected_mid_stream_kill_after_{emitted_content_chunks}_chunks",
                                tokens_emitted=emitted_content_chunks,
                            )
                    elif finish_reason is not None or p_tok is not None or c_tok is not None:
                        yield StreamDelta(
                            content="",
                            finish_reason=finish_reason,
                            prompt_tokens=p_tok,
                            completion_tokens=c_tok,
                        )

        except (MidStreamAbortError, ProviderError):
            raise
        except (
            httpx.RemoteProtocolError,
            httpx.ReadError,
            httpx.ProtocolError,
            httpx.ReadTimeout,
            httpx.CloseError,
            ConnectionResetError,
        ) as exc:
            if emitted_content_chunks > 0:
                raise MidStreamAbortError(
                    spec.name,
                    f"stream_transport_error: {type(exc).__name__}",
                    tokens_emitted=emitted_content_chunks,
                ) from exc
            raise ProviderError(
                spec.name, f"transport_error: {type(exc).__name__}"
            ) from exc
        except httpx.HTTPError as exc:
            if emitted_content_chunks > 0:
                raise MidStreamAbortError(
                    spec.name,
                    f"http_error: {type(exc).__name__}",
                    tokens_emitted=emitted_content_chunks,
                ) from exc
            raise ProviderError(spec.name, f"http_error: {type(exc).__name__}") from exc

        # Detect silent premature EOF (TCP FIN without [DONE] or finish_reason).
        if not saw_done and saw_finish_reason is None:
            if emitted_content_chunks > 0:
                raise MidStreamAbortError(
                    spec.name,
                    "premature_eof_without_done",
                    tokens_emitted=emitted_content_chunks,
                )
            raise ProviderError(spec.name, "empty_stream_without_done")
