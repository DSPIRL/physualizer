"""The audio tap's frames and stream lifecycle, without a server."""

import asyncio
import logging
from collections.abc import Coroutine
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest
from music_assistant_models.enums import PlaybackState
from orjson import loads
from physualizer import tap as tap_module
from physualizer.protocol import (
    FRAME_SAMPLES,
    SAMPLE_RATE,
    ArtworkFrame,
    BeatFrame,
    PcmFrame,
    pack_artwork,
    unpack,
)
from physualizer.tap import TapManager, TrackCursor, ViewerQueue


class FakeMass:
    """Just enough of Music Assistant for a tap."""

    def __init__(self) -> None:
        """Initialize with an idle player."""
        self.queue = SimpleNamespace(
            state=PlaybackState.IDLE,
            corrected_elapsed_time=0.0,
            playback_speed=1.0,
            current_item=None,
        )
        self.player = SimpleNamespace(current_media=None)
        self.player_queues = SimpleNamespace(get_active_queue=lambda _player_id: self.queue)
        self.players = SimpleNamespace(get_player=lambda _player_id: self.player)

    def create_task(self, coro: Coroutine[Any, Any, Any], **_kwargs: Any) -> None:
        """Drop a background task: beat lookups are not under test here."""
        coro.close()


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """Freeze the server clock at a value the test can move."""
    now = [10_000_000]
    monkeypatch.setattr(tap_module, "server_now_us", lambda: now[0])
    return now


def _setup() -> tuple[FakeMass, TapManager, tap_module.Tap, ViewerQueue]:
    """Return a manager with one tap and one attached viewer queue."""
    mass = FakeMass()
    manager = TapManager(mass, logging.getLogger("test"))  # type: ignore[arg-type]
    tap = tap_module.Tap("kitchen")
    queue = ViewerQueue()
    tap.queues.add(queue)
    return mass, manager, tap, queue


def _drain(queue: ViewerQueue) -> list[bytes | str]:
    """Return everything queued so far."""
    items = list(queue._items)
    queue._items.clear()
    return items


def _texts(items: list[bytes | str]) -> list[dict[str, Any]]:
    """Return the decoded text messages among queued items."""
    return [loads(item) for item in items if isinstance(item, str)]


def _item(item_id: str) -> SimpleNamespace:
    """Return a queue item stand-in."""
    return SimpleNamespace(queue_item_id=item_id, streamdetails=None)


def _buffer(oldest: int = 0) -> SimpleNamespace:
    """Return a playback buffer stand-in."""
    return SimpleNamespace(first_buffered_chunk=oldest)


def _one_second(rate: int) -> bytes:
    """Return one second of 16-bit stereo silence with a click."""
    samples = np.zeros((rate, 2), dtype="<i2")
    samples[0] = 10_000
    return samples.tobytes()


def test_start_clear_end(clock: list[int]) -> None:
    """A new stream starts, a seek clears into a new generation, a stop ends it."""
    _mass, manager, tap, queue = _setup()
    play = SimpleNamespace(corrected_elapsed_time=12.0, playback_speed=1.0)
    cursor = manager._align(tap, None, _item("a"), play, _buffer())  # type: ignore[arg-type]
    start = _texts(_drain(queue))
    assert start[0]["type"] == "stream/start"
    assert start[0]["sample_rate"] == SAMPLE_RATE
    first = start[0]["generation"]
    assert cursor.next_chunk == 12
    assert cursor.anchor_us == clock[0] - 12_000_000

    clock[0] += 1_000_000
    play.corrected_elapsed_time = 13.5
    same = manager._align(tap, cursor, _item("a"), play, _buffer())  # type: ignore[arg-type]
    assert same is cursor
    assert _drain(queue) == []

    play.corrected_elapsed_time = 15.0
    assert manager._align(tap, cursor, _item("a"), play, _buffer()) is cursor  # type: ignore[arg-type]
    play.corrected_elapsed_time = 13.0
    assert manager._align(tap, cursor, _item("a"), play, _buffer()) is cursor  # type: ignore[arg-type]
    clock[0] += 600_000
    play.corrected_elapsed_time = 15.6
    assert manager._align(tap, cursor, _item("a"), play, _buffer()) is cursor  # type: ignore[arg-type]
    assert _drain(queue) == []

    clock[0] += 600_000
    play.corrected_elapsed_time = 16.2
    cursor = manager._align(tap, cursor, _item("a"), play, _buffer())  # type: ignore[arg-type]
    seek = _texts(_drain(queue))
    assert seek == [{"type": "stream/clear", "generation": first + 1, "previous": first}]

    play.corrected_elapsed_time = 90.0
    manager._align(tap, cursor, _item("a"), play, _buffer())  # type: ignore[arg-type]
    clear = _texts(_drain(queue))
    assert clear == [{"type": "stream/clear", "generation": first + 2, "previous": first + 1}]

    manager._end(tap)
    assert _texts(_drain(queue)) == [{"type": "stream/end", "generation": first + 2}]
    manager._end(tap)
    assert _drain(queue) == []


@pytest.mark.usefixtures("clock")
def test_track_change_starts_a_generation() -> None:
    """The next track in the queue is a new generation."""
    _mass, manager, tap, queue = _setup()
    play = SimpleNamespace(corrected_elapsed_time=0.0, playback_speed=1.0)
    cursor = manager._align(tap, None, _item("a"), play, _buffer())  # type: ignore[arg-type]
    manager._align(tap, cursor, _item("b"), play, _buffer())  # type: ignore[arg-type]
    kinds = [message["type"] for message in _texts(_drain(queue))]
    assert kinds == ["stream/start", "stream/clear"]


@pytest.mark.usefixtures("clock")
@pytest.mark.parametrize("rate", [44_100, 48_000])
def test_frames_are_timed_and_numbered(rate: int) -> None:
    """Each frame carries its generation, its sequence and the clock time it is audible."""
    _mass, manager, tap, _queue = _setup()
    tap.generation = 5
    cursor = TrackCursor(item_id="a", anchor_us=1_000_000, next_chunk=0)
    fmt = SimpleNamespace(
        sample_rate=rate, bit_depth=16, channels=2, content_type=SimpleNamespace(value="pcm")
    )
    for _ in range(3):
        manager._emit_chunk(tap, cursor, _one_second(rate), fmt)  # type: ignore[arg-type]
    frames = [unpack(frame) for _, frame in tap.pending]
    assert all(isinstance(frame, PcmFrame) for frame in frames)
    pcm = [frame for frame in frames if isinstance(frame, PcmFrame)]
    assert len(pcm) == 3 * SAMPLE_RATE // FRAME_SAMPLES
    assert [frame.sequence for frame in pcm] == list(range(len(pcm)))
    assert {frame.generation for frame in pcm} == {5}
    assert {frame.frames for frame in pcm} == {FRAME_SAMPLES}
    step = FRAME_SAMPLES / SAMPLE_RATE * 1_000_000
    for index, frame in enumerate(pcm):
        assert abs(frame.timestamp_us - (1_000_000 + index * step)) < 1_000
    assert cursor.next_chunk == 3


def test_release_and_snapshot(clock: list[int]) -> None:
    """Frames go out within the lead of audible, and a late viewer gets the recent ones."""
    _mass, manager, tap, queue = _setup()
    play = SimpleNamespace(corrected_elapsed_time=0.0, playback_speed=1.0)
    cursor = manager._align(tap, None, _item("a"), play, _buffer())  # type: ignore[arg-type]
    _drain(queue)
    fmt = SimpleNamespace(
        sample_rate=44_100, bit_depth=16, channels=2, content_type=SimpleNamespace(value="pcm")
    )
    for _ in range(10):
        manager._emit_chunk(tap, cursor, _one_second(44_100), fmt)  # type: ignore[arg-type]
    manager._release_due(tap)
    released = _drain(queue)
    assert released
    assert all(isinstance(item, bytes) for item in released)
    frames = [unpack(item) for item in released if isinstance(item, bytes)]
    latest = max(frame.timestamp_us for frame in frames if isinstance(frame, PcmFrame))
    assert latest <= clock[0] + tap_module.LEAD_SECONDS * 1_000_000
    assert tap.pending

    snapshot = tap.snapshot(clock[0])
    kinds = [loads(item)["type"] for item in snapshot if isinstance(item, str)]
    assert kinds[-1] == "stream/start"
    assert any(isinstance(item, bytes) for item in snapshot)


@pytest.mark.usefixtures("clock")
def test_status_and_metadata() -> None:
    """The tap says why it has no audio and passes track changes and palettes on."""
    mass, manager, tap, queue = _setup()
    assert manager._playing_source(tap) is None
    mass.queue.state = PlaybackState.PLAYING
    mass.queue.current_item = SimpleNamespace(
        queue_item_id="a", streamdetails=SimpleNamespace(buffer=None)
    )
    assert manager._playing_source(tap) is None
    mass.player.current_media = SimpleNamespace(
        title="Song",
        artist="Artist",
        album=None,
        album_artist=None,
        duration=None,
        media_type=None,
        queue_item_id="a",
        palette=SimpleNamespace(primary=(1, 2, 3)),
    )
    manager._sync_metadata(tap)
    manager._sync_metadata(tap)
    messages = _texts(_drain(queue))
    assert [m["state"] for m in messages if m["type"] == "status"] == ["idle", "external"]
    assert [m["track"]["title"] for m in messages if m["type"] == "track"] == ["Song"]
    palettes = [m["colors"] for m in messages if m["type"] == "palette"]
    assert len(palettes) == 1
    assert palettes[0]["primary"] == [1, 2, 3]


def test_queue_keeps_control_messages() -> None:
    """A full viewer queue drops audio before lifecycle messages."""
    queue = ViewerQueue(capacity=3)
    queue.push("start")
    queue.push(b"a")
    queue.push(b"b")
    queue.push("end")
    assert list(queue._items) == ["start", b"b", "end"]


def test_queue_keeps_artwork() -> None:
    """A full viewer queue drops audio before artwork."""
    queue = ViewerQueue(capacity=2)
    art = pack_artwork(1, "jpeg", b"\xff\xd8")
    queue.push(art)
    queue.push(b"\x01a")
    queue.push(b"\x01b")
    assert list(queue._items) == [art, b"\x01b"]


class ArtworkMass(FakeMass):
    """A fake Music Assistant that keeps background tasks and serves thumbnails."""

    def __init__(self, images: dict[str, bytes]) -> None:
        """Initialize with the thumbnails it can serve."""
        super().__init__()
        self.tasks: list[Coroutine[Any, Any, Any]] = []
        self.requests: list[tuple[str, dict[str, Any]]] = []

        async def get_thumbnail(path: str, **kwargs: Any) -> bytes:
            self.requests.append((path, kwargs))
            if path not in images:
                raise FileNotFoundError(path)
            return images[path]

        self.metadata = SimpleNamespace(get_thumbnail=get_thumbnail)

    def create_task(  # type: ignore[override]
        self, coro: Coroutine[Any, Any, Any], **_kwargs: Any
    ) -> SimpleNamespace:
        """Keep a task for the test to run."""
        self.tasks.append(coro)
        return SimpleNamespace(cancel=coro.close)


async def test_artwork_follows_the_image_url() -> None:
    """The tap sends the artwork as a JPEG once per image, replays it to late viewers and clears it."""
    mass = ArtworkMass({"http://art/1": b"\xff\xd8one", "http://art/2": b"\xff\xd8two"})
    manager = TapManager(mass, logging.getLogger("test"))  # type: ignore[arg-type]
    tap = tap_module.Tap("kitchen")
    queue = ViewerQueue()
    tap.queues.add(queue)

    async def sync(url: str | None) -> list[ArtworkFrame]:
        mass.player.current_media = SimpleNamespace(
            title="Song",
            artist="A",
            album=None,
            album_artist=None,
            duration=None,
            media_type=None,
            queue_item_id="a",
            palette=None,
            image_url=url,
        )
        manager._sync_metadata(tap)
        while mass.tasks:
            await mass.tasks.pop(0)
        frames = [unpack(item) for item in _drain(queue) if isinstance(item, bytes)]
        return [frame for frame in frames if isinstance(frame, ArtworkFrame)]

    first = await sync("http://art/1")
    assert [(f.image_format, f.data) for f in first] == [("jpeg", b"\xff\xd8one")]
    assert mass.requests == [
        ("http://art/1", {"provider": "builtin", "size": 512, "image_format": "jpeg"})
    ]
    assert await sync("http://art/1") == []
    assert unpack(next(i for i in tap.snapshot(0) if isinstance(i, bytes))) == first[0]
    second = await sync("http://art/2")
    assert second[0].artwork_id > first[0].artwork_id
    assert [(f.image_format, f.data) for f in await sync("http://art/missing")] == [(None, b"")]
    cleared = [unpack(item) for item in tap.snapshot(0) if isinstance(item, bytes)]
    assert [(f.image_format, f.data) for f in cleared if isinstance(f, ArtworkFrame)] == [
        (None, b"")
    ]
    assert await sync(None) == []


def test_beats_go_out_within_the_lead(clock: list[int]) -> None:
    """A long track's beats are released as they come within the lead, not all at once."""
    _mass, manager, tap, queue = _setup()
    play = SimpleNamespace(corrected_elapsed_time=0.0, playback_speed=1.0)
    cursor = manager._align(tap, None, _item("a"), play, _buffer())  # type: ignore[arg-type]
    _drain(queue)
    analysis = SimpleNamespace(beats=[i * 0.5 for i in range(2_000)], downbeats=[0.0])
    manager._fan_out_beats(tap, analysis, cursor.anchor_us, 1.0)  # type: ignore[arg-type]
    first = [
        f for i in _drain(queue) if isinstance(i, bytes) and isinstance(f := unpack(i), BeatFrame)
    ]
    assert first
    assert len(first) <= tap_module.LEAD_SECONDS * 2 + 1
    assert (
        max(beat.timestamp_us for beat in first) <= clock[0] + tap_module.LEAD_SECONDS * 1_000_000
    )
    clock[0] += 3_000_000
    manager._release_due(tap)
    later = [
        f for i in _drain(queue) if isinstance(i, bytes) and isinstance(f := unpack(i), BeatFrame)
    ]
    assert len(later) == 6
    assert min(beat.timestamp_us for beat in later) > max(beat.timestamp_us for beat in first)
    upcoming = [unpack(item) for item in tap.snapshot(clock[0]) if isinstance(item, bytes)]
    assert len([frame for frame in upcoming if not isinstance(frame, ArtworkFrame)]) == 10


@pytest.mark.usefixtures("clock")
async def test_reading_resamples_off_the_event_loop(monkeypatch: pytest.MonkeyPatch) -> None:
    """A chunk read from the buffer is converted in a worker thread, then framed for release."""
    _mass, manager, tap, _queue = _setup()
    fmt = SimpleNamespace(
        sample_rate=44_100, bit_depth=16, channels=2, content_type=SimpleNamespace(value="pcm")
    )

    async def read(_chunk: int) -> bytes:
        return _one_second(44_100)

    buffer = SimpleNamespace(first_buffered_chunk=0, pcm_format=fmt, read_chunk_for_analysis=read)
    play = SimpleNamespace(corrected_elapsed_time=0.0, playback_speed=1.0)
    monkeypatch.setattr(manager, "_playing_source", lambda _tap: (play, _item("a"), buffer))
    monkeypatch.setattr(manager, "_sync_metadata", lambda _tap: None)
    threads: list[object] = []
    to_thread = asyncio.to_thread

    async def counted(func: Any, /, *args: Any) -> Any:
        threads.append(func)
        return await to_thread(func, *args)

    monkeypatch.setattr(asyncio, "to_thread", counted)
    cursor = await manager._read_once(tap, None)
    assert cursor is not None
    assert cursor.next_chunk == 1
    assert threads == [tap_module._convert_chunk]
    assert len(tap.pending) == SAMPLE_RATE // FRAME_SAMPLES
