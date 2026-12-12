from __future__ import annotations

import audioop
import io
import struct
import wave
from collections import deque
from typing import Iterable


def pcm16_to_wav(pcm: bytes, sample_rate: int = 16000, channels: int = 1) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)
    return buf.getvalue()


def wav_to_pcm16(data: bytes) -> tuple[bytes, int]:
    with wave.open(io.BytesIO(data), "rb") as wf:
        channels = wf.getnchannels()
        rate = wf.getframerate()
        width = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if width == 1:
        frames = audioop.lin2lin(frames, 1, 2)
        width = 2
    if channels == 2:
        frames = audioop.tomono(frames, 2, 0.5, 0.5)
    return frames, rate


def decode_audio_payload(data: bytes) -> tuple[bytes, int]:
    if data[:4] == b"RIFF":
        return wav_to_pcm16(data)
    # 8kHz mu-law is common on Exotel/Twilio-style streams.
    if len(data) > 0 and max(data[: min(64, len(data))]) > 1 and len(data) % 2 == 1:
        return audioop.ulaw2lin(data, 2), 8000
    return data, 8000 if len(data) < 32000 else 16000


def resample_pcm16(pcm: bytes, src_rate: int, dst_rate: int) -> bytes:
    if src_rate == dst_rate or not pcm:
        return pcm
    converted, _ = audioop.ratecv(pcm, 2, 1, src_rate, dst_rate, None)
    return converted


class Resampler:
    """Resample a stream frame by frame, keeping filter state so frame edges do not click."""

    def __init__(self, dst_rate: int = 16000) -> None:
        self.dst_rate = dst_rate
        self._src_rate: int | None = None
        self._state = None

    def convert(self, pcm: bytes, src_rate: int) -> bytes:
        if src_rate != self._src_rate:
            self._src_rate = src_rate
            self._state = None
        if src_rate == self.dst_rate or not pcm:
            return pcm
        converted, self._state = audioop.ratecv(pcm, 2, 1, src_rate, self.dst_rate, self._state)
        return converted


def mulaw_from_pcm16(pcm: bytes) -> bytes:
    return audioop.lin2ulaw(pcm, 2)


def pcm16_from_mulaw(mulaw: bytes) -> bytes:
    return audioop.ulaw2lin(mulaw, 2)


def frame_energy(pcm: bytes) -> float:
    if len(pcm) < 4:
        return 0.0
    rms = audioop.rms(pcm, 2)
    return rms / 32768.0


def chunk_pcm(pcm: bytes, sample_rate: int, frame_ms: int = 20) -> Iterable[bytes]:
    frame = int(sample_rate * (frame_ms / 1000) * 2)
    for i in range(0, len(pcm), frame):
        piece = pcm[i : i + frame]
        if len(piece) < frame:
            piece = piece + b"\x00" * (frame - len(piece))
        yield piece


def wav_header_sample_rate(data: bytes) -> int:
    if len(data) < 28 or data[:4] != b"RIFF":
        return 8000
    return struct.unpack_from("<I", data, 24)[0]


def _audio_mime(content_type: str | None) -> str:
    return (content_type or "").split(";", 1)[0].strip().lower()


def looks_like_mp3(data: bytes) -> bool:
    if data.startswith(b"ID3"):
        return True
    return len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0


def _decode_mp3_native(data: bytes, sample_rate: int) -> bytes:
    import miniaudio

    decoded = miniaudio.decode(
        data, nchannels=1, sample_rate=sample_rate, output_format=miniaudio.SampleFormat.SIGNED16
    )
    return decoded.samples.tobytes()


def decode_mp3_to_pcm16(data: bytes, sample_rate: int) -> bytes:
    import miniaudio

    decoded = miniaudio.decode(
        data,
        nchannels=1,
        sample_rate=sample_rate,
        output_format=miniaudio.SampleFormat.SIGNED16,
    )
    samples = decoded.samples
    pcm = samples.tobytes() if hasattr(samples, "tobytes") else bytes(samples)
    if len(pcm) % 2:
        pcm = pcm[:-1]
    return pcm


_MP3_BITRATES = {
    1: (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320),
    2: (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160),
}
_MP3_RATES = {3: (44100, 48000, 32000), 2: (22050, 24000, 16000), 0: (11025, 12000, 8000)}
# Frames decoded again before the new ones: covers the bit reservoir and the filterbank overlap.
_MP3_CONTEXT_FRAMES = 6


def mp3_frame_header(data: bytes, offset: int) -> tuple[int, int, int] | None:
    """(frame bytes, samples per frame, sample rate) for an MPEG Layer III header, else None."""
    if offset + 4 > len(data) or data[offset] != 0xFF or (data[offset + 1] & 0xE0) != 0xE0:
        return None
    version = (data[offset + 1] >> 3) & 3
    layer = (data[offset + 1] >> 1) & 3
    bitrate_index = data[offset + 2] >> 4
    rate_index = (data[offset + 2] >> 2) & 3
    if version == 1 or layer != 1 or bitrate_index in (0, 15) or rate_index == 3:
        return None
    rate = _MP3_RATES[version][rate_index]
    bitrate = _MP3_BITRATES[1 if version == 3 else 2][bitrate_index] * 1000
    samples = 1152 if version == 3 else 576
    padding = (data[offset + 2] >> 1) & 1
    return samples // 8 * bitrate // rate + padding, samples, rate


def _id3_size(data: bytes) -> int | None:
    """Bytes to skip for a leading ID3v2 tag; None until the whole header has arrived."""
    if not data.startswith(b"ID3"):
        return 0
    if len(data) < 10:
        return None
    size = (data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9]
    return 10 + size + (10 if data[5] & 0x10 else 0)


class TtsAudioDecoder:
    """Turn one Sarvam TTS turn into playable 16-bit PCM.

    The streaming API lists linear16, but the socket actually emits MP3
    (its default, and the only codec the websocket reliably produces).
    Forwarding those bytes as PCM leaves the transcript on screen and
    the speaker silent.
    """

    def __init__(self, sample_rate: int) -> None:
        self.sample_rate = sample_rate
        self._mode: str | None = None
        self._mp3 = b""
        self._decoded = 0
        # Frame-wise decoding: byte offsets of decoded frames kept for context, and of the next frame.
        self._mp3_frames: deque[int] = deque(maxlen=_MP3_CONTEXT_FRAMES)
        self._mp3_next: int | None = None
        self._mp3_whole = False
        self._resampler = Resampler(sample_rate)

    def push(self, raw: bytes, content_type: str | None = None) -> tuple[bytes, int]:
        if not raw:
            return b"", self.sample_rate
        if self._mode is None:
            self._mode = self._detect(raw, content_type)
        if self._mode == "mp3":
            return self._push_mp3(raw), self.sample_rate
        if self._mode == "wav":
            return wav_to_pcm16(raw)
        if self._mode == "mulaw":
            return audioop.ulaw2lin(raw, 2), 8000
        if self._mode == "alaw":
            return audioop.alaw2lin(raw, 2), 8000
        if len(raw) % 2:
            raw = raw[:-1]
        return raw, self.sample_rate

    def _detect(self, raw: bytes, content_type: str | None) -> str:
        mime = _audio_mime(content_type)
        if mime in {"audio/mpeg", "audio/mp3", "audio/mpeg3"} or raw.startswith(b"ID3"):
            return "mp3"
        if mime in {"audio/wav", "audio/x-wav", "audio/wave"} or raw[:4] == b"RIFF":
            return "wav"
        if mime in {"audio/basic", "audio/pcmu", "audio/mulaw"}:
            return "mulaw"
        if mime in {"audio/alaw", "audio/pcma"}:
            return "alaw"
        if mime in {"audio/pcm", "audio/l16", "audio/linear16"}:
            return "pcm"
        if looks_like_mp3(raw):
            return "mp3"
        return "pcm"

    def _push_mp3(self, raw: bytes) -> bytes:
        self._mp3 += raw
        if self._mp3_whole:
            return self._push_mp3_whole()
        if self._mp3_next is None:
            skip = _id3_size(self._mp3)
            if skip is None or len(self._mp3) < skip + 4:
                return b""
            self._mp3_next = skip
        # Walk the complete frames that arrived since the last decode.
        offset = self._mp3_next
        new: list[int] = []
        samples_per_frame = native_rate = 0
        while True:
            header = mp3_frame_header(self._mp3, offset)
            if header is None:
                if len(self._mp3) - offset >= 4:
                    # Not a frame we can measure (free format, junk): decode the whole buffer.
                    # Audio already played is dropped so it is not spoken twice.
                    self._mp3_whole = True
                    self._mp3 = self._mp3[self._mp3_next :]
                    return self._push_mp3_whole()
                break
            size, samples_per_frame, native_rate = header
            if offset + size > len(self._mp3):
                break
            new.append(offset)
            offset += size
        if not new:
            return b""
        start = self._mp3_frames[0] if self._mp3_frames else new[0]
        try:
            pcm = _decode_mp3_native(self._mp3[start:offset], native_rate)
        except Exception:
            return b""
        wanted = len(new) * samples_per_frame * 2
        if len(pcm) < wanted:
            # Too little audio to lock on yet; try again with the next chunk.
            return b""
        self._mp3_frames.extend(new)
        self._mp3_next = offset
        # Drop bytes no later window needs, so every decode stays a fixed size.
        keep = self._mp3_frames[0]
        if keep:
            self._mp3 = self._mp3[keep:]
            self._mp3_frames = deque((item - keep for item in self._mp3_frames), maxlen=_MP3_CONTEXT_FRAMES)
            self._mp3_next -= keep
        return self._resampler.convert(pcm[-wanted:], native_rate)

    def _push_mp3_whole(self) -> bytes:
        try:
            pcm = decode_mp3_to_pcm16(self._mp3, self.sample_rate)
        except Exception:
            return b""
        if len(pcm) < self._decoded:
            fresh = pcm
        else:
            fresh = pcm[self._decoded :]
        self._decoded = len(pcm)
        return fresh
