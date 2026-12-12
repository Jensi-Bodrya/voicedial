from __future__ import annotations

import json
import asyncio
import logging
from typing import Any, AsyncIterator

import httpx

from realtime.config import Settings
from realtime.http import shared_client

log = logging.getLogger('realtime.control')


class ControlClient:
    def __init__(self, settings: Settings, http: httpx.AsyncClient | None = None) -> None:
        self.settings = settings
        self._headers = {
            "x-internal-token": settings.internal_service_token,
        }
        self._http = http

    def _turn_client(self) -> httpx.AsyncClient:
        """The process-wide keep-alive pool, so calls and turns skip a TCP/TLS handshake."""
        return self._http if self._http is not None else shared_client()

    async def aclose(self) -> None:
        # The pool is shared by every call in the process; the app lifespan closes it.
        return None

    @property
    def base(self) -> str:
        return self.settings.api_base_url.rstrip("/")

    async def session_by_token(self, token: str) -> dict[str, Any]:
        client = self._turn_client()
        res = await client.get(
            f"{self.base}/api/v1/internal/runtime/sessions/by-token/{token}",
            timeout=10,
            headers=self._headers,
        )
        res.raise_for_status()
        return res.json()

    async def decide(
        self,
        call_id: str,
        caller_text: str | None,
        state: dict[str, Any] | None,
        language_profile_id: str,
        *,
        system_event: str | None = None,
        detected_language: str | None = None,
        detected_confidence: float | None = None,
    ) -> dict[str, Any]:
        client = self._turn_client()
        res = await client.post(
            f"{self.base}/api/v1/internal/runtime/decide",
            headers=self._headers,
            timeout=max(4, self.settings.llm_timeout_ms / 1000 + 2),
            json={
                "callId": call_id,
                "callerText": caller_text,
                "languageProfileId": language_profile_id,
                "state": state,
                "systemEvent": system_event,
                "detectedLanguage": detected_language,
                "detectedConfidence": detected_confidence,
            },
        )
        res.raise_for_status()
        return res.json()

    async def decide_stream(
        self,
        call_id: str,
        caller_text: str | None,
        state: dict[str, Any] | None,
        language_profile_id: str,
        *,
        system_event: str | None = None,
        detected_language: str | None = None,
        detected_confidence: float | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        timeout = httpx.Timeout(
            max(4, self.settings.llm_timeout_ms / 1000 + 2),
            connect=5,
        )
        client = self._turn_client()
        async with client.stream(
            "POST",
            f"{self.base}/api/v1/internal/runtime/decide-stream",
            headers=self._headers,
            timeout=timeout,
            json={
                "callId": call_id,
                "callerText": caller_text,
                "languageProfileId": language_profile_id,
                "state": state,
                "systemEvent": system_event,
                "detectedLanguage": detected_language,
                "detectedConfidence": detected_confidence,
            },
        ) as res:
            res.raise_for_status()
            async for line in res.aiter_lines():
                if line.strip():
                    yield json.loads(line)

    async def persist_turns(self, organisation_id: str, call_id: str, turns: list[dict[str, Any]]) -> None:
        # The API deduplicates (callId, sequenceNo), so retrying an uncertain
        # response cannot duplicate transcript evidence.
        for attempt in range(3):
            try:
                client = self._turn_client()
                response = await client.post(
                    f"{self.base}/api/v1/internal/runtime/events/batch",
                    timeout=10,
                    headers=self._headers,
                    json={"organisationId": organisation_id, "callId": call_id, "turns": turns},
                )
                response.raise_for_status()
                return
            except (httpx.TransportError, httpx.HTTPStatusError) as exc:
                permanent = isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code < 500
                if permanent or attempt == 2:
                    log.exception('Transcript persistence failed for call %s', call_id)
                    raise
                await asyncio.sleep(0.1 * (2 ** attempt))

    async def persist_trace(self, call_id: str, source: str, event: str, detail: dict[str, Any] | None = None, organisation_id: str = "") -> None:
        try:
            client = self._turn_client()
            await client.post(
                f"{self.base}/api/v1/internal/runtime/traces",
                timeout=8,
                headers=self._headers,
                json={
                    "organisationId": organisation_id or None,
                    "callId": call_id,
                    "source": source,
                    "event": event,
                    "detail": detail or {},
                },
            )
        except Exception:
            return

    async def persist_usage(
        self,
        organisation_id: str,
        call_id: str,
        lines: list[dict[str, Any]],
    ) -> None:
        if not organisation_id or not lines:
            return
        try:
            client = self._turn_client()
            response = await client.post(
                f"{self.base}/api/v1/internal/usage/batch",
                timeout=8,
                headers=self._headers,
                json={
                    "organisationId": organisation_id,
                    "callId": call_id,
                    "lines": lines,
                },
            )
            response.raise_for_status()
        except Exception:
            # Usage writes have no idempotency key yet; do not retry an uncertain
            # response and risk charging twice. Surface the gap for operators.
            log.exception('Usage persistence failed for call %s', call_id)
            return

    async def mark_ended(self, call_id: str) -> None:
        client = self._turn_client()
        response = await client.post(
            f"{self.base}/api/v1/internal/runtime/sessions/{call_id}/ended",
            timeout=10,
            headers=self._headers,
            json={},
        )
        response.raise_for_status()
