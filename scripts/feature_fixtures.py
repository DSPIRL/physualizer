"""
Write the calibration fixtures of the server's spectrum, loudness and peak frames.

Each known signal is made sample by sample from the constants in its definition, so the web
tests rebuild the same audio bit for bit. The pinned server turns it into the frames a viewer
receives: its waveform windows and the features of its FeatureExtractor, second by second as
the tap renders them. Run it from the root of the repository after moving the server pin:

    PYTHONPATH=providers uv run python scripts/feature_fixtures.py
"""

import base64
import json
import logging
import math
import struct
from pathlib import Path
from typing import Any, cast

import numpy as np
from physualizer.tap import feature_values

from music_assistant.controllers.streams.visualizer import VisualizerSource
from music_assistant.controllers.streams.visualizer.messages import VisualizerType
from music_assistant.controllers.streams.visualizer.tap import TrackCursor

FIXTURE = Path(__file__).parents[1] / "tests" / "fixtures" / "visualizer_features.json"
SAMPLE_RATE = 48_000
SECONDS = 2
FNV_OFFSET = 0x811C9DC5
FNV_PRIME = 0x01000193
MASK = 0xFFFFFFFF


def sine(freq: float, amp: float) -> dict[str, Any]:
    """Return a sine part: its amplitude and the rotation of one sample."""
    step = 2 * math.pi * freq / SAMPLE_RATE
    return {"type": "sine", "amp": amp, "cos": math.cos(step), "sin": math.sin(step)}


def decay(seconds: float) -> float:
    """Return the factor per sample of an envelope that falls by 1/e in the given time."""
    return math.exp(-1 / (seconds * SAMPLE_RATE))


def drums(amp: float, seed: int) -> dict[str, Any]:
    """Return a drum part: a kick on each beat at 120 bpm, a snare between, hats in eighths."""
    kick = sine(55, 1)
    snare = sine(180, 1)
    return {
        "type": "drums",
        "amp": amp,
        "seed": seed,
        "beat": SAMPLE_RATE // 2,
        "kick": [kick["cos"], kick["sin"], decay(0.15)],
        "snare": [snare["cos"], snare["sin"], decay(0.08)],
        "hat": decay(0.02),
    }


SIGNALS: list[dict[str, Any]] = [
    {"name": "tone 1 kHz at -6 dBFS", "parts": [sine(1000, 0.5)]},
    {"name": "tone 1 kHz at -20 dBFS", "parts": [sine(1000, 0.1)]},
    {"name": "tone 1 kHz at -40 dBFS", "parts": [sine(1000, 0.01)]},
    {"name": "tone 1 kHz at -50 dBFS", "parts": [sine(1000, 0.003)]},
    {"name": "tone 100 Hz at -10 dBFS", "parts": [sine(100, 0.3)]},
    {"name": "tone 6 kHz at -14 dBFS", "parts": [sine(6000, 0.2)]},
    {"name": "pink noise", "parts": [{"type": "pink", "amp": 0.5, "seed": 7}]},
    {"name": "drums", "parts": [drums(0.6, 11)]},
    {
        "name": "quiet passage",
        "parts": [drums(0.005, 23), sine(220, 0.0025), sine(277.18, 0.0025), sine(329.63, 0.0025)],
    },
]


class Noise:
    """Uniform noise in -1..1 from a xorshift32 generator."""

    def __init__(self, seed: int) -> None:
        """Initialize the generator."""
        self.state = seed

    def next(self) -> float:
        """Return the next sample."""
        x = self.state
        x ^= (x << 13) & MASK
        x ^= x >> 17
        x ^= (x << 5) & MASK
        self.state = x
        return x / 4294967296 * 2 - 1


def render_part(part: dict[str, Any], count: int) -> list[float]:
    """Return the samples of one part of a signal."""
    out = [0.0] * count
    if part["type"] == "sine":
        c, s, x, y = part["cos"], part["sin"], 1.0, 0.0
        for n in range(count):
            out[n] = part["amp"] * y
            x, y = c * x - s * y, s * x + c * y
    elif part["type"] == "pink":
        noise = Noise(part["seed"])
        b0 = b1 = b2 = 0.0
        for n in range(count):
            w = noise.next()
            b0 = 0.99765 * b0 + w * 0.099046
            b1 = 0.963 * b1 + w * 0.2965164
            b2 = 0.57 * b2 + w * 1.0526913
            out[n] = part["amp"] * (b0 + b1 + b2 + w * 0.1848) / 4
    else:
        noise = Noise(part["seed"])
        kc, ks, kd = part["kick"]
        sc, ss, sd = part["snare"]
        beat = part["beat"]
        kx = ky = sx = sy = kick = snare = hat = previous = 0.0
        for n in range(count):
            if n % beat == 0:
                kx, ky, kick = 1.0, 0.0, 1.0
            if n % beat == beat // 2:
                sx, sy, snare = 1.0, 0.0, 1.0
            if n % (beat // 2) == 0:
                hat = 1.0
            w = noise.next()
            value = 0.7 * kick * ky + snare * (0.25 * w + 0.1 * sy) + 0.15 * hat * (w - previous)
            out[n] = part["amp"] * value
            previous = w
            kx, ky = kc * kx - ks * ky, ks * kx + kc * ky
            sx, sy = sc * sx - ss * sy, ss * sx + sc * sy
            kick *= kd
            snare *= sd
            hat *= part["hat"]
    return out


def render(signal: dict[str, Any]) -> np.ndarray:
    """Return a signal as the mono 16 bit PCM the tap renders frames of."""
    count = SAMPLE_RATE * SECONDS
    mix = np.zeros(count)
    for part in signal["parts"]:
        mix += np.array(render_part(part, count))
    return np.rint(np.clip(mix, -1.0, 1.0) * 32767.0).astype("<i2")


def fnv1a(data: bytes) -> int:
    """Return the 32 bit FNV-1a hash of some bytes."""
    value = FNV_OFFSET
    for byte in data:
        value = ((value ^ byte) * FNV_PRIME) & MASK
    return value


def frames_of(signal: dict[str, Any]) -> dict[str, Any]:
    """Return what the server sends of a signal, with the signal's definition."""
    pcm = render(signal)
    source = VisualizerSource(cast("Any", None), logging.getLogger(__name__))
    cursor = TrackCursor(item_id="fixture", anchor_us=0, next_chunk=0, sample_rate=SAMPLE_RATE)
    frames = []
    for chunk in range(SECONDS):
        audio = pcm[chunk * SAMPLE_RATE : (chunk + 1) * SAMPLE_RATE].tobytes()
        frames += source._render_second(cursor, chunk, audio, with_features=True)  # noqa: SLF001
    waveform = [frame for frame in frames if frame.type == VisualizerType.WAVEFORM]
    spectrum = [frame for frame in frames if frame.type == VisualizerType.SPECTRUM]
    loudness = [frame for frame in frames if frame.type == VisualizerType.LOUDNESS]
    peak = [frame for frame in frames if frame.type == VisualizerType.PEAK]
    bands = [feature_values("spectrum", frame.data) or [] for frame in spectrum]
    return {
        **signal,
        "waveform": {
            "end_us": [frame.timestamp_us for frame in waveform],
            "fnv1a": fnv1a(b"".join(frame.data for frame in waveform)),
        },
        "spectrum": {
            "timestamps_us": [frame.timestamp_us for frame in spectrum],
            "bands": base64.b64encode(
                b"".join(struct.pack(f"<{len(values)}H", *values) for values in bands)
            ).decode(),
        },
        "loudness": {
            "timestamps_us": [frame.timestamp_us for frame in loudness],
            "values": [(feature_values("loudness", frame.data) or [0])[0] for frame in loudness],
        },
        "peak": {
            "timestamps_us": [frame.timestamp_us for frame in peak],
            "values": [(feature_values("peak", frame.data) or [0])[0] for frame in peak],
        },
    }


def build() -> dict[str, Any]:
    """Return the fixtures."""
    return {"sample_rate": SAMPLE_RATE, "signals": [frames_of(signal) for signal in SIGNALS]}


def main() -> None:
    """Write the fixtures."""
    FIXTURE.write_text(json.dumps(build(), indent=1) + "\n")


if __name__ == "__main__":
    main()
