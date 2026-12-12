"""Private, bounded voice auditions; API authentication and rate limiting stay upstream."""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, Header, HTTPException
from fastapi.responses import Response
import httpx
from pydantic import BaseModel, ConfigDict, Field

from realtime.adapters.base import TTSConfig
from realtime.adapters.factory import create_tts
from realtime.audio import pcm16_to_wav, resample_pcm16
from realtime.config import Settings
from realtime.free_speech import settings_for_session


class PreviewBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stack: str
    language: str
    voice: str
    pace: float = 1
    text: str = Field(min_length=1, max_length=300)


def preview_router(settings: Settings) -> APIRouter:
    router = APIRouter()
    slots = asyncio.Semaphore(4)

    @router.post('/internal/voice-preview')
    async def preview(body: PreviewBody, x_internal_token: str | None = Header(default=None)):
        if x_internal_token != settings.internal_service_token:
            raise HTTPException(401, 'unauthorized')
        if body.stack not in {'azure', 'workspace', 'whisper_edge'}:
            raise HTTPException(400, 'Choose a speech option')
        if body.pace not in {0.92, 1, 1.08}:
            raise HTTPException(400, 'Choose a supported speaking speed')
        if body.stack == 'workspace':
            # Preview only catalogue voices, never arbitrary engine IDs.
            voices = {
                'en-IN': {'simran_en_customer', 'sanchita_en_companion', 'sunny_en_social', 'rohan_en_recovery'},
                'hi-IN': {'aparna_hi_customer', 'shubh_hi_customer', 'ratan_hi_customer_expressive', 'shubh_hi_ecomm'},
                'hinglish-IN': {'simran_enhi_customer', 'shubh_enhi_banking', 'sunny_enhi_customer', 'shubh_enhi_companion'},
                'gu-IN': {'pooja_gu_customer', 'bhavik_gu_conversation'},
            }
            if body.voice not in voices.get(body.language, set()):
                raise HTTPException(400, 'Choose a voice for the selected language')
            # Use the same workspace TTS route as the saved agent.
            selected = settings
        else:
            try:
                selected = settings_for_session(settings, {'goal': {'speech': body.model_dump(exclude={'text'})}})
            except (ValueError, RuntimeError) as exc:
                raise HTTPException(400, str(exc)) from exc
        try:
            async with asyncio.timeout(20):
                async with slots:
                    tts = create_tts(selected)
                    try:
                        await tts.start(TTSConfig(language=body.language, voice_id=body.voice, pace=body.pace, sample_rate=16000))
                        audio = bytearray()
                        async for chunk in tts.synthesize(body.text, 'preview'):
                            audio.extend(resample_pcm16(chunk.pcm16, chunk.sample_rate, 16000))
                            if len(audio) > 2_000_000:
                                raise RuntimeError('Preview audio too large')
                        if not audio:
                            raise RuntimeError('Empty preview')
                        return Response(pcm16_to_wav(bytes(audio), 16000), media_type='audio/wav', headers={'Cache-Control': 'no-store'})
                    finally:
                        await tts.close()
        except (TimeoutError, RuntimeError, OSError, httpx.HTTPError) as exc:
            raise HTTPException(503, 'Voice preview is unavailable. Check the speech service configuration and try again.') from exc

    return router
