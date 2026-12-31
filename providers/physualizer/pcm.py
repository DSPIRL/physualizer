"""Conversion of Music Assistant's decoded PCM to the relay's stereo int16 at 22.05 kHz."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
from scipy.signal import firwin, lfilter

from .protocol import SAMPLE_RATE

if TYPE_CHECKING:
    from music_assistant_models.media_items import AudioFormat

FILTER_TAPS = 63
CUTOFF = 0.9


def pcm_to_stereo(data: bytes, pcm_format: AudioFormat) -> np.ndarray:
    """
    Return interleaved PCM as a float32 array of shape (frames, 2) in -1.0..1.0.

    Mono is duplicated into both channels; past two channels only the first two are kept.

    :param data: Raw interleaved PCM as the playback buffer holds it.
    :param pcm_format: The buffer's PCM format, giving bit depth and channel count.
    """
    bit_depth = pcm_format.bit_depth
    if bit_depth == 24:
        packed = np.frombuffer(data[: len(data) - len(data) % 3], dtype=np.uint8)
        wide = packed.reshape(-1, 3).astype(np.int32)
        raw = wide[:, 0] | wide[:, 1] << 8 | wide[:, 2] << 16
        raw[raw >= 1 << 23] -= 1 << 24
        scaled = raw.astype(np.float32) / float(1 << 23)
    elif bit_depth == 32 and pcm_format.content_type.value.startswith("pcm_f"):
        scaled = np.frombuffer(data[: len(data) - len(data) % 4], dtype="<f4").astype(np.float32)
    else:
        dtype = "<i2" if bit_depth == 16 else "<i4"
        width = np.dtype(dtype).itemsize
        ints = np.frombuffer(data[: len(data) - len(data) % width], dtype=dtype)
        scaled = ints.astype(np.float32) / float(1 << (width * 8 - 1))
    channels = max(1, pcm_format.channels)
    frames = scaled[: scaled.size - scaled.size % channels].reshape(-1, channels)
    if channels == 1:
        return np.repeat(frames, 2, axis=1)
    return np.ascontiguousarray(frames[:, :2])


def to_int16(stereo: np.ndarray) -> bytes:
    """
    Return float stereo samples as interleaved little-endian int16.

    :param stereo: Samples of shape (frames, 2) in -1.0..1.0.
    """
    clipped = np.clip(stereo, -1.0, 1.0) * 32767.0
    return np.rint(clipped).astype("<i2").tobytes()


class Resampler:
    """Streaming resampler from a source rate to the relay rate, with an anti-alias filter."""

    def __init__(self, source_rate: int, target_rate: int = SAMPLE_RATE) -> None:
        """
        Initialize the resampler.

        :param source_rate: Sample rate of the input.
        :param target_rate: Sample rate of the output.
        """
        self.source_rate = source_rate
        self.target_rate = target_rate
        self.step = source_rate / target_rate
        self._taps: np.ndarray | None = None
        self._state = np.zeros((0, 2), dtype=np.float64)
        if source_rate > target_rate:
            self._taps = firwin(FILTER_TAPS, CUTOFF * target_rate / source_rate)
            self._state = np.zeros((FILTER_TAPS - 1, 2), dtype=np.float64)
        self._tail = np.zeros((0, 2), dtype=np.float32)
        self._position = 0.0

    @property
    def delay_seconds(self) -> float:
        """Return how far the output lags the input, from the filter's group delay."""
        if self._taps is None:
            return 0.0
        return (FILTER_TAPS - 1) / 2 / self.source_rate

    def process(self, block: np.ndarray) -> np.ndarray:
        """
        Resample the next block of a continuous input.

        :param block: Input samples of shape (frames, 2).
        :return: The output samples this block completes, of shape (frames, 2).
        """
        if self._taps is not None and block.size:
            filtered, self._state = lfilter(self._taps, 1.0, block, axis=0, zi=self._state)
            block = filtered.astype(np.float32)
        data = np.concatenate([self._tail, block]) if self._tail.size else block
        last = data.shape[0] - 2
        if last < self._position:
            self._tail = data
            return np.zeros((0, 2), dtype=np.float32)
        count = int((last - self._position) // self.step) + 1
        index = self._position + np.arange(count) * self.step
        base = index.astype(np.int64)
        frac = (index - base).astype(np.float32)[:, None]
        out = data[base] * (1.0 - frac) + data[base + 1] * frac
        following = self._position + count * self.step
        keep = int(following)
        self._tail = data[keep:]
        self._position = following - keep
        result: np.ndarray = out.astype(np.float32)
        return result
