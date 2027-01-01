"""
Enable the server's test fixture.

`mass` gives a started server in dev mode with this repository as its local provider folder.
`playing` has a fake player play a decoded tone, which the server's visualizer data follows. Stores read the bundled presets of ``fixtures/presets`` unless a test names another folder.
"""

import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from music_assistant_models.enums import PlaybackState
from physualizer import store

from music_assistant.mass import MusicAssistant

pytest_plugins = ["music_assistant.testing"]

FIXTURE_PRESETS = Path(__file__).parent / "fixtures" / "presets"


@pytest.fixture(autouse=True)
def fixture_presets(monkeypatch: pytest.MonkeyPatch) -> None:
    """Point stores at the fixture presets the protocol fixtures describe."""
    monkeypatch.setattr(store, "BUNDLED_DIR", FIXTURE_PRESETS)


class SineBuffer:
    """A playback buffer of a 440 Hz tone at 44.1 kHz, one chunk per second."""

    first_readable_chunk = 0
    is_live_stream = False
    reader_start = 0
    pcm_format = SimpleNamespace(
        sample_rate=44_100, bit_depth=16, channels=2, content_type=SimpleNamespace(value="pcm")
    )

    async def read_chunk_for_analysis(self, chunk: int) -> bytes:
        """Return one second of the tone."""
        t = (np.arange(44_100) + chunk * 44_100) / 44_100
        tone = (np.sin(2 * np.pi * 440 * t) * 16_000).astype("<i2")
        return np.stack([tone, tone], axis=1).tobytes()


class PlayingQueue:
    """A queue that has been playing an item since a given clock time."""

    state = PlaybackState.PLAYING
    playback_speed = 1.0

    def __init__(self, started: float, item: SimpleNamespace) -> None:
        """Initialize the queue."""
        self.started = started
        self.current_item = item

    @property
    def corrected_elapsed_time(self) -> float:
        """Return how long the item has played."""
        return time.monotonic() - self.started


@pytest.fixture
def playing(mass: MusicAssistant, monkeypatch: pytest.MonkeyPatch) -> None:
    """Have a fake player play a tone that Music Assistant decodes."""
    started = time.monotonic()
    item = SimpleNamespace(queue_item_id="q1", streamdetails=SimpleNamespace(buffer=SineBuffer()))
    queue = PlayingQueue(started, item)
    media = SimpleNamespace(
        title="Tone",
        artist="Test",
        album=None,
        album_artist=None,
        duration=60.0,
        media_type="track",
        queue_item_id="q1",
        palette=SimpleNamespace(primary=(1, 2, 3)),
    )
    player = SimpleNamespace(player_id="fake", name="Fake", current_media=media)
    get_queue = mass.player_queues.get_active_queue
    get_player = mass.players.get_player
    monkeypatch.setattr(
        mass.player_queues,
        "get_active_queue",
        lambda player_id: queue if player_id == "fake" else get_queue(player_id),
    )
    monkeypatch.setattr(
        mass.players,
        "get_player",
        lambda player_id, *a, **k: (
            player if player_id == "fake" else get_player(player_id, *a, **k)
        ),
    )
