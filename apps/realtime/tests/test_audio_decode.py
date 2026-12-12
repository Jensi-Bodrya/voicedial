import audioop
import wave
from pathlib import Path

from realtime.audio import TtsAudioDecoder, decode_mp3_to_pcm16


FIXTURE = Path(__file__).parent / "fixtures" / "english-tone.mp3"


def test_mp3_chunks_decode_to_the_same_pcm_as_the_whole_file():
    mp3 = FIXTURE.read_bytes()
    expected = decode_mp3_to_pcm16(mp3, 16000)
    decoder = TtsAudioDecoder(16000)
    split = len(mp3) // 3
    pieces = (mp3[:split], mp3[split : split * 2], mp3[split * 2 :])
    pcm = b"".join(decoder.push(piece, "audio/mp3")[0] for piece in pieces)
    assert pcm == expected
    assert audioop.rms(pcm, 2) > 500


def test_raw_pcm_and_wav_are_not_treated_as_mp3():
    pcm = b"\x01\x00" * 80
    decoder = TtsAudioDecoder(16000)
    decoded, rate = decoder.push(pcm, None)
    assert decoded == pcm
    assert rate == 16000

    wav_pcm = b"\x10\x00" * 160
    buffer = __import__("io").BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(22050)
        handle.writeframes(wav_pcm)
    wav_decoder = TtsAudioDecoder(16000)
    decoded_wav, wav_rate = wav_decoder.push(buffer.getvalue(), "audio/wav")
    assert decoded_wav == wav_pcm
    assert wav_rate == 22050


def _long_mp3(repeats: int) -> bytes:
    """The fixture's frames repeated: a valid stream of any length, like a long TTS reply."""
    mp3 = FIXTURE.read_bytes()
    tag = 10 + ((mp3[6] << 21) | (mp3[7] << 14) | (mp3[8] << 7) | mp3[9])
    return mp3[:tag] + mp3[tag:] * repeats


def _push_all(mp3: bytes, size: int) -> bytes:
    decoder = TtsAudioDecoder(16000)
    return b"".join(decoder.push(mp3[i : i + size], "audio/mpeg")[0] for i in range(0, len(mp3), size))


def test_long_mp3_streams_decode_to_the_same_pcm_as_the_whole_file():
    mp3 = _long_mp3(40)
    expected = decode_mp3_to_pcm16(mp3, 16000)
    for size in (97, 288, 1000, 4096):
        assert _push_all(mp3, size) == expected, size


def test_mp3_decode_time_grows_linearly_with_reply_length():
    import time

    def cost(repeats: int) -> float:
        mp3 = _long_mp3(repeats)
        best = float("inf")
        for _ in range(3):
            started = time.perf_counter()
            _push_all(mp3, 300)
            best = min(best, time.perf_counter() - started)
        return best

    short, long = cost(20), cost(160)
    # Eight times the audio: linear work is ~8x; re-decoding the whole buffer was ~64x.
    assert long < short * 20, (short, long)
