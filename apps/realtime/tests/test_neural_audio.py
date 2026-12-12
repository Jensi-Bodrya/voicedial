import importlib.metadata
import numpy as np
import pytest

from realtime.neural_audio import NeuralAudio


def installed():
    try:
        importlib.metadata.version("silero-vad")
        importlib.metadata.version("pyrnnoise")
        importlib.metadata.version("onnxruntime")
        return True
    except importlib.metadata.PackageNotFoundError:
        return False


@pytest.mark.skipif(
    not installed(),
    reason="Install the pinned realtime audio model wheels for CPU inference checks",
)
def test_neural_audio_ignores_silence_and_stationary_noise():
    frontend = NeuralAudio()
    noise = (
        np.random.default_rng(42)
        .normal(0, 2500, 16000)
        .clip(-32768, 32767)
        .astype("<i2")
        .tobytes()
    )
    try:
        silence_frames = frontend.push(b"\0\0" * 16000)
        assert max(score for _, score, _ in silence_frames) < 0.5
        frames = frontend.push(noise)
        assert max(run_ms for _, _, run_ms in frames) < 150
        output = np.frombuffer(
            b"".join(pcm for pcm, _, _ in frames), dtype="<i2"
        ).astype(float)
        assert np.sqrt(np.mean(output**2)) < 2500
        assert len(frontend.input_buffer) < 960
        assert len(frontend.output_buffer) < 1024
    finally:
        frontend.close()
        frontend.close()  # shutdown is idempotent


@pytest.mark.skipif(
    not installed(),
    reason="Install the pinned realtime audio model wheels for CPU inference checks",
)
def test_packet_sizes_preserve_inference_audio_and_recurrent_state():
    noise = (
        np.random.default_rng(123)
        .normal(0, 1500, 16000)
        .clip(-32768, 32767)
        .astype("<i2")
        .tobytes()
    )
    whole = NeuralAudio()
    split = NeuralAudio()
    try:
        one = whole.push(noise)
        many = []
        for offset in range(0, len(noise), 318):
            many.extend(split.push(noise[offset : offset + 318]))
        assert b"".join(pcm for pcm, _, _ in one) == b"".join(pcm for pcm, _, _ in many)
        assert [score for _, score, _ in one] == [score for _, score, _ in many]
        assert whole.state is not split.state
    finally:
        whole.close()
        split.close()
