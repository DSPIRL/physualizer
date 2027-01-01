"""
Audio tap: Music Assistant's visualizer data for the relay, one shared subscription per player.

The tap subscribes to ``mass.streams.visualizer``, which follows what a player plays and hands
out its waveform, beats, spectrum, loudness, peaks and colors on the server clock, and turns
them into the relay's frames. It adds what the visualizer data does not carry: the track, its
artwork, and why nothing streams.
"""

from __future__ import annotations

import asyncio
import bisect
import dataclasses
import itertools
import struct
import time
from collections import deque
from typing import TYPE_CHECKING, Any

from music_assistant_models.enums import PlaybackState
from music_assistant_models.media_items import MediaItemPalette

from .protocol import (
    ARTWORK_KIND,
    FEATURE_EXTENSIONS,
    FEATURE_KINDS,
    FEATURE_NAMES,
    FRAME_SAMPLES,
    MAX_ARTWORK_BYTES,
    SAMPLE_FORMATS,
    U8,
    frame_timestamp,
    message,
    pack_artwork,
    pack_beat,
    pack_feature,
    pack_waveform,
)

if TYPE_CHECKING:
    import logging
    from collections.abc import Callable

    from music_assistant.controllers.streams.visualizer import VisualizerSource
    from music_assistant.controllers.streams.visualizer.messages import VisualizerMessage
    from music_assistant.mass import MusicAssistant

PALETTE_FIELDS = tuple(field.name for field in dataclasses.fields(MediaItemPalette))
LEAD_SECONDS = 5.0
IDLE_POLL_SECONDS = 0.5
WAITING_GRACE_SECONDS = 3.5
GRACE_US = int(WAITING_GRACE_SECONDS * 1_000_000)
RING_PAST_SECONDS = 1.0
VIEWER_QUEUE_ITEMS = 4096
ARTWORK_SIZE = 512
BASE_TYPES = ("waveform", "beat", "color")
UNSUPPORTED_STATE = "unsupported"
WAITING_STATE = "waiting_data"
NO_VISUALIZER_STATE = "no_visualizer"


def server_now_us() -> int:
    """Return the relay's monotonic clock in microseconds, the domain of every timestamp."""
    return time.monotonic_ns() // 1000


def visualizer_source(mass: MusicAssistant) -> VisualizerSource | None:
    """
    Return the server's source of visualizer data, or None on a server without one.

    :param mass: The Music Assistant instance.
    """
    source = getattr(getattr(mass, "streams", None), "visualizer", None)
    return source if callable(getattr(source, "subscribe", None)) else None


def offered_features(mass: MusicAssistant) -> tuple[str, ...]:
    """
    Return the optional visualizer types this server can compute.

    :param mass: The Music Assistant instance.
    """
    if visualizer_source(mass) is None:
        return ()
    try:
        from music_assistant.controllers.streams.visualizer.features import (  # noqa: PLC0415
            features_available,
        )
    except ImportError:
        return ()
    return FEATURE_EXTENSIONS if features_available() else ()


def palette_payload(palette: Any) -> dict[str, list[int] | None]:
    """
    Return the palette message fields, with every colour null when there is no palette.

    :param palette: The palette of the artwork now showing, as a model or the visualizer
        data's field mapping, if any.
    """
    fields = palette if isinstance(palette, dict) else {}
    return {
        name: list(value) if (value := fields.get(name, getattr(palette, name, None))) else None
        for name in PALETTE_FIELDS
    }


def track_payload(media: Any) -> dict[str, Any] | None:
    """
    Return the track message fields for a player's current media.

    :param media: The player's current media, if any.
    """
    if media is None:
        return None
    media_type = getattr(media, "media_type", None)
    return {
        "title": media.title,
        "artist": media.artist,
        "album": media.album,
        "album_artist": media.album_artist,
        "duration": media.duration,
        "media_type": getattr(media_type, "value", media_type),
        "queue_item_id": media.queue_item_id,
    }


def feature_values(kind: str, data: bytes) -> list[int] | None:
    """
    Return the values of a spectrum, loudness or peak payload of the visualizer data.

    :param kind: ``spectrum``, ``loudness`` or ``peak``.
    :param data: The payload, big-endian as the visualizer data carries it.
    """
    if kind == "peak":
        return list(data) if len(data) == 1 else None
    if not data or len(data) % 2 or (kind == "loudness" and len(data) != 2):
        return None
    return list(struct.unpack(f">{len(data) // 2}H", data))


class ViewerQueue:
    """
    Outbound queue of one viewer.

    Bounded so a stalled browser cannot stall the tap; when full, the oldest audio or beat frame
    is dropped first, so lifecycle messages and artwork are never lost.
    """

    def __init__(
        self,
        capacity: int = VIEWER_QUEUE_ITEMS,
        features: frozenset[str] = frozenset(),
        *,
        audio: bool = True,
    ) -> None:
        """
        Initialize the queue.

        :param capacity: Items held before eviction starts.
        :param features: The optional visualizer types this viewer asked for.
        :param audio: Whether the viewer takes the waveform and beats, or only the artwork.
        """
        self._items: deque[bytes | str] = deque()
        self._capacity = capacity
        self._wakeup = asyncio.Event()
        self.features = features
        self.audio = audio

    def __len__(self) -> int:
        """Return the number of queued items."""
        return len(self._items)

    def wants(self, frame: bytes) -> bool:
        """Return whether a binary frame is for this viewer."""
        if frame[0] == ARTWORK_KIND:
            return True
        if not self.audio:
            return False
        name = FEATURE_NAMES.get(frame[0])
        return name is None or name in self.features

    def push(self, item: bytes | str) -> None:
        """Enqueue an item, evicting the oldest audio or beat frame when full."""
        if len(self._items) >= self._capacity:
            for index, queued in enumerate(self._items):
                if isinstance(queued, bytes) and queued[0] != ARTWORK_KIND:
                    del self._items[index]
                    break
            else:
                self._items.popleft()
        self._items.append(item)
        self._wakeup.set()

    async def get(self) -> bytes | str:
        """Wait for and return the next item."""
        while not self._items:
            self._wakeup.clear()
            await self._wakeup.wait()
        return self._items.popleft()


class Tap:
    """One subscription to a player's visualizer data, shared by every viewer watching it."""

    def __init__(self, player_id: str) -> None:
        """
        Initialize the tap.

        :param player_id: The player whose visualizer data this tap follows.
        """
        self.player_id = player_id
        self.queues: set[ViewerQueue] = set()
        self.generation = 0
        self.sample_rate = 0
        self.streaming = False
        self.state = "starting"
        self.waiting_since_us: int | None = None
        self.fresh_until_us = 0
        self.beats: deque[tuple[int, bytes]] = deque()
        self.pending_beats: list[tuple[int, bytes]] = []
        self.ring: deque[bytes] = deque()
        self.feature_seen: dict[str, int] = {}
        self.palette: dict[str, list[int] | None] | None = None
        self.track: dict[str, Any] | None = None
        self.track_seen = False
        self.artwork_url: str | None = None
        self.artwork: bytes | None = None
        self.artwork_ids = itertools.count(1)
        self.artwork_task: asyncio.Task[None] | None = None
        self.task: asyncio.Task[None] | None = None
        self.unsubscribe: Callable[[], None] | None = None
        self.features: frozenset[str] = frozenset()
        self.unsubscribe_features: Callable[[], None] | None = None

    def fan_out(self, item: bytes | str) -> None:
        """Deliver an item to every attached viewer queue that wants it."""
        for queue in self.queues:
            if isinstance(item, str) or queue.wants(item):
                queue.push(item)

    def stream_start_message(self) -> str:
        """Return the stream/start message of the current generation."""
        return message(
            "stream/start",
            generation=self.generation,
            sample_rate=self.sample_rate,
            channels=1,
            sample_format=SAMPLE_FORMATS[U8],
            frame_samples=FRAME_SAMPLES,
        )

    def snapshot(self, now_us: int, queue: ViewerQueue | None = None) -> list[bytes | str]:
        """
        Return what a viewer attaching now needs to catch up with the tap.

        :param now_us: The server clock now.
        :param queue: The viewer's queue, whose optional types the frames are chosen by.
        """
        items: list[bytes | str] = [
            message("status", state=self.state),
            message("track", track=self.track),
            message("palette", colors=self.palette or palette_payload(None)),
            self.artwork if self.artwork is not None else pack_artwork(0, None),
        ]
        if self.streaming:
            items.append(self.stream_start_message())
            items.extend(frame for frame in self.ring if queue is None or queue.wants(frame))
            items.extend(
                frame
                for ts, frame in self.beats
                if ts > now_us and (queue is None or queue.wants(frame))
            )
        return items

    def discard_schedule(self) -> None:
        """Drop everything scheduled from a timeline that no longer applies."""
        self.ring.clear()
        self.beats.clear()
        self.pending_beats.clear()
        self.feature_seen.clear()


class TapManager:
    """Creates, shares and tears down the taps, one subscription to the visualizer data each."""

    def __init__(self, mass: MusicAssistant, logger: logging.Logger) -> None:
        """
        Initialize the tap manager.

        :param mass: The Music Assistant instance.
        :param logger: The provider's logger.
        """
        self.mass = mass
        self.logger = logger.getChild("tap")
        self._taps: dict[str, Tap] = {}
        self._lock = asyncio.Lock()
        self._generations = itertools.count(1)

    async def acquire(self, player_id: str) -> Tap:
        """
        Return the shared tap for a player, creating it on first use.

        :param player_id: The player whose visualizer data to follow.
        """
        async with self._lock:
            if (existing := self._taps.get(player_id)) is not None:
                return existing
            tap = Tap(player_id)
            self._taps[player_id] = tap
            self._subscribe(tap)
            tap.task = self.mass.create_task(self._run(tap))
            self.logger.info("Visualizer tap following %s", player_id)
            return tap

    def attach(self, tap: Tap, queue: ViewerQueue) -> None:
        """
        Start handing a tap's frames to a viewer's queue, after what it missed.

        :param tap: The tap.
        :param queue: The viewer's queue.
        """
        for item in tap.snapshot(server_now_us(), queue):
            queue.push(item)
        tap.queues.add(queue)
        self.update_features(tap)

    def detach(self, tap: Tap, queue: ViewerQueue) -> None:
        """
        Stop handing a tap's frames to a viewer's queue, and let the tap go once idle.

        :param tap: The tap.
        :param queue: The viewer's queue.
        """
        tap.queues.discard(queue)
        self.update_features(tap)
        self.schedule_release(tap.player_id)

    def update_features(self, tap: Tap) -> None:
        """Subscribe to the optional types exactly while some viewer of the tap asks for them."""
        wanted = frozenset().union(*(queue.features for queue in tap.queues))
        wanted &= frozenset(offered_features(self.mass))
        if wanted == tap.features:
            return
        if tap.unsubscribe_features is not None:
            tap.unsubscribe_features()
            tap.unsubscribe_features = None
        tap.features = wanted
        source = visualizer_source(self.mass)
        if wanted and source is not None and tap.unsubscribe is not None:
            tap.unsubscribe_features = self._safe_subscribe(
                source, tap, wanted, lambda item: self._on_feature(tap, item)
            )

    def schedule_release(self, player_id: str) -> None:
        """
        Tear down a player's tap once its last viewer has gone.

        :param player_id: The player whose tap may now be idle.
        """
        self.mass.create_task(
            self._release(player_id),
            task_id=f"physualizer_release_{player_id}",
            abort_existing=True,
        )

    async def close(self) -> None:
        """Tear down every live tap."""
        async with self._lock:
            for tap in self._taps.values():
                self._stop(tap)
            self._taps.clear()

    async def _release(self, player_id: str) -> None:
        """Stop and forget a tap that has no viewers."""
        async with self._lock:
            tap = self._taps.get(player_id)
            if tap is None or tap.queues:
                return
            self._taps.pop(player_id, None)
            self._stop(tap)
            self.logger.info("Visualizer tap for %s removed (viewers gone)", player_id)

    def _subscribe(self, tap: Tap) -> None:
        """Subscribe a new tap to its player's visualizer data, or say the server has none."""
        source = visualizer_source(self.mass)
        if source is None:
            tap.state = UNSUPPORTED_STATE
            self.logger.warning("This Music Assistant server offers no visualizer data")
            return
        tap.unsubscribe = self._safe_subscribe(
            source, tap, frozenset(BASE_TYPES), lambda item: self._on_message(tap, item)
        )

    def _safe_subscribe(
        self,
        source: VisualizerSource,
        tap: Tap,
        types: frozenset[str],
        callback: Callable[[VisualizerMessage], None],
    ) -> Callable[[], None] | None:
        """Subscribe to a player's visualizer data, or return None when the server refuses."""
        from music_assistant.controllers.streams.visualizer.messages import (  # noqa: PLC0415
            VisualizerType,
        )

        try:
            return source.subscribe(
                tap.player_id, {VisualizerType(name) for name in types}, callback
            )
        except Exception as err:  # noqa: BLE001
            self.logger.warning(
                "Could not follow the visualizer data of %s: %r", tap.player_id, err
            )
            return None

    def _stop(self, tap: Tap) -> None:
        """Unsubscribe a tap and cancel its background work."""
        for unsubscribe in (tap.unsubscribe_features, tap.unsubscribe):
            if unsubscribe is not None:
                try:
                    unsubscribe()
                except Exception as err:  # noqa: BLE001
                    self.logger.debug("Unsubscribing %s failed: %r", tap.player_id, err)
        tap.unsubscribe = None
        tap.unsubscribe_features = None
        tap.features = frozenset()
        for task in (tap.task, tap.artwork_task):
            if task is not None:
                task.cancel()
        tap.task = None
        tap.artwork_task = None

    async def _run(self, tap: Tap) -> None:
        """Follow a tap's player for track, artwork, status and beats due, while the tap lives."""
        while True:
            try:
                self._poll(tap)
            except Exception as err:  # noqa: BLE001
                self.logger.debug("Tap for %s could not poll: %r", tap.player_id, err)
            await asyncio.sleep(IDLE_POLL_SECONDS)

    def _poll(self, tap: Tap) -> None:
        """Bring a tap's metadata, status and released beats up to date."""
        self._sync_metadata(tap)
        self._sync_state(tap)
        self._release_due(tap)

    def _on_message(self, tap: Tap, item: Any) -> None:
        """Take one message of the visualizer data; never raises, as that unsubscribes."""
        try:
            if hasattr(item, "playing"):
                self._on_reset(tap, bool(item.playing), getattr(item, "sample_rate", None))
            elif hasattr(item, "palette"):
                self._set_palette(tap, palette_payload(item.palette))
            else:
                self._on_frame(tap, str(item.type), int(item.timestamp_us), bytes(item.data))
        except Exception:
            self.logger.exception("Visualizer data of %s could not be relayed", tap.player_id)

    def _on_feature(self, tap: Tap, item: Any) -> None:
        """Take one message of the optional types' subscription; never raises."""
        try:
            kind = str(getattr(item, "type", ""))
            if kind not in FEATURE_KINDS or not tap.streaming:
                return
            timestamp_us = int(item.timestamp_us)
            if timestamp_us <= tap.feature_seen.get(kind, -1):
                return
            self._on_frame(tap, kind, timestamp_us, bytes(item.data))
        except Exception:
            self.logger.exception("Visualizer features of %s could not be relayed", tap.player_id)

    def _on_reset(self, tap: Tap, playing: bool, sample_rate: int | None) -> None:  # noqa: FBT001
        """Start a new generation for a new timeline, or end the stream when nothing plays."""
        if not playing or not sample_rate:
            self._end(tap)
            return
        previous = tap.generation if tap.streaming else None
        tap.discard_schedule()
        tap.generation = next(self._generations)
        tap.sample_rate = int(sample_rate)
        tap.streaming = True
        tap.fresh_until_us = server_now_us() + GRACE_US
        if previous is None:
            tap.fan_out(tap.stream_start_message())
        else:
            tap.fan_out(
                message(
                    "stream/clear",
                    generation=tap.generation,
                    previous=previous,
                    sample_rate=tap.sample_rate,
                )
            )
        self._set_state(tap, "playing")

    def _on_frame(self, tap: Tap, kind: str, timestamp_us: int, data: bytes) -> None:
        """Turn one frame of the visualizer data into the relay's and hand it out."""
        if not tap.streaming:
            return
        if kind == "beat":
            self._hold_beat(tap, timestamp_us, downbeat=bool(data[:1] and data[0] & 1))
            return
        if kind == "waveform":
            frame = pack_waveform(tap.generation, timestamp_us, tap.sample_rate, data)
            tap.fresh_until_us = max(tap.fresh_until_us, timestamp_us + GRACE_US)
            if tap.state == WAITING_STATE:
                self._set_state(tap, "playing")
        elif kind in FEATURE_KINDS:
            values = feature_values(kind, data)
            if values is None:
                return
            tap.feature_seen[kind] = max(timestamp_us, tap.feature_seen.get(kind, -1))
            frame = pack_feature(kind, tap.generation, timestamp_us, values)
        else:
            return
        tap.ring.append(frame)
        tap.fan_out(frame)
        self._release_due(tap)

    def _hold_beat(self, tap: Tap, timestamp_us: int, *, downbeat: bool) -> None:
        """Keep a beat until it is within the lead of audible, however many come at once."""
        if timestamp_us <= server_now_us():
            return
        if any(ts == timestamp_us for ts, _ in tap.beats):
            return
        index = bisect.bisect_left(tap.pending_beats, timestamp_us, key=lambda beat: beat[0])
        if index < len(tap.pending_beats) and tap.pending_beats[index][0] == timestamp_us:
            return
        frame = pack_beat(tap.generation, timestamp_us, downbeat=downbeat)
        tap.pending_beats.insert(index, (timestamp_us, frame))
        self._release_due(tap)

    def _release_due(self, tap: Tap) -> None:
        """Fan out the held beats that are within the lead of audible, and trim the past."""
        now_us = server_now_us()
        threshold_us = now_us + int(LEAD_SECONDS * 1_000_000)
        due = bisect.bisect_right(tap.pending_beats, threshold_us, key=lambda beat: beat[0])
        for beat in tap.pending_beats[:due]:
            tap.beats.append(beat)
            tap.fan_out(beat[1])
        del tap.pending_beats[:due]
        while tap.beats and tap.beats[0][0] <= now_us:
            tap.beats.popleft()
        oldest_us = now_us - int(RING_PAST_SECONDS * 1_000_000)
        while tap.ring and frame_timestamp(tap.ring[0]) < oldest_us:
            tap.ring.popleft()

    def _end(self, tap: Tap) -> None:
        """End the tap's current stream."""
        tap.discard_schedule()
        if tap.streaming:
            tap.streaming = False
            tap.fan_out(message("stream/end", generation=tap.generation))

    def _set_state(self, tap: Tap, state: str) -> None:
        """Record and announce why a tap is or is not streaming."""
        if state == tap.state:
            return
        tap.state = state
        self.logger.debug("Tap for %s: %s", tap.player_id, state)
        tap.fan_out(message("status", state=state))

    def _sync_state(self, tap: Tap) -> None:
        """Work out why a tap does not stream, waiting a while before blaming the source."""
        if tap.unsubscribe is None:
            self._set_state(tap, UNSUPPORTED_STATE)
            return
        if tap.streaming:
            tap.waiting_since_us = None
            fresh = server_now_us() <= tap.fresh_until_us
            self._set_state(tap, "playing" if fresh else WAITING_STATE)
            return
        queue = self.mass.player_queues.get_active_queue(tap.player_id)
        player = self.mass.players.get_player(tap.player_id)
        queue_state = getattr(queue, "state", None)
        player_state = getattr(player, "playback_state", None)
        if PlaybackState.PLAYING not in (queue_state, player_state):
            tap.waiting_since_us = None
            paused = PlaybackState.PAUSED in (queue_state, player_state)
            self._set_state(tap, "paused" if paused else "idle")
            return
        now_us = server_now_us()
        if tap.waiting_since_us is None:
            tap.waiting_since_us = now_us
        if now_us - tap.waiting_since_us < GRACE_US:
            self._set_state(tap, "starting")
        elif queue_state != PlaybackState.PLAYING:
            self._set_state(tap, NO_VISUALIZER_STATE)
        else:
            self._set_state(tap, WAITING_STATE)

    def _set_palette(self, tap: Tap, palette: dict[str, list[int] | None]) -> None:
        """Fan out the palette of the artwork whenever it changes."""
        if palette != tap.palette:
            tap.palette = palette
            tap.fan_out(message("palette", colors=palette))

    def _sync_metadata(self, tap: Tap) -> None:
        """Fan out the track metadata and artwork whenever they change."""
        player = self.mass.players.get_player(tap.player_id)
        media = player.current_media if player is not None else None
        track = track_payload(media)
        if not tap.track_seen or track != tap.track:
            tap.track = track
            tap.track_seen = True
            tap.fan_out(message("track", track=track))
        url = getattr(media, "image_url", None) or None
        if url != tap.artwork_url:
            tap.artwork_url = url
            if tap.artwork_task is not None:
                tap.artwork_task.cancel()
            tap.artwork_task = self.mass.create_task(self._send_artwork(tap, url))

    async def _send_artwork(self, tap: Tap, url: str | None) -> None:
        """Fetch a tap's artwork as a small JPEG and fan it out, or clear it."""
        data: bytes | None = None
        if url is not None:
            try:
                thumbnail = await self.mass.metadata.get_thumbnail(
                    url, provider="builtin", size=ARTWORK_SIZE, image_format="jpeg"
                )
            except Exception as err:  # noqa: BLE001
                self.logger.debug("No artwork for %s: %r", tap.player_id, err)
            else:
                if isinstance(thumbnail, bytes) and 0 < len(thumbnail) <= MAX_ARTWORK_BYTES:
                    data = thumbnail
        if tap.artwork_url != url or (data is None and tap.artwork is None):
            return
        artwork_id = next(tap.artwork_ids)
        frame = pack_artwork(artwork_id, "jpeg", data) if data else pack_artwork(artwork_id, None)
        tap.artwork = frame if data else None
        tap.fan_out(frame)
