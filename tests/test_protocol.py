"""The relay's wire format against the protocol fixtures the web client also reads."""

import json
import struct
from pathlib import Path
from typing import Any

import pytest
from orjson import loads
from physualizer.protocol import (
    EXTENSIONS,
    PLAYERS_EXTENSION,
    S16,
    U8,
    ArtworkFrame,
    BeatFrame,
    FeatureFrame,
    WaveformFrame,
    accepts,
    hello,
    message,
    pack_artwork,
    pack_beat,
    pack_feature,
    pack_waveform,
    request_id,
    result_error,
    result_ok,
    unpack,
)
from physualizer.relay import report_fields
from physualizer.tap import Tap, feature_values, palette_payload, track_payload

FIXTURES = json.loads((Path(__file__).parent / "fixtures" / "protocol_v2.json").read_text())
SERVER = {entry["name"]: entry["message"] for entry in FIXTURES["server"]}
CLIENT = {entry["name"]: entry["message"] for entry in FIXTURES["client"]}
SERVER_FEATURE = {
    entry["name"]: entry["decoded"]["values"]
    for entry in FIXTURES["binary"]
    if entry["decoded"]["kind"] in {"spectrum", "loudness", "peak"}
}


def _decoded(
    frame: WaveformFrame | FeatureFrame | BeatFrame | ArtworkFrame | None,
) -> dict[str, Any]:
    """Return a decoded frame in the fixtures' shape."""
    if isinstance(frame, ArtworkFrame):
        return {
            "kind": "artwork",
            "artwork_id": frame.artwork_id,
            "format": frame.image_format,
            "data": frame.data.hex(),
        }
    if isinstance(frame, WaveformFrame):
        count = len(frame.samples) // 2
        samples = (
            list(frame.samples)
            if frame.sample_format == "u8"
            else list(struct.unpack(f"<{count}h", frame.samples))
        )
        return {
            "kind": "waveform",
            "generation": frame.generation,
            "sample_format": frame.sample_format,
            "channels": frame.channels,
            "frames": frame.frames,
            "sample_rate": frame.sample_rate,
            "end_us": frame.end_us,
            "samples": samples,
        }
    if isinstance(frame, FeatureFrame):
        return {
            "kind": frame.kind,
            "generation": frame.generation,
            "timestamp_us": frame.timestamp_us,
            "values": list(frame.values),
        }
    assert isinstance(frame, BeatFrame)
    return {
        "kind": "beat",
        "generation": frame.generation,
        "timestamp_us": frame.timestamp_us,
        "downbeat": frame.downbeat,
    }


@pytest.mark.parametrize("entry", FIXTURES["binary"], ids=lambda entry: entry["name"])
def test_binary_frames_decode(entry: dict[str, Any]) -> None:
    """Every binary fixture decodes to its documented fields."""
    assert _decoded(unpack(bytes.fromhex(entry["hex"]))) == entry["decoded"]


@pytest.mark.parametrize("entry", FIXTURES["binary"], ids=lambda entry: entry["name"])
def test_binary_frames_encode(entry: dict[str, Any]) -> None:
    """The provider packs every frame exactly as the fixtures hold it."""
    decoded = entry["decoded"]
    if decoded["kind"] == "artwork":
        packed = pack_artwork(
            decoded["artwork_id"], decoded["format"], bytes.fromhex(decoded["data"])
        )
    elif decoded["kind"] == "beat":
        packed = pack_beat(
            decoded["generation"], decoded["timestamp_us"], downbeat=decoded["downbeat"]
        )
    elif decoded["kind"] == "waveform":
        u8 = decoded["sample_format"] == "u8"
        values = decoded["samples"]
        samples = bytes(values) if u8 else struct.pack(f"<{len(values)}h", *values)
        packed = pack_waveform(
            decoded["generation"],
            decoded["end_us"],
            decoded["sample_rate"],
            samples,
            (U8 if u8 else S16, decoded["channels"]),
        )
    else:
        packed = pack_feature(
            decoded["kind"], decoded["generation"], decoded["timestamp_us"], decoded["values"]
        )
    assert packed.hex() == entry["hex"]


@pytest.mark.parametrize("entry", FIXTURES["malformed"], ids=lambda entry: entry["name"])
def test_malformed_frames_are_dropped(entry: dict[str, Any]) -> None:
    """A frame of the wrong length, kind or shape decodes to nothing."""
    assert unpack(bytes.fromhex(entry["hex"])) is None


@pytest.mark.parametrize("entry", FIXTURES["handshake"], ids=str)
def test_protocol_agreement(entry: dict[str, Any]) -> None:
    """The provider agrees on a version only when the client offers one it speaks."""
    assert accepts(entry["offered"]) == entry["agreed"]


def test_hello() -> None:
    """The hello names the protocol, the supported versions and the audio format."""
    assert loads(hello(1_000_000, "admin", "2.12.0")) == SERVER["hello"]
    flags = {"imported_shaders": True, "debug_hud": False}
    with_flags = hello(1_000_000, "admin", "2.12.0", {"flags": flags, "defaults": None})
    assert loads(with_flags) == SERVER["hello with flags"]
    assert loads(hello(1_000_000, "admin", "2.12.0", {"flags": {}})) == SERVER["hello"]
    with_players = hello(1_000_000, "admin", "2.12.0", None, (*EXTENSIONS, PLAYERS_EXTENSION))
    assert loads(with_players) == SERVER["hello with players"]
    defaults = SERVER["hello with defaults"]["defaults"]
    with_defaults = hello(1_000_000, "admin", "2.12.0", {"flags": {}, "defaults": defaults})
    assert loads(with_defaults) == SERVER["hello with defaults"]


def test_stream_start() -> None:
    """A tap announces its generation with the format of the visualizer data."""
    tap = Tap("kitchen")
    tap.generation = 7
    tap.sample_rate = 44_100
    assert loads(tap.stream_start_message()) == SERVER["stream start"]


def test_lifecycle_messages() -> None:
    """Clear and end carry the stream generation, a clear the sample rate from then on."""
    clear = message("stream/clear", generation=8, previous=7, sample_rate=48_000)
    assert loads(clear) == SERVER["stream clear"]
    assert loads(message("stream/end", generation=8)) == SERVER["stream end"]
    assert loads(message("playing", count=2)) == SERVER["playing"]


def test_palette() -> None:
    """A palette names every colour field, null when the artwork has none."""
    palette = type("Palette", (), {"background_dark": (10, 20, 30), "primary": (200, 100, 50)})
    colors = palette_payload(palette())
    assert loads(message("palette", colors=colors)) == SERVER["palette"]
    assert all(value is None for value in palette_payload(None).values())


def test_track() -> None:
    """Track metadata carries what a preset may show, and null without media."""
    media = type(
        "Media",
        (),
        {
            "title": "Song",
            "artist": "Artist",
            "album": "Album",
            "album_artist": "Artist",
            "duration": 215.5,
            "media_type": "track",
            "queue_item_id": "q1",
            "image_url": "http://ma/imageproxy?token=x",
        },
    )
    assert loads(message("track", track=track_payload(media()))) == SERVER["track"]
    assert loads(message("track", track=track_payload(None))) == SERVER["no track"]


def test_report_fields() -> None:
    """A report keeps short scalar fields and drops anything that may hold a secret."""
    report = dict(CLIENT["report"]["report"])
    report |= {
        "token": "TOKEN",
        "auth_header": "x",
        "nested": {"a": 1},
        "Bad Key": 1,
        "error": "line\nbreak" + "x" * 1000,
    }
    fields = report_fields(report)
    assert "token" not in fields
    assert "auth_header" not in fields
    assert "nested" not in fields
    assert "Bad Key" not in fields
    assert fields["webgl2"] == "True"
    assert "\n" not in fields["error"]
    assert len(fields["error"]) == 300
    assert report_fields("nope") == {}


def test_results() -> None:
    """Request results carry the request id and either data or an error."""
    ok = SERVER["result favourites"]
    assert loads(result_ok("r6", ok["data"])) == ok
    error = SERVER["result error"]
    assert loads(result_error("r4", code="forbidden", text=error["error"]["message"])) == error


def test_request_ids() -> None:
    """A request id is a short string or a safe integer."""
    assert request_id("r1") == "r1"
    assert request_id(7) == 7
    for bad in (None, "", "x" * 65, True, 2**60, 1.5, ["r1"]):
        assert request_id(bad) is None


def test_artwork_packing_rejects_what_cannot_be_decoded() -> None:
    """The provider never packs an artwork frame the client would drop."""
    with pytest.raises(ValueError, match="no data"):
        pack_artwork(1, None, b"x")
    with pytest.raises(ValueError, match="Unsupported"):
        pack_artwork(1, "gif", b"x")
    with pytest.raises(ValueError, match="Unsupported"):
        pack_artwork(1, "jpeg", b"")
    with pytest.raises(ValueError, match="Unsupported"):
        pack_artwork(1, "jpeg", bytes(512 * 1024 + 1))


def test_visualizer_payloads() -> None:
    """The visualizer data's big-endian values and palette fields become the relay's."""
    spectrum = struct.pack(">4H", 0, 1, 32768, 65535)
    assert feature_values("spectrum", spectrum) == SERVER_FEATURE["spectrum"]
    assert feature_values("loudness", struct.pack(">H", 40000)) == [40000]
    assert feature_values("peak", b"\xc8") == [200]
    assert feature_values("spectrum", spectrum[:-1]) is None
    assert feature_values("loudness", spectrum) is None
    assert feature_values("peak", b"") is None
    colors = {"background_dark": [10, 20, 30], "primary": [200, 100, 50], "accent": None}
    assert loads(message("palette", colors=palette_payload(colors))) == SERVER["palette"]
