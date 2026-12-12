"""Isolated Milestone 0 spike: Pipecat + Exotel WebSocket.

This file is an example, not the production runtime. Production uses
PipecatCascadedRuntime behind TelephonyAdapter / StreamingSTT / StreamingTTS.

Run (after Exotel AgentStream is enabled):

    pip install 'pipecat-ai[websocket]'
    python examples/exotel_pipecat_spike.py

References:
  https://docs.pipecat.ai/pipecat/telephony/exotel-websockets
  https://developer.exotel.com/docs/agentstream/developer-guide
"""

from __future__ import annotations

import os


def describe_spike() -> dict:
    return {
        "transport": "ExotelWebSocketTransport",
        "direction": ["inbound", "outbound"],
        "media": "bidirectional 8kHz PCM or mulaw",
        "bind": "provider_call_id + stream_id from start event, never phone query string",
        "env_required": [
            "EXOTEL_ACCOUNT_SID",
            "EXOTEL_API_KEY",
            "EXOTEL_API_TOKEN",
            "EXOTEL_CALL_FLOW_ID",
        ],
        "configured": bool(os.getenv("EXOTEL_ACCOUNT_SID")),
        "note": "If AgentStream is unavailable, keep FakeTelephony and switch the single adapter later.",
    }


async def run_outbound_example() -> None:
    info = describe_spike()
    if not info["configured"]:
        print("Exotel credentials missing; spike is documentation-only in this environment.")
        print(info)
        return
    try:
        from pipecat.transports.network.exotel import ExotelFrameSerializer  # type: ignore
    except Exception as exc:  # pragma: no cover
        print("pipecat extra not installed:", exc)
        print("Install with: pip install 'pipecat-ai[websocket]'")
        return
    print("Serializer import ok", ExotelFrameSerializer)


if __name__ == "__main__":
    import asyncio

    asyncio.run(run_outbound_example())
