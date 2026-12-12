"""LiveKit worker: playground Sarvam TTS lane, plus opt-in native S2S experiments."""

from __future__ import annotations

import logging

from livekit import agents
from livekit.agents import Agent, AgentServer, AgentSession, room_io

from realtime.config import Settings
from realtime.health_http import start_port_health_server
from realtime.native_s2s import (
    create_native_realtime_model,
    native_model_spec,
    native_session_instructions,
    supports_proactive_reply,
)
from realtime.playground_livekit import parse_playground_job, run_playground_livekit_session, select_livekit_job_lane


log = logging.getLogger(__name__)
settings = Settings()
server = AgentServer()


class NativeVoiceAssistant(Agent):
    def __init__(self) -> None:
        super().__init__(instructions=native_session_instructions(settings))


@server.rtc_session(agent_name=settings.livekit_agent_name)
async def voice_agent_session(ctx: agents.JobContext) -> None:
    raw = getattr(ctx.job, "metadata", None)
    lane = select_livekit_job_lane(raw, settings.feature_native_sts)
    if lane == "invalid":
        log.error("LiveKit job metadata looks like playground but is missing callId/connectionToken")
        return
    if lane == "playground":
        playground = parse_playground_job(raw)
        if playground is None:
            raise RuntimeError("Playground LiveKit job could not be parsed after lane selection")
        await run_playground_livekit_session(ctx, settings, playground)
        return
    if lane == "idle":
        log.error("LiveKit job is not a playground session and native S2S is disabled")
        return

    model = create_native_realtime_model(settings)
    spec = native_model_spec(settings)
    session = AgentSession(llm=model)
    await session.start(
        room=ctx.room,
        agent=NativeVoiceAssistant(),
        room_options=room_io.RoomOptions(),
    )
    if supports_proactive_reply(spec):
        await session.generate_reply(
            instructions=(
                "Greet the caller briefly, state that this is an AI assistant, "
                f"and start in the caller's language. Experiment lane: {spec.provider}."
            )
        )


if __name__ == "__main__":
    start_port_health_server()
    agents.cli.run_app(server)
