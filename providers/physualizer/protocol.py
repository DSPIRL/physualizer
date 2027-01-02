"""
Wire format of the Physualizer relay, protocol version 2.

Binary frames are little-endian. A waveform frame is a 24-byte header followed by the samples
of one window of Music Assistant's visualizer data, in its own sample rate, channel count and
sample format, stamped with the moment the window ends; a beat frame is 16 bytes; spectrum,
loudness and peak frames are a 16-byte header followed by their values; an artwork frame is an
8-byte header followed by the encoded image. Text frames are JSON objects with a ``type``.
The shared fixtures in tests/fixtures/protocol_v2.json pin the format for both the
provider and the web client.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Any

from orjson import dumps

PROTOCOL_VERSION = 2
SUPPORTED_PROTOCOLS = (2,)
FRAME_SAMPLES = 1024
MAX_FRAME_SAMPLES = 8192
MAX_CHANNELS = 8
MAX_SPECTRUM_BANDS = 256

BEAT_KIND = 2
ARTWORK_KIND = 3
WAVEFORM_KIND = 4
SPECTRUM_KIND = 5
LOUDNESS_KIND = 6
PEAK_KIND = 7
WAVEFORM_HEADER = struct.Struct("<BBBBHHIIq")
BEAT_FRAME = struct.Struct("<BBHIq")
FEATURE_HEADER = struct.Struct("<BBHIq")
U8 = 1
S16 = 2
SAMPLE_FORMATS = {U8: "u8", S16: "s16"}
SAMPLE_BYTES = {U8: 1, S16: 2}
FEATURE_NAMES = {SPECTRUM_KIND: "spectrum", LOUDNESS_KIND: "loudness", PEAK_KIND: "peak"}
FEATURE_KINDS = {name: kind for kind, name in FEATURE_NAMES.items()}
ARTWORK_HEADER = struct.Struct("<BBHI")
ARTWORK_FORMATS = {1: "jpeg", 2: "png", 3: "webp"}
MAX_ARTWORK_BYTES = 512 * 1024

AUTH_FAILED_CODE = 4001
PROTOCOL_MISMATCH_CODE = 4002
HANDSHAKE_TIMEOUT_CODE = 4003

WAVEFORM_EXTENSION = "waveform"
WAVEFORM_TYPE = "waveform"
EXTENSIONS = ("presets", "artwork", WAVEFORM_EXTENSION)
FEATURE_EXTENSIONS = ("spectrum", "loudness", "peak")
PLAYERS_EXTENSION = "players"
DISPLAY_RESET_EXTENSION = "display_reset"
REQUEST_TYPES = frozenset(
    {
        "presets/list",
        "presets/get",
        "presets/save",
        "presets/delete",
        "favourites/set",
        "display/get",
        "display/set",
        "display/reset",
    }
)
PLAYER_REQUEST_TYPES = frozenset({"players/list", "player/select"})
CLIENT_MESSAGES = frozenset({"auth", "client/time", "client/hello", "client/report"})
MAX_REQUEST_ID = 64


@dataclass(frozen=True)
class WaveformFrame:
    """A decoded waveform frame."""

    generation: int
    sample_format: str
    channels: int
    sample_rate: int
    end_us: int
    samples: bytes

    @property
    def frames(self) -> int:
        """Return the number of samples per channel."""
        width = 1 if self.sample_format == "u8" else 2
        return len(self.samples) // (width * self.channels)


@dataclass(frozen=True)
class FeatureFrame:
    """A decoded spectrum, loudness or peak frame."""

    kind: str
    generation: int
    timestamp_us: int
    values: tuple[int, ...]


@dataclass(frozen=True)
class ArtworkFrame:
    """A decoded artwork frame; no format and no data means there is no artwork."""

    artwork_id: int
    image_format: str | None
    data: bytes


@dataclass(frozen=True)
class BeatFrame:
    """A decoded beat schedule entry."""

    generation: int
    timestamp_us: int
    downbeat: bool


def pack_waveform(
    generation: int,
    end_us: int,
    sample_rate: int,
    samples: bytes,
    layout: tuple[int, int] = (U8, 1),
) -> bytes:
    """
    Pack one waveform frame.

    :param generation: The stream generation the audio belongs to.
    :param end_us: Server clock time at which the window's last sample has been heard.
    :param sample_rate: The sample rate of the window.
    :param samples: The window's samples, interleaved; unsigned 8-bit with 128 as zero, or
        little-endian int16.
    :param layout: The sample format, ``U8`` or ``S16``, and how many channels the samples
        interleave.
    """
    sample_format, channels = layout
    frames = len(samples) // (SAMPLE_BYTES[sample_format] * channels)
    header = WAVEFORM_HEADER.pack(
        WAVEFORM_KIND, sample_format, channels, 0, frames, 0, generation, sample_rate, end_us
    )
    return header + samples


def pack_feature(kind: str, generation: int, timestamp_us: int, values: list[int]) -> bytes:
    """
    Pack one spectrum, loudness or peak frame.

    :param kind: ``spectrum``, ``loudness`` or ``peak``.
    :param generation: The stream generation the frame belongs to.
    :param timestamp_us: Server clock time the values describe.
    :param values: Spectrum bands or loudness as 0..65535 for -60..0 dB, or a peak's
        strength 1..255.
    """
    code = FEATURE_KINDS[kind]
    body = bytes(values) if code == PEAK_KIND else struct.pack(f"<{len(values)}H", *values)
    return FEATURE_HEADER.pack(code, 0, len(values), generation, timestamp_us) + body


def pack_beat(generation: int, timestamp_us: int, *, downbeat: bool) -> bytes:
    """
    Pack one beat schedule entry.

    :param generation: The stream generation the beat belongs to.
    :param timestamp_us: Server clock time of the beat.
    :param downbeat: Whether the beat starts a bar.
    """
    return BEAT_FRAME.pack(BEAT_KIND, 1 if downbeat else 0, 0, generation, timestamp_us)


def pack_artwork(artwork_id: int, image_format: str | None, data: bytes = b"") -> bytes:
    """
    Pack one artwork frame.

    :param artwork_id: The artwork's number, rising with every change.
    :param image_format: ``jpeg``, ``png`` or ``webp``, or None to clear the artwork.
    :param data: The encoded image.
    :raises ValueError: If the format is unknown or the data does not suit it.
    """
    codes = {name: code for code, name in ARTWORK_FORMATS.items()}
    if image_format is None:
        if data:
            raise ValueError("Cleared artwork carries no data")
        return ARTWORK_HEADER.pack(ARTWORK_KIND, 0, 0, artwork_id)
    if image_format not in codes or not 0 < len(data) <= MAX_ARTWORK_BYTES:
        raise ValueError("Unsupported artwork")
    return ARTWORK_HEADER.pack(ARTWORK_KIND, codes[image_format], 0, artwork_id) + data


def _unpack_artwork(frame: bytes) -> ArtworkFrame | None:
    """Decode an artwork frame, or return None for a malformed one."""
    if len(frame) < ARTWORK_HEADER.size:
        return None
    _, code, _, artwork_id = ARTWORK_HEADER.unpack_from(frame)
    data = frame[ARTWORK_HEADER.size :]
    if code == 0 and not data:
        return ArtworkFrame(artwork_id, None, b"")
    if code in ARTWORK_FORMATS and 0 < len(data) <= MAX_ARTWORK_BYTES:
        return ArtworkFrame(artwork_id, ARTWORK_FORMATS[code], data)
    return None


def _unpack_waveform(frame: bytes) -> WaveformFrame | None:
    """Decode a waveform frame, or return None for a malformed one."""
    if len(frame) < WAVEFORM_HEADER.size:
        return None
    _, code, channels, _, frames, _, generation, rate, end = WAVEFORM_HEADER.unpack_from(frame)
    if code not in SAMPLE_FORMATS or not 1 <= channels <= MAX_CHANNELS or rate <= 0:
        return None
    if not 0 < frames <= MAX_FRAME_SAMPLES:
        return None
    if len(frame) != WAVEFORM_HEADER.size + frames * channels * SAMPLE_BYTES[code]:
        return None
    samples = frame[WAVEFORM_HEADER.size :]
    return WaveformFrame(generation, SAMPLE_FORMATS[code], channels, rate, end, samples)


def _unpack_feature(frame: bytes) -> FeatureFrame | None:
    """Decode a spectrum, loudness or peak frame, or return None for a malformed one."""
    if len(frame) < FEATURE_HEADER.size:
        return None
    code, _, count, generation, timestamp = FEATURE_HEADER.unpack_from(frame)
    body = frame[FEATURE_HEADER.size :]
    if code == SPECTRUM_KIND and not 0 < count <= MAX_SPECTRUM_BANDS:
        return None
    if code != SPECTRUM_KIND and count != 1:
        return None
    width = 1 if code == PEAK_KIND else 2
    if len(body) != count * width:
        return None
    values = tuple(body) if width == 1 else struct.unpack(f"<{count}H", body)
    return FeatureFrame(FEATURE_NAMES[code], generation, timestamp, values)


def unpack(frame: bytes) -> WaveformFrame | FeatureFrame | BeatFrame | ArtworkFrame | None:
    """
    Decode a binary frame, or return None for a malformed one.

    :param frame: The frame as it travels on the wire.
    """
    if not frame:
        return None
    if frame[0] == WAVEFORM_KIND:
        return _unpack_waveform(frame)
    if frame[0] in FEATURE_NAMES:
        return _unpack_feature(frame)
    if frame[0] == BEAT_KIND and len(frame) == BEAT_FRAME.size:
        _, flags, _, generation, timestamp = BEAT_FRAME.unpack(frame)
        return BeatFrame(generation, timestamp, downbeat=bool(flags & 1))
    if frame[0] == ARTWORK_KIND:
        return _unpack_artwork(frame)
    return None


def frame_timestamp(frame: bytes) -> int:
    """Return the timestamp of a packed waveform, beat or feature frame."""
    offset = WAVEFORM_HEADER.size - 8 if frame[0] == WAVEFORM_KIND else BEAT_FRAME.size - 8
    return int(struct.unpack_from("<q", frame, offset)[0])


def message(kind: str, **fields: Any) -> str:
    """
    Return a text frame.

    :param kind: The message type.
    :param fields: The message's other fields.
    """
    return dumps({"type": kind, **fields}).decode()


def hello(
    server_us: int,
    user: str,
    server_version: str,
    settings: dict[str, Any] | None = None,
    extensions: tuple[str, ...] = EXTENSIONS,
) -> str:
    """
    Return the server's hello, sent once the connection is authenticated.

    :param server_us: The server clock now.
    :param user: The connected user's name.
    :param server_version: The Music Assistant server version.
    :param settings: What the plugin settings send every display: the ``flags`` they turn on
        or off and the ``defaults`` displays start with, each left out when empty.
    :param extensions: The optional features this server offers.
    """
    extra = {key: value for key, value in (settings or {}).items() if value}
    return message(
        "hello",
        protocol=PROTOCOL_VERSION,
        supported=list(SUPPORTED_PROTOCOLS),
        server_us=server_us,
        user=user,
        server_version=server_version,
        extensions=list(extensions),
        audio={"source": "visualizer", "frame_samples": FRAME_SAMPLES},
        **extra,
    )


def accepts(protocols: Any) -> int | None:
    """
    Return the protocol version to speak with a client, or None when there is none in common.

    :param protocols: The client's ``protocol`` field: one version or a list of them.
    """
    offered = protocols if isinstance(protocols, list) else [protocols]
    common = [v for v in offered if isinstance(v, int) and v in SUPPORTED_PROTOCOLS]
    return max(common) if common else None


def request_id(value: Any) -> str | int | None:
    """
    Return a client request id, or None when it is not a short string or an integer.

    :param value: The ``id`` field of a request.
    """
    if isinstance(value, str) and 0 < len(value) <= MAX_REQUEST_ID:
        return value
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) < 2**53:
        return value
    return None


def result_ok(rid: str | int | None, data: Any) -> str:
    """
    Return the successful reply to a request.

    :param rid: The request's id.
    :param data: The reply's payload.
    """
    return message("result", id=rid, ok=True, data=data)


def result_error(rid: str | int | None, code: str, text: str, **details: Any) -> str:
    """
    Return the failed reply to a request.

    :param rid: The request's id.
    :param code: A short machine-readable reason.
    :param text: A human-readable explanation.
    :param details: More fields of the error, such as the player it is about.
    """
    return message("result", id=rid, ok=False, error={"code": code, "message": text, **details})
