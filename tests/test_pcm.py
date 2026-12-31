"""Conversion of decoded playback PCM to the relay's stereo int16 at 22.05 kHz."""

from types import SimpleNamespace

import numpy as np
import pytest
from physualizer.pcm import Resampler, pcm_to_stereo, to_int16


def _format(bit_depth: int, channels: int, content_type: str = "pcm_s16le") -> SimpleNamespace:
    """Return a stand-in for an AudioFormat."""
    return SimpleNamespace(
        bit_depth=bit_depth, channels=channels, content_type=SimpleNamespace(value=content_type)
    )


def _sine(rate: int, seconds: float, frequency: float) -> np.ndarray:
    """Return a stereo sine, the right channel at half amplitude."""
    t = np.arange(int(rate * seconds)) / rate
    left = 0.5 * np.sin(2 * np.pi * frequency * t)
    return np.stack([left, left / 2], axis=1).astype(np.float32)


def _peak_frequency(samples: np.ndarray, rate: int) -> float:
    """Return the strongest frequency of a mono signal."""
    spectrum = np.abs(np.fft.rfft(samples * np.hanning(samples.size)))
    return float(np.fft.rfftfreq(samples.size, 1 / rate)[int(np.argmax(spectrum))])


def test_sixteen_bit_stereo() -> None:
    """16-bit interleaved PCM keeps its channels and scale."""
    data = np.array([16384, -16384, 32767, 0], dtype="<i2").tobytes()
    stereo = pcm_to_stereo(data, _format(16, 2))  # type: ignore[arg-type]
    assert stereo.shape == (2, 2)
    assert stereo[0].tolist() == pytest.approx([0.5, -0.5])


def test_mono_is_duplicated() -> None:
    """Mono fills both channels."""
    data = np.array([8192, -8192], dtype="<i2").tobytes()
    stereo = pcm_to_stereo(data, _format(16, 1))  # type: ignore[arg-type]
    assert stereo[:, 0].tolist() == stereo[:, 1].tolist() == pytest.approx([0.25, -0.25])


def test_twenty_four_bit() -> None:
    """Packed 24-bit samples are sign-extended."""
    data = bytes([0x00, 0x00, 0x40, 0x00, 0x00, 0xC0])
    stereo = pcm_to_stereo(data, _format(24, 2))  # type: ignore[arg-type]
    assert stereo[0].tolist() == pytest.approx([0.5, -0.5])


def test_float_and_extra_channels() -> None:
    """32-bit float is read as is, and only the first two of several channels are kept."""
    data = np.array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6], dtype="<f4").tobytes()
    stereo = pcm_to_stereo(data, _format(32, 3, "pcm_f32le"))  # type: ignore[arg-type]
    assert stereo.tolist() == [pytest.approx([0.1, 0.2]), pytest.approx([0.4, 0.5])]


def test_truncated_chunk() -> None:
    """A dangling partial frame is dropped rather than failing."""
    data = np.array([1, 2, 3], dtype="<i2").tobytes()
    assert pcm_to_stereo(data, _format(16, 2)).shape == (1, 2)  # type: ignore[arg-type]


def test_int16_output() -> None:
    """Output is clipped and rounded to little-endian int16."""
    out = to_int16(np.array([[2.0, -2.0], [0.5, 0.0]], dtype=np.float32))
    assert np.frombuffer(out, dtype="<i2").tolist() == [32767, -32767, 16384, 0]


@pytest.mark.parametrize("rate", [22_050, 44_100, 48_000, 96_000, 16_000])
def test_resampled_length_and_pitch(rate: int) -> None:
    """One second at any rate becomes about one second at 22.05 kHz, at the same pitch."""
    resampler = Resampler(rate)
    out = np.concatenate([resampler.process(block) for block in np.split(_sine(rate, 4, 440), 4)])
    assert abs(out.shape[0] - 4 * 22_050) <= 2
    assert _peak_frequency(out[:, 0], 22_050) == pytest.approx(440, abs=2)
    assert np.max(np.abs(out[5000:, 1])) == pytest.approx(0.25, abs=0.02)


def test_resampling_is_continuous_across_blocks() -> None:
    """Feeding a signal in uneven blocks gives the same output as feeding it at once."""
    signal = _sine(48_000, 1, 1000)
    whole = Resampler(48_000).process(signal)
    pieces = Resampler(48_000)
    parts = [pieces.process(block) for block in np.split(signal, [1, 777, 30_000, 47_999])]
    assert np.allclose(np.concatenate(parts), whole, atol=1e-5)


def test_alias_is_filtered() -> None:
    """A tone above the output's Nyquist frequency is suppressed, not folded down."""
    out = Resampler(48_000).process(_sine(48_000, 1, 15_000))
    assert np.max(np.abs(out[200:, 0])) < 0.02
