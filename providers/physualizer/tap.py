"""
Audio tap: PCM frames for the relay, read passively from Music Assistant's playback buffers.

Modelled on the MilkDrop visualizer's tap and the ma_eq_bars community provider: the tap reads
the decoded PCM the streams controller already buffers for the item a player is playing,
without taking audio away from playback, and anchors the track's media time to the server
clock from the queue's reported position.
"""

from __future__ import annotations

import asyncio
import dataclasses
import itertools
import time
from collections import deque
from typing import TYPE_CHECKING, Any, cast

import numpy as np
from music_assistant_models.enums import PlaybackState
from music_assistant_models.media_items import MediaItemPalette

from music_assistant.controllers.streams.audio_analysis import SMART_FADES_ANALYSIS_DOMAIN
from music_assistant.controllers.streams.audio_buffer import AudioBufferDiscarded, AudioBufferEOF

from .pcm import Resampler, pcm_to_stereo, to_int16
from .protocol import (
    ARTWORK_KIND,
    CHANNELS,
    FRAME_SAMPLES,
    MAX_ARTWORK_BYTES,
    SAMPLE_RATE,
    frame_timestamp,
    message,
    pack_artwork,
    pack_beat,
    pack_pcm,
)

if TYPE_CHECKING:
    import logging

    from music_assistant_models.media_items import AudioFormat
    from music_assistant_models.player_queue import PlayerQueue
    from music_assistant_models.queue_item import QueueItem

    from music_assistant.controllers.streams.audio_buffer import AudioBuffer
    from music_assistant.mass import MusicAssistant
    from music_assistant.models.audio_analysis import AudioAnalysisData

PALETTE_FIELDS = tuple(field.name for field in dataclasses.fields(MediaItemPalette))
LEAD_SECONDS = 5.0
RESYNC_THRESHOLD_SECONDS = 1.0
RESYNC_JUMP_SECONDS = 3.0
RESYNC_CONFIRM_US = 500_000
IDLE_POLL_SECONDS = 0.5
READ_WAIT_SECONDS = 3.0
BEAT_RETRY_SECONDS = 3.0
BEAT_RETRY_ATTEMPTS = 30
RING_PAST_SECONDS = 1.0
PENDING_SECONDS = 60.0
VIEWER_QUEUE_ITEMS = 1024
ARTWORK_SIZE = 512
FRAME_SECONDS = FRAME_SAMPLES / SAMPLE_RATE
PENDING_FRAMES = int(PENDING_SECONDS / FRAME_SECONDS)


def server_now_us() -> int:
    """Return the relay's monotonic clock in microseconds, the domain of every timestamp."""
    return time.monotonic_ns() // 1000


def palette_payload(palette: MediaItemPalette | None) -> dict[str, list[int] | None]:
    """
    Return the palette message fields, with every colour null when there is no palette.

    :param palette: The palette of the artwork now showing, if any.
    """
    return {
        name: list(value) if (value := getattr(palette, name, None)) else None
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


class ViewerQueue:
    """
    Outbound queue of one viewer.

    Bounded so a stalled browser cannot stall the tap; when full, the oldest audio or beat frame
    is dropped first, so lifecycle messages and artwork are never lost.
    """

    def __init__(self, capacity: int = VIEWER_QUEUE_ITEMS) -> None:
        """
        Initialize the queue.

        :param capacity: Items held before eviction starts.
        """
        self._items: deque[bytes | str] = deque()
        self._capacity = capacity
        self._wakeup = asyncio.Event()

    def __len__(self) -> int:
        """Return the number of queued items."""
        return len(self._items)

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


@dataclasses.dataclass
class TrackCursor:
    """Where a tap has read to in the current track, and how its media time maps to the clock."""

    item_id: str
    anchor_us: int
    next_chunk: int
    speed: float = 1.0
    resampler: Resampler | None = None
    input_media: float = 0.0
    output_media: float = 0.0
    drift_since_us: int | None = None
    carry: np.ndarray = dataclasses.field(
        default_factory=lambda: np.zeros((0, CHANNELS), dtype=np.float32)
    )

    def playhead(self) -> float:
        """Return where the anchor says the audible playhead is now, in media seconds."""
        return (server_now_us() - self.anchor_us) / 1_000_000 * self.speed

    def media_to_clock_us(self, media_seconds: float) -> int:
        """Return the clock time at which a media position becomes audible."""
        return self.anchor_us + int(media_seconds / self.speed * 1_000_000)


def _convert_chunk(cursor: TrackCursor, pcm: bytes, pcm_format: AudioFormat) -> np.ndarray:
    """Return one buffer chunk as stereo at the relay rate, advancing the cursor past it."""
    chunk_media = float(cursor.next_chunk)
    if cursor.resampler is None or abs(cursor.input_media - chunk_media) > 0.001:
        cursor.resampler = Resampler(pcm_format.sample_rate)
        cursor.carry = np.zeros((0, CHANNELS), dtype=np.float32)
        cursor.output_media = chunk_media
    stereo = pcm_to_stereo(pcm, pcm_format)
    cursor.input_media = chunk_media + stereo.shape[0] / pcm_format.sample_rate
    cursor.next_chunk += 1
    return cursor.resampler.process(stereo)


class Tap:
    """One reader of a player's audio, shared by every viewer watching that player."""

    def __init__(self, player_id: str) -> None:
        """
        Initialize the tap.

        :param player_id: The player whose audio this tap follows.
        """
        self.player_id = player_id
        self.queues: set[ViewerQueue] = set()
        self.generation = 0
        self.sequence = 0
        self.streaming = False
        self.state = "starting"
        self.beats: deque[tuple[int, bytes]] = deque()
        self.pending_beats: deque[tuple[int, bytes]] = deque()
        self.pending: deque[tuple[int, bytes]] = deque()
        self.ring: deque[bytes] = deque()
        self.palette: dict[str, list[int] | None] | None = None
        self.track: dict[str, Any] | None = None
        self.track_seen = False
        self.artwork_url: str | None = None
        self.artwork: bytes | None = None
        self.artwork_ids = itertools.count(1)
        self.artwork_task: asyncio.Task[None] | None = None
        self.beats_analysis: tuple[str, AudioAnalysisData] | None = None
        self.task: asyncio.Task[None] | None = None
        self.beats_task: asyncio.Task[None] | None = None

    def fan_out(self, item: bytes | str) -> None:
        """Deliver an item to every attached viewer queue."""
        for queue in self.queues:
            queue.push(item)

    def stream_start_message(self) -> str:
        """Return the stream/start message of the current generation."""
        return message(
            "stream/start",
            generation=self.generation,
            sample_rate=SAMPLE_RATE,
            channels=CHANNELS,
            frame_samples=FRAME_SAMPLES,
        )

    def snapshot(self, now_us: int) -> list[bytes | str]:
        """
        Return what a viewer attaching now needs to catch up with the tap.

        :param now_us: The server clock now.
        """
        items: list[bytes | str] = [
            message("status", state=self.state),
            message("track", track=self.track),
            message("palette", colors=self.palette or palette_payload(None)),
            self.artwork if self.artwork is not None else pack_artwork(0, None),
        ]
        if self.streaming:
            items.append(self.stream_start_message())
            items.extend(self.ring)
            items.extend(frame for ts, frame in self.beats if ts > now_us)
        return items

    def discard_schedule(self) -> None:
        """Drop everything scheduled from a timeline that no longer applies."""
        if self.beats_task is not None:
            self.beats_task.cancel()
            self.beats_task = None
        self.ring.clear()
        self.beats.clear()
        self.pending_beats.clear()
        self.pending.clear()


class TapManager:
    """Creates, shares and tears down the audio taps."""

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

        :param player_id: The player whose audio to follow.
        """
        async with self._lock:
            if (existing := self._taps.get(player_id)) is not None:
                return existing
            tap = Tap(player_id)
            self._taps[player_id] = tap
            tap.task = self.mass.create_task(self._run(tap))
            self.logger.info("Audio tap following %s", player_id)
            return tap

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
            self.logger.info("Audio tap for %s removed (viewers gone)", player_id)

    def _stop(self, tap: Tap) -> None:
        """Cancel a tap's reader and its beat lookup."""
        for task in (tap.task, tap.beats_task, tap.artwork_task):
            if task is not None:
                task.cancel()
        tap.task = None
        tap.beats_task = None
        tap.artwork_task = None

    async def _run(self, tap: Tap) -> None:
        """Read the player's audio for as long as the tap lives."""
        cursor: TrackCursor | None = None
        while True:
            try:
                cursor = await self._read_once(tap, cursor)
            except asyncio.CancelledError:
                raise
            except Exception as err:  # noqa: BLE001
                self.logger.debug("Tap for %s could not read: %r", tap.player_id, err)
                if cursor is not None:
                    self._end(tap)
                cursor = None
                await asyncio.sleep(IDLE_POLL_SECONDS)

    async def _read_once(self, tap: Tap, cursor: TrackCursor | None) -> TrackCursor | None:
        """
        Advance a tap by at most one buffer chunk.

        :param tap: The tap being fed.
        :param cursor: The cursor from the previous pass, if it still has one.
        :return: The cursor to carry into the next pass, or None to start over.
        """
        self._sync_metadata(tap)
        source = self._playing_source(tap)
        if source is None:
            if cursor is not None:
                self._end(tap)
            await asyncio.sleep(IDLE_POLL_SECONDS)
            return None
        queue, item, buffer = source
        cursor = self._align(tap, cursor, item, queue, buffer)
        self._release_due(tap)
        if len(tap.pending) >= PENDING_FRAMES:
            await asyncio.sleep(IDLE_POLL_SECONDS)
            return cursor
        try:
            pcm = await asyncio.wait_for(
                buffer.read_chunk_for_analysis(cursor.next_chunk), READ_WAIT_SECONDS
            )
        except TimeoutError, AudioBufferEOF, AudioBufferDiscarded:
            await asyncio.sleep(IDLE_POLL_SECONDS)
            return cursor
        resampled = await asyncio.to_thread(_convert_chunk, cursor, pcm, buffer.pcm_format)
        self._frame_chunk(tap, cursor, resampled)
        await asyncio.sleep(0)
        return cursor

    def _set_state(self, tap: Tap, state: str) -> None:
        """Record and announce why a tap is or is not producing audio."""
        if state == tap.state:
            return
        tap.state = state
        self.logger.debug("Tap for %s: %s", tap.player_id, state)
        tap.fan_out(message("status", state=state))

    def _playing_source(self, tap: Tap) -> tuple[PlayerQueue, QueueItem, AudioBuffer] | None:
        """Return the queue, item and PCM buffer of what a tap's player is playing right now."""
        queue = self.mass.player_queues.get_active_queue(tap.player_id)
        if queue is None:
            self._set_state(tap, "no_queue")
            return None
        if queue.state != PlaybackState.PLAYING:
            self._set_state(tap, "paused" if queue.state == PlaybackState.PAUSED else "idle")
            return None
        item = queue.current_item
        if item is None or item.streamdetails is None:
            self._set_state(tap, "no_item")
            return None
        buffer = cast("AudioBuffer | None", item.streamdetails.buffer)
        if buffer is None:
            self._set_state(tap, "external")
            return None
        self._set_state(tap, "playing")
        return queue, item, buffer

    def _new_generation(self, tap: Tap) -> None:
        """Move a tap onto a fresh stream generation."""
        tap.generation = next(self._generations)
        tap.sequence = 0

    def _end(self, tap: Tap) -> None:
        """End the tap's current stream."""
        tap.discard_schedule()
        if tap.streaming:
            tap.streaming = False
            tap.fan_out(message("stream/end", generation=tap.generation))

    def _align(
        self,
        tap: Tap,
        cursor: TrackCursor | None,
        item: QueueItem,
        queue: PlayerQueue,
        buffer: AudioBuffer,
    ) -> TrackCursor:
        """
        Return a cursor whose timeline still matches what the player is playing.

        A new track, a seek, a resume or a speed change starts a new generation.

        :param tap: The tap being fed.
        :param cursor: The cursor in use, if the tap already has one.
        :param item: The queue item now playing.
        :param queue: The queue playing it.
        :param buffer: The item's PCM buffer.
        """
        playhead = float(queue.corrected_elapsed_time or 0.0)
        speed = float(queue.playback_speed or 1.0)
        oldest = buffer.first_buffered_chunk
        if (
            cursor is not None
            and cursor.item_id == item.queue_item_id
            and cursor.speed == speed
            and not self._drifted(cursor, playhead, speed)
        ):
            cursor.next_chunk = max(cursor.next_chunk, oldest)
            return cursor
        start_chunk = max(int(max(0.0, playhead)), oldest)
        cursor = TrackCursor(
            item_id=item.queue_item_id,
            anchor_us=server_now_us() - int(playhead / speed * 1_000_000),
            next_chunk=start_chunk,
            speed=speed,
            input_media=float(start_chunk),
            output_media=float(start_chunk),
        )
        previous = tap.generation if tap.streaming else None
        tap.discard_schedule()
        self._new_generation(tap)
        if previous is None:
            tap.fan_out(tap.stream_start_message())
        else:
            tap.fan_out(message("stream/clear", generation=tap.generation, previous=previous))
        tap.streaming = True
        self._schedule_beats(tap, item, cursor.anchor_us, speed)
        return cursor

    @staticmethod
    def _drifted(cursor: TrackCursor, playhead: float, speed: float) -> bool:
        """Return whether the player has moved away from the cursor for long enough to resync."""
        offset = abs(cursor.playhead() - playhead)
        if offset <= RESYNC_THRESHOLD_SECONDS * speed:
            cursor.drift_since_us = None
            return False
        if offset > RESYNC_JUMP_SECONDS * speed:
            return True
        now_us = server_now_us()
        if cursor.drift_since_us is None:
            cursor.drift_since_us = now_us
        return now_us - cursor.drift_since_us >= RESYNC_CONFIRM_US

    def _release_due(self, tap: Tap) -> None:
        """Fan out pending frames that are within the lead of audible, and trim the ring."""
        now_us = server_now_us()
        threshold_us = now_us + int(LEAD_SECONDS * 1_000_000)
        while tap.pending and tap.pending[0][0] <= threshold_us:
            _, frame = tap.pending.popleft()
            tap.ring.append(frame)
            tap.fan_out(frame)
        while tap.pending_beats and tap.pending_beats[0][0] <= threshold_us:
            beat = tap.pending_beats.popleft()
            tap.beats.append(beat)
            tap.fan_out(beat[1])
        while tap.beats and tap.beats[0][0] <= now_us:
            tap.beats.popleft()
        oldest_us = now_us - int(RING_PAST_SECONDS * 1_000_000)
        while tap.ring and frame_timestamp(tap.ring[0]) < oldest_us:
            tap.ring.popleft()

    def _emit_chunk(
        self, tap: Tap, cursor: TrackCursor, pcm: bytes, pcm_format: AudioFormat
    ) -> None:
        """Resample one buffer chunk and hold its PCM frames for release."""
        self._frame_chunk(tap, cursor, _convert_chunk(cursor, pcm, pcm_format))

    def _frame_chunk(self, tap: Tap, cursor: TrackCursor, resampled: np.ndarray) -> None:
        """Cut a resampled chunk into PCM frames and hold them for release."""
        data = np.concatenate([cursor.carry, resampled]) if cursor.carry.size else resampled
        delay = cursor.resampler.delay_seconds if cursor.resampler is not None else 0.0
        offset = 0
        while data.shape[0] - offset >= FRAME_SAMPLES:
            window = data[offset : offset + FRAME_SAMPLES]
            offset += FRAME_SAMPLES
            timestamp_us = cursor.media_to_clock_us(cursor.output_media + delay)
            cursor.output_media += FRAME_SECONDS
            frame = pack_pcm(tap.generation, tap.sequence, timestamp_us, to_int16(window))
            tap.sequence += 1
            tap.pending.append((timestamp_us, frame))
        cursor.carry = data[offset:].copy()

    def _sync_metadata(self, tap: Tap) -> None:
        """Fan out the track metadata and palette whenever they change."""
        player = self.mass.players.get_player(tap.player_id)
        media = player.current_media if player is not None else None
        track = track_payload(media)
        if not tap.track_seen or track != tap.track:
            tap.track = track
            tap.track_seen = True
            tap.fan_out(message("track", track=track))
        palette = palette_payload(getattr(media, "palette", None))
        if palette != tap.palette:
            tap.palette = palette
            tap.fan_out(message("palette", colors=palette))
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

    def _schedule_beats(self, tap: Tap, item: QueueItem, anchor_us: int, speed: float) -> None:
        """
        Build a tap's beat schedule for a track.

        :param tap: The tap to fan the beats out to.
        :param item: The queue item now playing.
        :param anchor_us: Clock time of that item's media time zero.
        :param speed: Playback speed of the item.
        """
        if tap.beats_analysis is not None and tap.beats_analysis[0] == item.queue_item_id:
            self._fan_out_beats(tap, tap.beats_analysis[1], anchor_us, speed)
            return
        tap.beats_task = self.mass.create_task(
            self._hydrate_beats(tap, item, anchor_us, speed),
            task_id=f"physualizer_beats_{tap.player_id}",
            abort_existing=True,
        )

    async def _hydrate_beats(self, tap: Tap, item: QueueItem, anchor_us: int, speed: float) -> None:
        """Wait for a track's beat analysis and schedule the beats still ahead."""
        streamdetails = item.streamdetails
        analysis_controller = self.mass.streams.audio_analysis
        if streamdetails is None or not analysis_controller.smart_fades_provider_available:
            return
        for _ in range(BEAT_RETRY_ATTEMPTS):
            analysis = await analysis_controller.get_audio_analysis(
                streamdetails.item_id,
                streamdetails.provider,
                media_type=streamdetails.media_type,
                priority=(SMART_FADES_ANALYSIS_DOMAIN,),
            )
            if analysis is not None and analysis.beats:
                break
            await asyncio.sleep(BEAT_RETRY_SECONDS)
        else:
            self.logger.debug("No beat analysis for %s", streamdetails.uri)
            return
        tap.beats_analysis = (item.queue_item_id, analysis)
        self._fan_out_beats(tap, analysis, anchor_us, speed)

    def _fan_out_beats(
        self, tap: Tap, analysis: AudioAnalysisData, anchor_us: int, speed: float
    ) -> None:
        """Schedule the analysis beats that are still ahead, to go out within the lead of audible."""
        downbeats = {float(value) for value in analysis.downbeats or ()}
        now_us = server_now_us()
        for beat in sorted(float(value) for value in analysis.beats or ()):
            timestamp_us = anchor_us + int(beat / speed * 1_000_000)
            if timestamp_us <= now_us:
                continue
            frame = pack_beat(tap.generation, timestamp_us, downbeat=beat in downbeats)
            tap.pending_beats.append((timestamp_us, frame))
        self._release_due(tap)
