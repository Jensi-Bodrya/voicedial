"""Per-call noise suppression and speech detection; no call-time downloads.

Silero's ONNX inputs follow snakers4/silero-vad v6.2.1 (32ms + context).
RNNoise's C API processes 10ms mono float samples at 48kHz. The wheels are
installed without their offline audio/Torch helpers; only CPU inference runs.
"""

from __future__ import annotations

import audioop
import ctypes
import importlib.metadata
from functools import lru_cache

import numpy as np


@lru_cache(maxsize=1)
def silero_session():
    import onnxruntime as ort

    package = importlib.metadata.distribution("silero-vad")
    model = package.locate_file("silero_vad/data/silero_vad.onnx")
    options = ort.SessionOptions()
    options.inter_op_num_threads = 1
    options.intra_op_num_threads = 1
    return ort.InferenceSession(
        str(model), sess_options=options, providers=["CPUExecutionProvider"]
    )


@lru_cache(maxsize=1)
def rnnoise_library():
    package = importlib.metadata.distribution("pyrnnoise")
    library = ctypes.CDLL(str(package.locate_file("pyrnnoise/librnnoise.so")))
    library.rnnoise_create.argtypes = [ctypes.c_void_p]
    library.rnnoise_create.restype = ctypes.c_void_p
    library.rnnoise_destroy.argtypes = [ctypes.c_void_p]
    library.rnnoise_process_frame.argtypes = [
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
    ]
    library.rnnoise_process_frame.restype = ctypes.c_float
    library.rnnoise_get_frame_size.restype = ctypes.c_int
    if library.rnnoise_get_frame_size() != 480:
        raise RuntimeError("Unsupported noise suppression frame size")
    return library


def warm_audio_models() -> None:
    silero_session()
    rnnoise_library()


class NeuralAudio:
    """A single caller's recurrent states, resamplers, and bounded frame buffers."""

    def __init__(self, threshold: float = 0.5) -> None:
        self.session = silero_session()
        self.library = rnnoise_library()
        self.denoiser = self.library.rnnoise_create(None)
        if not self.denoiser:
            raise RuntimeError("Could not initialize noise suppression")
        self.threshold = threshold
        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self.context = np.zeros((1, 64), dtype=np.float32)
        self.up_state = None
        self.down_state = None
        self.input_buffer = bytearray()
        self.output_buffer = bytearray()
        self.speech_run_ms = 0

    def push(self, pcm16: bytes) -> list[tuple[bytes, float, int]]:
        up, self.up_state = audioop.ratecv(pcm16, 2, 1, 16000, 48000, self.up_state)
        self.input_buffer.extend(up)
        while len(self.input_buffer) >= 960:
            frame = np.frombuffer(bytes(self.input_buffer[:960]), dtype="<i2").astype(
                np.float32
            )
            del self.input_buffer[:960]
            pointer = frame.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            self.library.rnnoise_process_frame(self.denoiser, pointer, pointer)
            denoised = np.clip(frame, -32768, 32767).astype("<i2").tobytes()
            down, self.down_state = audioop.ratecv(
                denoised, 2, 1, 48000, 16000, self.down_state
            )
            self.output_buffer.extend(down)
        frames = []
        while len(self.output_buffer) >= 1024:
            pcm = bytes(self.output_buffer[:1024])
            del self.output_buffer[:1024]
            samples = (
                np.frombuffer(pcm, dtype="<i2").astype(np.float32).reshape(1, 512)
                / 32768
            )
            inputs = np.concatenate((self.context, samples), axis=1)
            probability, self.state = self.session.run(
                None,
                {
                    "input": inputs,
                    "state": self.state,
                    "sr": np.array(16000, dtype=np.int64),
                },
            )
            self.context = samples[:, -64:].copy()
            score = float(probability[0][0])
            self.speech_run_ms = (
                self.speech_run_ms + 32 if score >= self.threshold else 0
            )
            frames.append((pcm, score, self.speech_run_ms))
        return frames

    def close(self) -> None:
        if self.denoiser:
            self.library.rnnoise_destroy(self.denoiser)
            self.denoiser = None


def create_audio_frontend(settings):
    if not settings.neural_audio_enabled or settings.allows_fake():
        return None
    return NeuralAudio(settings.neural_vad_threshold)
