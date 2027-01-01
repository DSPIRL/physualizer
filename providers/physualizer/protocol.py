"""
Wire format of the Physualizer relay, protocol version 1.

Binary frames are little-endian. A PCM frame is a 24-byte header followed by interleaved
int16 samples; a beat frame is 16 bytes; an artwork frame is an 8-byte header followed by
the encoded image. Text frames are JSON objects with a ``type``.
The shared fixtures in tests/fixtures/protocol_v1.json pin the format for both the
provider and the web client.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Any

from orjson import dumps

PROTOCOL_VERSION = 1
SUPPORTED_PROTOCOLS = (1,)
SAMPLE_RATE = 22_050
CHANNELS = 2
FRAME_SAMPLES = 1024
MAX_FRAME_SAMPLES = 8192

PCM_KIND = 1
BEAT_KIND = 2
ARTWORK_KIND = 3
PCM_HEADER = struct.Struct("<BBHIIIq")
BEAT_FRAME = struct.Struct("<BBHIq")
ARTWORK_HEADER = struct.Struct("<BBHI")
ARTWORK_FORMATS = {1: "jpeg", 2: "png", 3: "webp"}
MAX_ARTWORK_BYTES = 512 * 1024

AUTH_FAILED_CODE = 4001
PROTOCOL_MISMATCH_CODE = 4002

EXTENSIONS = ("presets", "artwork")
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
class PcmFrame:
    """A decoded PCM frame."""

    generation: int
    sequence: int
    sample_rate: int
    channels: int
    timestamp_us: int
    samples: bytes

    @property
    def frames(self) -> int:
        """Return the number of samples per channel."""
        return len(self.samples) // (2 * self.channels)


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


def pack_pcm(
    generation: int,
    sequence: int,
    timestamp_us: int,
    samples: bytes,
) -> bytes:
    """
    Pack one PCM frame.

    :param generation: The stream generation the audio belongs to.
    :param sequence: The frame's number within its generation, from 0.
    :param timestamp_us: Server clock time at which the first sample is audible.
    :param samples: Interleaved little-endian int16 stereo samples at the relay rate.
    """
    frames = len(samples) // (2 * CHANNELS)
    header = PCM_HEADER.pack(
        PCM_KIND, CHANNELS, frames, generation, sequence, SAMPLE_RATE, timestamp_us
    )
    return header + samples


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


def _unpack_pcm(frame: bytes) -> PcmFrame | None:
    """Decode a PCM frame, or return None for a malformed one."""
    if len(frame) < PCM_HEADER.size:
        return None
    _, channels, frames, generation, sequence, rate, timestamp = PCM_HEADER.unpack_from(frame)
    if not 1 <= channels <= 2 or not 0 < frames <= MAX_FRAME_SAMPLES or rate <= 0:
        return None
    if len(frame) != PCM_HEADER.size + frames * channels * 2:
        return None
    return PcmFrame(generation, sequence, rate, channels, timestamp, frame[PCM_HEADER.size :])


def unpack(frame: bytes) -> PcmFrame | BeatFrame | ArtworkFrame | None:
    """
    Decode a binary frame, or return None for a malformed one.

    :param frame: The frame as it travels on the wire.
    """
    if not frame:
        return None
    if frame[0] == PCM_KIND:
        return _unpack_pcm(frame)
    if frame[0] == BEAT_KIND and len(frame) == BEAT_FRAME.size:
        _, flags, _, generation, timestamp = BEAT_FRAME.unpack(frame)
        return BeatFrame(generation, timestamp, downbeat=bool(flags & 1))
    if frame[0] == ARTWORK_KIND:
        return _unpack_artwork(frame)
    return None


def frame_timestamp(frame: bytes) -> int:
    """Return the timestamp of a packed PCM or beat frame."""
    offset = PCM_HEADER.size - 8 if frame[0] == PCM_KIND else BEAT_FRAME.size - 8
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
        audio={"sample_rate": SAMPLE_RATE, "channels": CHANNELS, "frame_samples": FRAME_SAMPLES},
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


def result_error(rid: str | int | None, code: str, text: str) -> str:
    """
    Return the failed reply to a request.

    :param rid: The request's id.
    :param code: A short machine-readable reason.
    :param text: A human-readable explanation.
    """
    return message("result", id=rid, ok=False, error={"code": code, "message": text})
