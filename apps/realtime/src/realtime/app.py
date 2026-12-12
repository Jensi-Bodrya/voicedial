from __future__ import annotations

import logging
import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI, Header, HTTPException, WebSocket
from pydantic import BaseModel

from realtime.adapters.factory import create_stt, create_tts
from realtime.bargein import FALLBACK_CLIPS, dead_air_action, handle_barge_in
from realtime.config import Settings
from realtime.control import ControlClient
from realtime.http import close_shared_client
from realtime.goal import decide_turn, initial_state
from realtime.runtime import prepare_greeting, run_browser_media, run_exotel_media, run_telnyx_media, run_plivo_media
from realtime.free_speech import free_speech_status
from realtime.neural_audio import warm_audio_models

settings = Settings()
log = logging.getLogger("realtime")

@asynccontextmanager
async def lifespan(_app):
    if settings.neural_audio_enabled and not settings.allows_fake():
        await asyncio.to_thread(warm_audio_models)
    if settings.speech_provider == 'whisper' and free_speech_status(settings)['ready']:
        from realtime.adapters.whisper import warm_models
        try:
            await asyncio.to_thread(warm_models, settings)
        except Exception:
            log.exception('Free speech models could not be warmed')
    try:
        yield
    finally:
        await close_shared_client()

app = FastAPI(title="voice-realtime", lifespan=lifespan)
SESSIONS: dict[str, object] = {}
control = ControlClient(settings)
from realtime.voice_preview import preview_router
app.include_router(preview_router(settings))


class DecideBody(BaseModel):
    call_id: str
    caller_text: str | None = None
    language_profile_id: str = "en-IN"
    state: dict | None = None


@app.get("/health")
async def health() -> dict:
    return {
        "ok": True,
        "env": settings.app_env,
        "fake_allowed": settings.allows_fake(),
        "max_concurrent_calls": settings.max_concurrent_calls,
        "speech_provider": settings.speech_provider,
        "tts_provider": settings.tts_provider,
        "llm_provider": settings.llm_provider,
        "clips": list(FALLBACK_CLIPS),
    }


@app.get("/ready")
async def ready() -> dict:
    try:
        settings.assert_live()
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc
    if settings.speech_provider == 'whisper' or settings.tts_provider == 'edge':
        status = await asyncio.to_thread(free_speech_status, settings)
        if not status['ready']:
            raise HTTPException(503, status['reason'])
    if settings.neural_audio_enabled and not settings.allows_fake():
        try:
            await asyncio.to_thread(warm_audio_models)
        except Exception as exc:
            raise HTTPException(503, 'Audio processing models are unavailable') from exc
    return {"ok": True, "mode": "live"}

@app.get('/internal/speech-options')
async def speech_options(x_internal_token: str | None = Header(default=None)):
    if x_internal_token != settings.internal_service_token:
        raise HTTPException(401, 'unauthorized')
    from realtime.adapters.azure import azure_status
    return {**(await asyncio.to_thread(free_speech_status, settings)), 'azureSpeech': azure_status(settings)}


@app.post("/session/start")
async def start_session(call_id: str, language_profile_id: str = "en-IN") -> dict:
    if len(SESSIONS) >= settings.max_concurrent_calls:
        raise HTTPException(429, "concurrency_cap")
    stt = create_stt(settings)
    tts = create_tts(settings)
    try:
        decided = await control.decide(call_id, None, None, language_profile_id)
        SESSIONS[call_id] = {"state": decided["state"], "stt": stt, "tts": tts}
        return {
            "action": decided["decision"]["action"],
            "speech_text": decided["decision"]["speech_text"],
            "policy_state": decided["state"].get("policyState"),
            "llm": decided.get("llm"),
        }
    except Exception:
        state = initial_state(call_id, language_profile_id)
        decision = decide_turn(state)
        SESSIONS[call_id] = {"state": state, "stt": stt, "tts": tts}
        return {"action": decision.action, "speech_text": decision.speech_text, "policy_state": state.policy_state}


@app.post("/session/decide")
async def session_decide(body: DecideBody) -> dict:
    slot = SESSIONS.get(body.call_id)
    try:
        decided = await control.decide(body.call_id, body.caller_text, body.state or (slot or {}).get("state"), body.language_profile_id)
        if slot:
            slot["state"] = decided["state"]
        else:
            SESSIONS[body.call_id] = {"state": decided["state"], "stt": create_stt(settings), "tts": create_tts(settings)}
        return {
            "action": decided["decision"]["action"],
            "speech_text": decided["decision"]["speech_text"],
            "target_field_id": decided["decision"].get("target_field_id"),
            "policy_state": decided["state"].get("policyState"),
            "state": decided["state"],
            "llm": decided.get("llm"),
        }
    except Exception:
        if not slot:
            slot = {"state": initial_state(body.call_id, body.language_profile_id)}
            SESSIONS[body.call_id] = slot
        decision = decide_turn(slot["state"], body.caller_text)
        return {
            "action": decision.action,
            "speech_text": decision.speech_text,
            "target_field_id": decision.target_field_id,
            "policy_state": slot["state"].policy_state,
        }


class BargeInBody(BaseModel):
    playback_active: bool
    tts_turn_id: str | None = None
    onset_to_stop_ms: float = 0


@app.post("/session/barge-in")
async def barge_in(body: BargeInBody) -> dict:
    result = handle_barge_in(body.playback_active, body.tts_turn_id, body.onset_to_stop_ms)
    return result.__dict__


@app.get("/session/dead-air")
async def dead_air(elapsed_ms: int, waiting_on_tool: bool = False) -> dict:
    return {"action": dead_air_action(elapsed_ms, waiting_on_tool)}


@app.websocket("/media/exotel/{connection_token}")
async def exotel_media(ws: WebSocket, connection_token: str, x_internal_token: str | None = Header(default=None)):
    await ws.accept()
    try:
        await run_exotel_media(ws, connection_token, settings)
    except Exception:
        log.exception("exotel media session failed")
        await ws.close()


@app.websocket("/media/browser/{connection_token}")
async def browser_media(ws: WebSocket, connection_token: str):
    await ws.accept()
    try:
        await run_browser_media(ws, connection_token, settings)
    except Exception:
        log.exception("browser media session failed")
        try:
            await ws.send_json({"event": "error", "message": "The voice session could not continue."})
            await ws.close(code=1011)
        except Exception:
            return


@app.websocket("/media/telnyx/{connection_token}")
async def telnyx_media(ws: WebSocket, connection_token: str):
    await ws.accept()
    try:
        await run_telnyx_media(ws, connection_token, settings)
    except Exception:
        log.exception("telnyx media session failed")
    finally:
        try:
            await ws.close()
        except Exception:
            pass


@app.websocket("/media/plivo/{connection_token}")
async def plivo_media(ws: WebSocket, connection_token: str):
    await ws.accept()
    try:
        await run_plivo_media(ws, connection_token, settings)
    except Exception:
        log.exception("plivo media session failed")
    finally:
        try:
            await ws.close()
        except Exception:
            pass


class PrepareGreetingBody(BaseModel):
    token: str


@app.post("/internal/prepare-greeting", status_code=202)
async def prepare_call_greeting(body: PrepareGreetingBody, x_internal_token: str | None = Header(default=None)) -> dict:
    if x_internal_token != settings.internal_service_token:
        raise HTTPException(401, "unauthorized")
    return {"accepted": prepare_greeting(body.token, settings)}


@app.post("/internal/bind")
async def bind(call_id: str, provider_call_id: str, authorization: str | None = Header(default=None)) -> dict:
    token = (authorization or "").replace("Bearer ", "")
    if token != settings.internal_service_token:
        raise HTTPException(401, "unauthorized")
    return {"call_id": call_id, "provider_call_id": provider_call_id, "runtime": "PipecatCascadedRuntime"}
