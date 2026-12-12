"""Isolated Milestone 0 spike: Sarvam realtime STT + Bulbul v3 TTS WebSocket.

Does not run in default CI. Use SARVAM_API_KEY locally.

References:
  https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/realtime-streaming
  https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/streaming-api/web-socket
  https://docs.sarvam.ai/api/integration/build-voice-agent-with-exotel
"""

from __future__ import annotations

import os
import time

from realtime.adapters.sarvam import parse_sarvam_event


def measure_path(label: str, fn) -> dict:
    t0 = time.perf_counter()
    fn()
    ms = (time.perf_counter() - t0) * 1000
    return {"label": label, "elapsed_ms": round(ms, 1)}


def main() -> None:
    key = os.getenv("SARVAM_API_KEY")
    sample = parse_sarvam_event({"type": "final", "transcript": "Haan, boliye.", "language_code": "hi-IN"})
    print("parsed fixture", sample)
    if not key:
        print("SARVAM_API_KEY unset; skipping live WebSocket spike.")
        print("Expected STT: wss://api.sarvam.ai  model=saaras:v3-realtime")
        print("Expected TTS: Bulbul v3 WebSocket, persist one connection per live call")
        return
    print("Live spike would open STT and TTS sockets here with the pinned SDK.")


if __name__ == "__main__":
    main()
