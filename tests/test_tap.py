"""
The tap against Music Assistant's visualizer data, without a server.

Most tests run the server's own VisualizerSource of the pinned release on a fake player and a
fake playback buffer, so the subscription, its backlog, its resets and its frames are those
the server makes. The rest hand the tap messages of a fake source, to pin down timing.
"""

import asyncio
import logging
import struct
import time
from collections.abc import Callable, Collection, Coroutine
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest
from music_assistant_models.enums import PlaybackState
from orjson import loads
from physualizer import tap as tap_module
from physualizer.protocol import (
    ARTWORK_KIND,
    ArtworkFrame,
    BeatFrame,
    FeatureFrame,
    WaveformFrame,
    pack_artwork,
    unpack,
)
from physualizer.tap import TapManager, ViewerQueue

from music_assistant.controllers.streams.visualizer import VisualizerSource
from music_assistant.controllers.streams.visualizer import features as upstream_features
from music_assistant.controllers.streams.visualizer.messages import (
    VisualizerColors,
    VisualizerFrame,
    VisualizerReset,
    VisualizerType,
)

PLAYER = "kitchen"


class ToneBuffer:
    """A playback buffer of a 440 Hz tone, one chunk per second, as the visualizer reads it."""

    first_readable_chunk = 0

    def __init__(self, rate: int = 44_100, *, live: bool = False) -> None:
        """Initialize the buffer."""
        self.pcm_format = SimpleNamespace(
            sample_rate=rate, bit_depth=16, channels=2, content_type=SimpleNamespace(value="pcm")
        )
        self.is_live_stream = live
        self.reader_start = 0

    async def read_chunk_for_analysis(self, chunk: int) -> bytes:
        """Return one second of the tone."""
        rate = self.pcm_format.sample_rate
        t = (np.arange(rate) + chunk * rate) / rate
        tone = (np.sin(2 * np.pi * 440 * t) * 16_000).astype("<i2")
        return np.stack([tone, tone], axis=1).tobytes()


class Queue:
    """A queue whose position runs with the clock while it plays."""

    playback_speed = 1.0

    def __init__(self, buffer: ToneBuffer, item_id: str = "q1") -> None:
        """Initialize a queue that plays from the start of an item."""
        self.state = PlaybackState.PLAYING
        self.started = time.monotonic()
        self.current_item = SimpleNamespace(
            queue_item_id=item_id,
            streamdetails=SimpleNamespace(
                buffer=buffer, item_id=item_id, provider="test", media_type="track", uri="x"
            ),
        )

    @property
    def corrected_elapsed_time(self) -> float:
        """Return how far into the item the player is."""
        return time.monotonic() - self.started

    def seek(self, seconds: float) -> None:
        """Move the player's position by some seconds."""
        self.started -= seconds


class FakeMass:
    """Just enough of Music Assistant for the server's visualizer data and a tap."""

    def __init__(self, beats: list[float] | None = None) -> None:
        """Initialize with a player that plays nothing."""
        self.queue: Queue | None = None
        self.player = SimpleNamespace(
            player_id=PLAYER,
            playback_state=PlaybackState.IDLE,
            current_media=SimpleNamespace(
                title="Tone",
                artist=None,
                album=None,
                album_artist=None,
                duration=None,
                media_type="track",
                queue_item_id="q1",
                palette=SimpleNamespace(primary=(1, 2, 3)),
            ),
        )
        self.player_queues = SimpleNamespace(get_active_queue=lambda _player_id: self.queue)
        self.players = SimpleNamespace(get_player=lambda _player_id: self.player)
        self.tasks: dict[str, asyncio.Task[Any]] = {}
        self.background: set[asyncio.Task[Any]] = set()
        analysis = SimpleNamespace(beats=beats, downbeats=beats[:1]) if beats else None

        async def get_audio_analysis(*_args: Any, **_kwargs: Any) -> Any:
            return analysis

        self.streams = SimpleNamespace(
            audio_analysis=SimpleNamespace(
                smart_fades_provider_available=analysis is not None,
                get_audio_analysis=get_audio_analysis,
            )
        )
        self.streams.visualizer = VisualizerSource(self, logging.getLogger("test"))  # type: ignore[arg-type]

    def play(self, buffer: ToneBuffer, item_id: str = "q1") -> Queue:
        """Have the player play a tone."""
        self.queue = Queue(buffer, item_id)
        self.player.playback_state = PlaybackState.PLAYING
        return self.queue

    def create_task(
        self, coro: Coroutine[Any, Any, Any], task_id: str | None = None, **kwargs: Any
    ) -> asyncio.Task[Any]:
        """Run a task on the loop, replacing one of the same id as the server does."""
        if task_id and kwargs.get("abort_existing") and (old := self.tasks.get(task_id)):
            old.cancel()
        task = asyncio.get_running_loop().create_task(coro)
        self.background.add(task)
        task.add_done_callback(self.background.discard)
        if task_id:
            self.tasks[task_id] = task
        return task

    async def close(self) -> None:
        """Cancel what still runs."""
        for task in list(self.background):
            task.cancel()
        await asyncio.gather(*self.background, return_exceptions=True)

    def subscribers(self) -> int:
        """Return how many subscriptions the visualizer data has for the player."""
        taps = self.streams.visualizer._taps
        return len(taps[PLAYER].subscribers) if PLAYER in taps else 0


@pytest.fixture
async def mass() -> Any:
    """Return a fake Music Assistant with the server's own visualizer data."""
    fake = FakeMass()
    yield fake
    await fake.close()


def _manager(mass: Any) -> TapManager:
    """Return a tap manager on a fake Music Assistant."""
    return TapManager(mass, logging.getLogger("test"))


def _drain(queue: ViewerQueue) -> list[bytes | str]:
    """Return everything queued so far."""
    items = list(queue._items)
    queue._items.clear()
    return items


def _texts(items: list[bytes | str]) -> list[dict[str, Any]]:
    """Return the decoded text messages among queued items."""
    return [loads(item) for item in items if isinstance(item, str)]


def _frames(items: list[bytes | str]) -> list[Any]:
    """Return the decoded binary frames among queued items."""
    return [unpack(item) for item in items if isinstance(item, bytes)]


def _waveforms(items: list[bytes | str]) -> list[WaveformFrame]:
    """Return the waveform frames among queued items."""
    return [frame for frame in _frames(items) if isinstance(frame, WaveformFrame)]


class Collected:
    """What a viewer queue has received so far."""

    def __init__(self, queue: ViewerQueue) -> None:
        """Initialize with nothing received."""
        self.queue = queue
        self.items: list[bytes | str] = []

    def take(self) -> list[bytes | str]:
        """Add what the queue holds now, and return everything received."""
        self.items += _drain(self.queue)
        return self.items


async def _until(check: Callable[[], bool], timeout: float = 5.0) -> None:
    """Wait for a condition."""
    deadline = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < deadline, "timed out"
        await asyncio.sleep(0.02)


async def _watch(
    manager: TapManager, features: frozenset[str] = frozenset()
) -> tuple[tap_module.Tap, ViewerQueue]:
    """Attach a viewer queue to the player's tap."""
    tap = await manager.acquire(PLAYER)
    queue = ViewerQueue(features=features)
    manager.attach(tap, queue)
    return tap, queue


@pytest.mark.parametrize(("rate", "sent"), [(44_100, 44_100), (48_000, 48_000), (96_000, 48_000)])
async def test_waveform_is_forwarded_at_its_own_rate(mass: FakeMass, rate: int, sent: int) -> None:
    """The waveform goes out mono u8 at the visualizer's rate, stamped with each window's end."""
    manager = _manager(mass)
    playing = mass.play(ToneBuffer(rate))
    tap, queue = await _watch(manager)
    seen = Collected(queue)
    await _until(lambda: len(_waveforms(seen.take())) >= 40)
    items = seen.items
    start = next(m for m in _texts(items) if m["type"] == "stream/start")
    assert start == {
        "type": "stream/start",
        "generation": tap.generation,
        "sample_rate": sent,
        "channels": 1,
        "sample_format": "u8",
        "frame_samples": 1024,
    }
    frames = _waveforms(items)
    assert {(f.sample_rate, f.channels, f.sample_format, f.frames) for f in frames} == {
        (sent, 1, "u8", 1024)
    }
    assert {f.generation for f in frames} == {tap.generation}
    ends = np.array([f.end_us for f in frames])
    assert np.allclose(np.diff(ends), 1024 / sent * 1_000_000, atol=2)
    assert abs(ends[0] - (playing.started * 1_000_000 + 1024 / sent * 1_000_000)) < 50_000
    audio = np.frombuffer(b"".join(f.samples for f in frames), dtype=np.uint8) - 128.0
    spectrum = np.abs(np.fft.rfft(audio * np.hanning(audio.size)))
    assert abs(np.fft.rfftfreq(audio.size, 1 / sent)[int(np.argmax(spectrum))] - 440) < 3
    assert any(
        m["type"] == "palette" and m["colors"]["primary"] == [1, 2, 3] for m in _texts(items)
    )
    await manager.close()


async def test_backlog_arrives_before_subscribe_returns(mass: FakeMass) -> None:
    """A tap that subscribes while something plays is streaming by the time acquire returns."""
    mass.play(ToneBuffer())
    other: list[Any] = []
    stop = mass.streams.visualizer.subscribe(PLAYER, {VisualizerType.WAVEFORM}, other.append)
    await _until(lambda: sum(isinstance(m, VisualizerFrame) for m in other) >= 10)
    manager = _manager(mass)
    tap = await manager.acquire(PLAYER)
    assert tap.streaming
    assert tap.sample_rate == 44_100
    assert tap.ring
    queue = ViewerQueue()
    manager.attach(tap, queue)
    items = _drain(queue)
    assert [m["type"] for m in _texts(items)][-1] == "stream/start"
    assert _waveforms(items)
    stop()
    await manager.close()


async def test_a_failing_frame_does_not_end_the_subscription(
    mass: FakeMass, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An error while relaying one frame is logged, and the tap stays subscribed."""
    manager = _manager(mass)
    mass.play(ToneBuffer())
    calls = [0]
    on_frame = manager._on_frame

    def flaky(*args: Any) -> None:
        calls[0] += 1
        if calls[0] == 3:
            raise RuntimeError
        on_frame(*args)

    monkeypatch.setattr(manager, "_on_frame", flaky)
    _tap, queue = await _watch(manager)
    await _until(lambda: calls[0] > 10)
    assert mass.subscribers() == 1
    seen = Collected(queue)
    await _until(lambda: len(_waveforms(seen.take())) > 10)
    await manager.close()


async def test_displays_share_one_subscription(mass: FakeMass) -> None:
    """Every display of a player shares one subscription, which ends with the last of them."""
    manager = _manager(mass)
    mass.play(ToneBuffer())
    tap, first = await _watch(manager)
    await _until(lambda: len(tap.ring) > 10)
    again, second = await _watch(manager)
    assert again is tap
    assert mass.subscribers() == 1
    joined = _drain(second)
    assert "stream/start" in [m["type"] for m in _texts(joined)]
    assert _waveforms(joined)
    _drain(first)
    await _until(
        lambda: bool(_waveforms(list(first._items))) and bool(_waveforms(list(second._items)))
    )
    manager.detach(tap, first)
    await asyncio.sleep(0.05)
    assert mass.subscribers() == 1
    manager.detach(tap, second)
    await _until(lambda: mass.subscribers() == 0)
    assert tap.unsubscribe is None


async def test_close_unsubscribes(mass: FakeMass) -> None:
    """Unloading the provider ends every subscription."""
    manager = _manager(mass)
    mass.play(ToneBuffer())
    await _watch(manager)
    assert mass.subscribers() == 1
    await manager.close()
    assert mass.subscribers() == 0


async def test_pause_and_resume(mass: FakeMass) -> None:
    """Pausing ends the stream, resuming starts a new generation."""
    manager = _manager(mass)
    queue_state = mass.play(ToneBuffer())
    tap, queue = await _watch(manager)
    await _until(lambda: tap.streaming)
    first = tap.generation
    queue_state.state = PlaybackState.PAUSED
    mass.player.playback_state = PlaybackState.PAUSED
    await _until(lambda: not tap.streaming)
    await _until(lambda: tap.state == "paused")
    texts = _texts(_drain(queue))
    assert {"type": "stream/end", "generation": first} in texts
    assert {"type": "status", "state": "paused"} in texts
    queue_state.state = PlaybackState.PLAYING
    mass.player.playback_state = PlaybackState.PLAYING
    await _until(lambda: tap.streaming)
    texts = _texts(_drain(queue))
    assert next(m for m in texts if m["type"] == "stream/start")["generation"] > first
    await manager.close()


async def test_seeks(mass: FakeMass) -> None:
    """A small jump of the reported position keeps the timeline, a real seek clears it."""
    manager = _manager(mass)
    queue_state = mass.play(ToneBuffer())
    tap, queue = await _watch(manager)
    await _until(lambda: len(tap.ring) > 10)
    first = tap.generation
    queue_state.seek(1.0)
    await asyncio.sleep(1.2)
    assert tap.generation == first
    _drain(queue)
    queue_state.seek(30.0)
    await _until(lambda: tap.generation != first)
    seen = Collected(queue)
    await _until(lambda: bool(_waveforms(seen.take())))
    items = seen.items
    clear = next(m for m in _texts(items) if m["type"] == "stream/clear")
    assert clear == {
        "type": "stream/clear",
        "generation": tap.generation,
        "previous": first,
        "sample_rate": 44_100,
    }
    assert {f.generation for f in _waveforms(items)} == {tap.generation}
    assert min(f.end_us for f in _waveforms(items)) > time.monotonic() * 1_000_000 - 1_500_000
    await manager.close()


async def test_radio_rejoin_starts_a_new_timeline(mass: FakeMass) -> None:
    """A player that joins a station's buffer again starts a new generation."""
    manager = _manager(mass)
    buffer = ToneBuffer(live=True)
    mass.play(buffer)
    tap, queue = await _watch(manager)
    await _until(lambda: len(tap.ring) > 10)
    first = tap.generation
    buffer.reader_start = 40
    await _until(lambda: tap.generation != first)
    assert any(m["type"] == "stream/clear" for m in _texts(_drain(queue)))
    await manager.close()


async def test_whole_track_beats_are_held_back() -> None:
    """A whole track of beats at once goes out within the lead, and never crowds out audio."""
    mass = FakeMass(beats=[i * 0.5 for i in range(5_000)])
    try:
        manager = _manager(mass)
        mass.play(ToneBuffer())
        tap = await manager.acquire(PLAYER)
        queue = ViewerQueue()
        manager.attach(tap, queue)
        await _until(
            lambda: len(tap.pending_beats) > 4_500 and bool(_waveforms(list(queue._items)))
        )
        assert len(tap.pending_beats) + len(tap.beats) > tap_module.VIEWER_QUEUE_ITEMS
        lead_us = time.monotonic_ns() // 1000 + tap_module.LEAD_SECONDS * 1_000_000
        beats = [f for f in _frames(list(queue._items)) if isinstance(f, BeatFrame)]
        assert 0 < len(beats) <= tap_module.LEAD_SECONDS * 2 + 2
        assert max(beat.timestamp_us for beat in beats) <= lead_us
        assert _waveforms(list(queue._items))
        await manager.close()
    finally:
        await mass.close()


async def test_control_viewer_takes_no_audio(mass: FakeMass) -> None:
    """A viewer that takes no audio gets the lifecycle and metadata, joining or not."""
    manager = _manager(mass)
    mass.play(ToneBuffer())
    tap, audio = await _watch(manager)
    await _until(lambda: len(_waveforms(list(audio._items))) >= 5)
    control = ViewerQueue(audio=False)
    manager.attach(tap, control)
    await asyncio.sleep(0.2)
    items = _drain(control)
    assert not [item for item in items if isinstance(item, bytes) and item[0] != ARTWORK_KIND]
    assert {"status", "track", "palette", "stream/start"} <= {m["type"] for m in _texts(items)}
    assert any(isinstance(item, bytes) and item[0] == ARTWORK_KIND for item in items)
    await manager.close()


async def test_optional_types_only_while_asked_for(mass: FakeMass) -> None:
    """Spectrum, loudness and peaks are subscribed to while a viewer asks, and go only to it."""
    manager = _manager(mass)
    mass.play(ToneBuffer())
    tap, plain = await _watch(manager)
    assert mass.subscribers() == 1
    _again, asking = await _watch(manager, frozenset({"spectrum", "loudness"}))
    assert mass.subscribers() == 2
    seen = Collected(asking)
    await _until(
        lambda: (
            {"spectrum", "loudness"}
            <= {f.kind for f in _frames(seen.take()) if isinstance(f, FeatureFrame)}
        ),
        timeout=15,
    )
    items = seen.items
    spectra = [f for f in _frames(items) if isinstance(f, FeatureFrame) and f.kind == "spectrum"]
    assert {len(f.values) for f in spectra} == {64}
    assert {f.generation for f in spectra} == {tap.generation}
    assert not [f for f in _frames(_drain(plain)) if isinstance(f, FeatureFrame)]
    manager.detach(tap, asking)
    assert mass.subscribers() == 1
    await manager.close()


async def test_optional_types_missing_on_the_server(
    mass: FakeMass, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A server that can not compute features offers none, and the tap never asks."""
    monkeypatch.setattr(upstream_features, "features_available", lambda: False)
    assert tap_module.offered_features(mass) == ()  # type: ignore[arg-type]
    manager = _manager(mass)
    mass.play(ToneBuffer())
    tap, _queue = await _watch(manager, frozenset({"spectrum"}))
    assert tap.features == frozenset()
    assert mass.subscribers() == 1
    await manager.close()


class FakeSource:
    """A visualizer source that hands the tap whatever a test sends."""

    def __init__(self) -> None:
        """Initialize without subscribers."""
        self.callbacks: list[Callable[[Any], None]] = []

    def subscribe(
        self, _player_id: str, _types: Collection[VisualizerType], callback: Callable[[Any], None]
    ) -> Callable[[], None]:
        """Keep a subscriber."""
        self.callbacks.append(callback)
        return lambda: self.callbacks.remove(callback)

    def send(self, message: Any) -> None:
        """Hand a message to every subscriber."""
        for callback in list(self.callbacks):
            callback(message)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """Freeze the tap's clock at a value the test can move."""
    now = [10_000_000]
    monkeypatch.setattr(tap_module, "server_now_us", lambda: now[0])
    return now


def _fake(source: Any | None = None) -> tuple[FakeMass, FakeSource, TapManager]:
    """Return a Music Assistant whose visualizer data a test sends by hand."""
    mass = object.__new__(FakeMass)
    mass.queue = None
    mass.player = SimpleNamespace(playback_state=PlaybackState.IDLE, current_media=None)
    mass.player_queues = SimpleNamespace(get_active_queue=lambda _player_id: mass.queue)
    mass.players = SimpleNamespace(get_player=lambda _player_id: mass.player)
    fake = FakeSource()
    mass.streams = SimpleNamespace(visualizer=fake if source is None else source)
    mass.create_task = lambda coro, **_kwargs: coro.close()  # type: ignore[method-assign]
    return mass, fake, _manager(mass)


def _attach(manager: TapManager, tap: tap_module.Tap) -> ViewerQueue:
    """Attach a viewer queue to a tap and drop its catch-up."""
    queue = ViewerQueue()
    manager.attach(tap, queue)
    _drain(queue)
    return queue


async def test_beats_go_out_within_the_lead(clock: list[int]) -> None:
    """Held beats are released as they come within the lead, and replayed to late viewers."""
    _mass, source, manager = _fake()
    tap = await manager.acquire(PLAYER)
    queue = _attach(manager, tap)
    source.send(VisualizerReset(playing=True, sample_rate=44_100))
    for i in range(2_000):
        flags = b"\x01" if i % 4 == 0 else b"\x00"
        source.send(VisualizerFrame(VisualizerType.BEAT, clock[0] + 100_000 + i * 500_000, flags))
    first = [f for f in _frames(_drain(queue)) if isinstance(f, BeatFrame)]
    assert len(first) == 10
    assert first[0].downbeat
    assert not first[1].downbeat
    clock[0] += 3_000_000
    manager._release_due(tap)
    later = [f for f in _frames(_drain(queue)) if isinstance(f, BeatFrame)]
    assert len(later) == 6
    assert min(beat.timestamp_us for beat in later) > max(beat.timestamp_us for beat in first)
    upcoming = [f for f in _frames(tap.snapshot(clock[0])) if isinstance(f, BeatFrame)]
    assert len(upcoming) == 10
    source.send(VisualizerFrame(VisualizerType.BEAT, first[-1].timestamp_us, b"\x00"))
    assert not _drain(queue)
    source.send(VisualizerReset(playing=True, sample_rate=44_100))
    assert tap.pending_beats == []


async def test_reset_colors_and_end(clock: list[int]) -> None:
    """Resets map to start, clear and end, and colors to the palette."""
    _mass, source, manager = _fake()
    tap = await manager.acquire(PLAYER)
    queue = _attach(manager, tap)
    source.send(VisualizerReset(playing=True, sample_rate=48_000))
    source.send(VisualizerFrame(VisualizerType.WAVEFORM, clock[0] + 21_333, bytes(range(256)) * 4))
    source.send(VisualizerColors({"primary": [9, 8, 7], "accent": None}))
    source.send(VisualizerReset(playing=True, sample_rate=44_100))
    source.send(VisualizerReset(playing=False, sample_rate=None))
    items = _drain(queue)
    texts = [m for m in _texts(items) if m["type"] != "status"]
    start, palette, clear, end = texts
    assert start["type"] == "stream/start"
    assert start["sample_rate"] == 48_000
    assert palette["colors"]["primary"] == [9, 8, 7]
    assert clear == {
        "type": "stream/clear",
        "generation": start["generation"] + 1,
        "previous": start["generation"],
        "sample_rate": 44_100,
    }
    assert end == {"type": "stream/end", "generation": clear["generation"]}
    [frame] = _waveforms(items)
    assert frame.end_us == clock[0] + 21_333
    assert frame.samples == bytes(range(256)) * 4
    source.send(VisualizerFrame(VisualizerType.WAVEFORM, clock[0] + 50_000, bytes(1024)))
    assert _drain(queue) == []


async def test_status_waits_before_blaming_the_source(clock: list[int]) -> None:
    """A player that plays without visualizer data is waited for, then explained."""
    mass, source, manager = _fake()
    tap = await manager.acquire(PLAYER)
    queue = _attach(manager, tap)
    manager._sync_state(tap)
    mass.player.playback_state = PlaybackState.PLAYING
    manager._sync_state(tap)
    clock[0] += 3_000_000
    manager._sync_state(tap)
    clock[0] += 1_000_000
    manager._sync_state(tap)
    mass.queue = SimpleNamespace(state=PlaybackState.PLAYING)  # type: ignore[assignment]
    manager._sync_state(tap)
    source.send(VisualizerReset(playing=True, sample_rate=44_100))
    manager._sync_state(tap)
    states = [m["state"] for m in _texts(_drain(queue)) if m["type"] == "status"]
    assert states == ["idle", "starting", "no_visualizer", "waiting_data", "playing"]


async def test_live_source_beside_an_idle_queue(clock: list[int]) -> None:
    """A speaker that plays a source of its own while its queue stays idle has no visualizer audio."""
    mass, _source, manager = _fake()
    mass.queue = SimpleNamespace(state=PlaybackState.IDLE)  # type: ignore[assignment]
    tap = await manager.acquire(PLAYER)
    queue = _attach(manager, tap)
    mass.player.playback_state = PlaybackState.PLAYING
    manager._sync_state(tap)
    assert tap.state == "starting"
    clock[0] += 4_000_000
    manager._sync_state(tap)
    states = [m["state"] for m in _texts(_drain(queue)) if m["type"] == "status"]
    assert states == ["no_visualizer"]


async def test_timeline_without_frames_is_waiting(clock: list[int]) -> None:
    """A new timeline that brings no waveform is reported as waiting once the grace is over."""
    _mass, source, manager = _fake()
    tap = await manager.acquire(PLAYER)
    queue = _attach(manager, tap)
    source.send(VisualizerReset(playing=True, sample_rate=44_100))
    clock[0] += 3_000_000
    manager._sync_state(tap)
    assert tap.state == "playing"
    clock[0] += 1_000_000
    manager._sync_state(tap)
    assert tap.state == "waiting_data"
    assert tap.streaming
    source.send(VisualizerFrame(VisualizerType.WAVEFORM, clock[0] + 23_220, bytes(1024)))
    states = [m["state"] for m in _texts(_drain(queue)) if m["type"] == "status"]
    assert states == ["playing", "waiting_data", "playing"]


async def test_stalled_stream_waits_by_end_timestamps(clock: list[int]) -> None:
    """A stream whose frames stop is waiting once its last window's end is past the grace."""
    _mass, source, manager = _fake()
    tap = await manager.acquire(PLAYER)
    queue = _attach(manager, tap)
    source.send(VisualizerReset(playing=True, sample_rate=44_100))
    window_us = round(1024 / 44_100 * 1_000_000)
    for i in range(1, 216):
        source.send(VisualizerFrame(VisualizerType.WAVEFORM, clock[0] + i * window_us, bytes(1024)))
    clock[0] += 8_000_000
    manager._sync_state(tap)
    assert tap.state == "playing"
    clock[0] += 1_000_000
    manager._sync_state(tap)
    assert tap.state == "waiting_data"
    source.send(VisualizerFrame(VisualizerType.WAVEFORM, clock[0] + window_us, bytes(1024)))
    assert tap.state == "playing"
    manager._sync_state(tap)
    states = [m["state"] for m in _texts(_drain(queue)) if m["type"] == "status"]
    assert states == ["playing", "waiting_data", "playing"]


async def test_server_without_visualizer_data() -> None:
    """A server without the visualizer data says so instead of reading audio some other way."""
    _mass, _source, manager = _fake(SimpleNamespace())
    tap = await manager.acquire(PLAYER)
    queue = ViewerQueue()
    manager.attach(tap, queue)
    assert {"type": "status", "state": "unsupported"} in _texts(_drain(queue))


async def test_status_and_metadata() -> None:
    """Track changes and artwork follow the player, as the visualizer data has neither."""
    mass, _source, manager = _fake()
    tap = await manager.acquire(PLAYER)
    queue = _attach(manager, tap)
    mass.player.current_media = SimpleNamespace(
        title="Song",
        artist="Artist",
        album=None,
        album_artist=None,
        duration=None,
        media_type=None,
        queue_item_id="a",
    )
    manager._sync_metadata(tap)
    manager._sync_metadata(tap)
    messages = _texts(_drain(queue))
    assert [m["track"]["title"] for m in messages if m["type"] == "track"] == ["Song"]


def test_feature_payloads_are_converted() -> None:
    """The visualizer data's big-endian spectrum becomes little-endian values on the wire."""
    data = struct.pack(">64H", *range(0, 64_000, 1_000))
    assert tap_module.feature_values("spectrum", data) == list(range(0, 64_000, 1_000))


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


class ArtworkMass:
    """A fake Music Assistant that keeps background tasks and serves thumbnails."""

    def __init__(self, images: dict[str, bytes]) -> None:
        """Initialize with the thumbnails it can serve."""
        self.player = SimpleNamespace(current_media=None)
        self.players = SimpleNamespace(get_player=lambda _player_id: self.player)
        self.tasks: list[Coroutine[Any, Any, Any]] = []
        self.requests: list[tuple[str, dict[str, Any]]] = []

        async def get_thumbnail(path: str, **kwargs: Any) -> bytes:
            self.requests.append((path, kwargs))
            if path not in images:
                raise FileNotFoundError(path)
            return images[path]

        self.metadata = SimpleNamespace(get_thumbnail=get_thumbnail)

    def create_task(self, coro: Coroutine[Any, Any, Any], **_kwargs: Any) -> SimpleNamespace:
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
