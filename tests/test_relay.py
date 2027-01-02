"""The relay WebSocket on a real server: auth, handshake, clock sync and reports."""

import asyncio
import logging
import sys
from collections.abc import AsyncGenerator
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import aiohttp
import numpy as np
import pytest
from music_assistant_models.auth import Scope, UserRole
from music_assistant_models.enums import PlaybackState
from orjson import dumps, loads
from physualizer.protocol import (
    AUTH_FAILED_CODE,
    PROTOCOL_MISMATCH_CODE,
    FeatureFrame,
    WaveformFrame,
    unpack,
)

from music_assistant.controllers.webserver.helpers.auth_middleware import user_auth_context
from music_assistant.mass import MusicAssistant
from tests import DOMAIN

FIXTURES = loads((Path(__file__).parent / "fixtures" / "protocol_v2.json").read_bytes())
CLIENT = {entry["name"]: entry["message"] for entry in FIXTURES["client"]}
SERVER = {entry["name"]: entry["message"] for entry in FIXTURES["server"]}

FIXTURE_PRESETS = Path(__file__).parent / "fixtures" / "presets"
REFUSED = "nope"
TYPES = ["waveform", "beat"]
OFFERED = ["presets", "artwork", "waveform", "display_reset", "spectrum", "loudness", "peak"]


@pytest.fixture
async def relay_url(mass: MusicAssistant) -> str:
    """Add the provider and return the address of its relay."""
    await mass.config.setup_provider(DOMAIN)
    store = cast("Any", mass.get_provider(DOMAIN)).store
    store.bundled_dir = FIXTURE_PRESETS
    await store.load()
    return mass.webserver.base_url.replace("http", "ws", 1) + "/physualizer/ws"


@pytest.fixture
async def token(mass: MusicAssistant) -> str:
    """Return a long-lived token of a new user."""
    user = await mass.webserver.auth.create_user("viewer")
    return await mass.webserver.auth.create_token(user, "physualizer test", is_long_lived=True)


@pytest.fixture
async def session() -> AsyncGenerator[aiohttp.ClientSession]:
    """Return an HTTP client."""
    async with aiohttp.ClientSession() as client:
        yield client


async def _receive(ws: aiohttp.ClientWebSocketResponse, *, counts: bool = False) -> dict[str, Any]:
    """Return the next text message, skipping counts of playing players unless asked for."""
    while True:
        msg = await ws.receive(timeout=5)
        assert msg.type == aiohttp.WSMsgType.TEXT, msg
        result: dict[str, Any] = loads(msg.data)
        if counts or result.get("type") != "playing":
            return result


async def _next_text(ws: aiohttp.ClientWebSocketResponse) -> dict[str, Any]:
    """Return the next text message, skipping binary frames."""
    while True:
        msg = await ws.receive(timeout=5)
        if msg.type != aiohttp.WSMsgType.BINARY:
            assert msg.type == aiohttp.WSMsgType.TEXT, msg
            result: dict[str, Any] = loads(msg.data)
            if result.get("type") != "playing":
                return result


async def _send(ws: aiohttp.ClientWebSocketResponse, **data: Any) -> None:
    """Send a text message."""
    await ws.send_str(dumps(data).decode())


async def test_bad_token_is_refused(relay_url: str, session: aiohttp.ClientSession) -> None:
    """A wrong token closes the connection with the auth failure code."""
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=REFUSED)
        msg = await ws.receive(timeout=5)
        assert msg.type == aiohttp.WSMsgType.CLOSE
        assert ws.close_code == AUTH_FAILED_CODE


def _relay_module(mass: MusicAssistant) -> Any:
    """Return the relay module as the running provider imported it."""
    provider = cast("Any", mass.get_provider(DOMAIN))
    return sys.modules[type(provider._relay).__module__]


async def test_ingress_needs_no_auth_message(
    mass: MusicAssistant,
    relay_url: str,
    session: aiohttp.ClientSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An Ingress connection is signed in by Home Assistant and gets hello without auth_ok."""
    user = await mass.webserver.auth.create_user("ha person")

    async def signed_in(_request: Any) -> Any:
        return user

    relay = _relay_module(mass)
    monkeypatch.setattr(relay, "is_request_from_ingress", lambda _request: True)
    monkeypatch.setattr(relay, "get_authenticated_user", signed_in)
    async with session.ws_connect(relay_url) as ws:
        greeting = await _receive(ws)
        assert greeting["type"] == "hello"
        assert greeting["user"] == "ha person"


async def test_ingress_without_user_is_refused(
    mass: MusicAssistant,
    relay_url: str,
    session: aiohttp.ClientSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An Ingress connection that Home Assistant did not sign in is closed with the auth code."""

    async def nobody(_request: Any) -> None:
        return None

    relay = _relay_module(mass)
    monkeypatch.setattr(relay, "is_request_from_ingress", lambda _request: True)
    monkeypatch.setattr(relay, "get_authenticated_user", nobody)
    async with session.ws_connect(relay_url) as ws:
        msg = await ws.receive(timeout=5)
        assert msg.type == aiohttp.WSMsgType.CLOSE
        assert ws.close_code == AUTH_FAILED_CODE


async def test_handshake_and_clock(
    relay_url: str, session: aiohttp.ClientSession, token: str, caplog: pytest.LogCaptureFixture
) -> None:
    """After auth the server says hello, answers clock pings and logs reports."""
    caplog.set_level(logging.INFO)
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token)
        assert await _receive(ws) == {"type": "auth_ok"}
        greeting = await _receive(ws)
        assert greeting["type"] == "hello"
        assert greeting["protocol"] == 2
        assert greeting["user"] == "viewer"
        assert greeting["audio"] == {"source": "visualizer", "frame_samples": 1024}
        assert "flags" not in greeting

        await _send(ws, type="client/hello", protocol=[2], types=TYPES)
        assert await _receive(ws) == {"type": "status", "state": "no_player"}
        assert await _receive(ws, counts=True) == {"type": "playing", "count": 0}

        await _send(ws, type="client/time", client_us=1234)
        reply = await _receive(ws)
        assert reply["type"] == "server/time"
        assert reply["client_us"] == 1234
        assert reply["sent_us"] >= reply["received_us"] >= greeting["server_us"]

        await _send(ws, type="client/report", report={"webgl2": True, "token": token})
        await _send(ws, type="client/time", client_us=1)
        await _receive(ws)
    reports = [r.getMessage() for r in caplog.records if "Viewer report" in r.getMessage()]
    assert reports == ["Viewer report from viewer@127.0.0.1: webgl2=True"]
    assert token not in caplog.text


async def test_unsupported_protocol(
    relay_url: str, session: aiohttp.ClientSession, token: str
) -> None:
    """A client without a common protocol version is told which ones the server speaks."""
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token)
        await _receive(ws)
        await _receive(ws)
        await _send(ws, type="client/hello", protocol=[99])
        error = await _receive(ws)
        assert error["code"] == "protocol"
        assert error["supported"] == [2]
        msg = await ws.receive(timeout=5)
        assert msg.type == aiohttp.WSMsgType.CLOSE
        assert ws.close_code == PROTOCOL_MISMATCH_CODE


async def test_unknown_player(relay_url: str, session: aiohttp.ClientSession, token: str) -> None:
    """Naming a player that does not exist is an error, not a silent wait."""
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token, player="nobody")
        await _receive(ws)
        await _receive(ws)
        await _send(ws, type="client/hello", protocol=[2], types=TYPES)
        assert await _receive(ws) == {
            "type": "error",
            "code": "no_player",
            "message": "No such player",
            "player_id": "nobody",
        }


@pytest.mark.usefixtures("playing")
async def test_streams_waveform(relay_url: str, session: aiohttp.ClientSession, token: str) -> None:
    """A viewer of a playing player gets metadata, a stream and the server's timed waveform."""
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token)
        await _receive(ws)
        greeting = await _receive(ws)
        assert "waveform" in greeting["extensions"]
        await _send(ws, type="client/hello", protocol=[2], types=TYPES, player="fake")
        texts: list[dict[str, Any]] = []
        frames: list[WaveformFrame] = []
        while len(frames) < 40:
            msg = await ws.receive(timeout=10)
            if msg.type == aiohttp.WSMsgType.TEXT:
                texts.append(loads(msg.data))
            elif isinstance(frame := unpack(msg.data), WaveformFrame):
                frames.append(frame)
    kinds = [text["type"] for text in texts]
    assert kinds[0] == "player"
    assert "track" in kinds
    assert "palette" in kinds
    start = next(text for text in texts if text["type"] == "stream/start")
    assert start["sample_rate"] == 44_100
    assert {frame.generation for frame in frames} == {start["generation"]}
    assert {(frame.sample_rate, frame.channels, frame.sample_format) for frame in frames} == {
        (44_100, 1, "u8")
    }
    step = 1024 / 44_100 * 1_000_000
    gaps = np.diff([frame.end_us for frame in frames])
    assert np.allclose(gaps, step, atol=2)
    assert abs(frames[0].end_us - greeting["server_us"]) < 6_000_000
    audio = np.frombuffer(b"".join(frame.samples for frame in frames), dtype=np.uint8) - 128.0
    spectrum = np.abs(np.fft.rfft(audio * np.hanning(audio.size)))
    peak = np.fft.rfftfreq(audio.size, 1 / 44_100)[int(np.argmax(spectrum))]
    assert abs(peak - 440) < 2


@pytest.mark.usefixtures("playing")
async def test_protocol_1_display_never_reaches_a_tap(
    mass: MusicAssistant, relay_url: str, session: aiohttp.ClientSession, token: str
) -> None:
    """A display of protocol 1 is refused before its hello, whatever it asks for first."""
    relay = cast("Any", mass.get_provider(DOMAIN))._relay
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token, player="fake")
        await _receive(ws)
        greeting = await _receive(ws)
        assert greeting["supported"] == [2]
        await _send(ws, type="player/select", id="r1", player_id="fake")
        refused = await _receive(ws)
        assert refused["ok"] is False
        assert refused["error"]["code"] == "bad_request"
        await _send(ws, type="client/hello", protocol=[1], player="fake")
        error = await _receive(ws)
        assert error["code"] == "protocol"
        msg = await ws.receive(timeout=5)
        assert msg.type == aiohttp.WSMsgType.CLOSE
        assert ws.close_code == PROTOCOL_MISMATCH_CODE
    assert relay.taps._taps == {}


@pytest.mark.usefixtures("playing")
async def test_features_reach_the_display_that_asks(
    relay_url: str, session: aiohttp.ClientSession, token: str
) -> None:
    """A display that asks for the spectrum gets the server's bands, little-endian."""
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token)
        await _receive(ws)
        await _receive(ws)
        await _send(
            ws, type="client/hello", protocol=[2], types=[*TYPES, "spectrum"], player="fake"
        )
        spectra: list[FeatureFrame] = []
        while len(spectra) < 5:
            msg = await ws.receive(timeout=15)
            if msg.type == aiohttp.WSMsgType.BINARY and isinstance(
                frame := unpack(msg.data), FeatureFrame
            ):
                assert frame.kind == "spectrum"
                spectra.append(frame)
    assert {len(frame.values) for frame in spectra} == {64}
    assert max(max(frame.values) for frame in spectra) > 30_000


@pytest.mark.usefixtures("relay_url")
async def test_page_mode(mass: MusicAssistant, session: aiohttp.ClientSession) -> None:
    """The provider page's socket needs no auth message: the page session already has a user."""
    user = await mass.webserver.auth.create_user("pager")
    provider = next(p for p in mass.providers if p.domain == DOMAIN)
    address = mass.webserver.provider_pages.create_address(
        user.user_id, provider, Scope.PLAYERS_READ
    )
    url = f"{mass.webserver.base_url}/{address}ws".replace("http", "ws", 1)
    async with session.ws_connect(url) as ws:
        greeting = await _receive(ws)
        assert greeting["type"] == "hello"
        assert greeting["user"] == "pager"
        await _send(ws, type="client/hello", protocol=[2], types=TYPES)
        assert await _receive(ws) == {"type": "status", "state": "no_player"}


async def _viewer(
    session: aiohttp.ClientSession, relay_url: str, token: str
) -> aiohttp.ClientWebSocketResponse:
    """Return a greeted viewer connection."""
    ws = await session.ws_connect(relay_url)
    await _send(ws, type="auth", token=token)
    assert await _receive(ws) == {"type": "auth_ok"}
    assert (await _receive(ws))["extensions"] == [*OFFERED, "players"]
    await _send(ws, type="client/hello", protocol=[2], types=TYPES)
    assert (await _receive(ws))["type"] in {"status", "player"}
    return ws


async def _ask(ws: aiohttp.ClientWebSocketResponse, **request: Any) -> dict[str, Any]:
    """Send a request and return its result, skipping other messages."""
    await _send(ws, **request)
    while True:
        reply = await _next_text(ws)
        if reply["type"] == "result" and reply["id"] == request["id"]:
            return reply


async def _user_token(mass: MusicAssistant, name: str, role: str = UserRole.USER) -> str:
    """Return a long-lived token of a new user."""
    user = await mass.webserver.auth.create_user(name, role=role)
    return await mass.webserver.auth.create_token(user, "physualizer test", is_long_lived=True)


async def test_preset_requests(
    mass: MusicAssistant,
    relay_url: str,
    session: aiohttp.ClientSession,
    token: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The fixtures' requests run against a real server, with ownership and broadcasts."""
    other = await _user_token(mass, "other")
    admin = await _user_token(mass, "boss", UserRole.ADMIN)
    viewer = await _viewer(session, relay_url, token)
    watcher = await _viewer(session, relay_url, other)
    boss = await _viewer(session, relay_url, admin)
    try:
        listed = await _ask(viewer, **CLIENT["presets list"])
        assert listed["ok"] is True
        assert [p["id"] for p in listed["data"]["presets"]] == ["bundled:demo"]
        got = await _ask(viewer, **CLIENT["presets get"])
        assert got["data"]["preset"]["meta"]["name"] == "Demo"

        created = await _ask(viewer, **CLIENT["presets create"])
        assert created["ok"] is True
        preset_id = created["data"]["id"]
        assert created["data"]["owner"]["name"] == "viewer"
        assert await _receive(watcher) == {
            "type": "presets/changed",
            "change": "saved",
            "id": preset_id,
        }

        refused = await _ask(watcher, **{**CLIENT["presets update"], "preset_id": preset_id})
        assert refused == {
            "type": "result",
            "id": "r4",
            "ok": False,
            "error": {
                "code": "forbidden",
                "message": "Only its author or an administrator may change it",
            },
        }
        refused = await _ask(watcher, **{**CLIENT["presets delete"], "preset_id": preset_id})
        assert refused["error"]["code"] == "forbidden"
        listed = await _ask(watcher, **CLIENT["presets list"])
        assert listed["data"]["presets"][-1]["editable"] is False

        updated = await _ask(boss, **{**CLIENT["presets update"], "preset_id": preset_id})
        assert updated["data"]["owner"]["name"] == "viewer"
        assert updated["data"]["editable"] is True

        favourite = await _ask(viewer, **CLIENT["favourites set"])
        assert favourite["data"] == {"favourites": ["bundled:demo"]}
        listed = await _ask(watcher, **CLIENT["presets list"])
        assert listed["data"]["favourites"] == []

        display = await _ask(watcher, **CLIENT["display set"])
        assert display["data"]["settings"] == CLIENT["display set"]["settings"]
        display = await _ask(viewer, **CLIENT["display get"])
        assert display["data"]["settings"]["timer_seconds"] == 90

        deleted = await _ask(viewer, **{**CLIENT["presets delete"], "preset_id": preset_id})
        assert deleted["data"] == {"id": preset_id}
        future = {**CLIENT["presets create"], "preset": {"format": 2, "meta": {"name": "F"}}}
        assert (await _ask(viewer, **future))["error"]["code"] == "unsupported_format"
        bundled = {**CLIENT["presets update"], "preset_id": "bundled:demo"}
        assert (await _ask(boss, **bundled))["error"]["code"] == "read_only"

        await _send(viewer, type="presets/list")
        assert await _receive(viewer) == {
            "type": "result",
            "id": None,
            "ok": False,
            "error": {"code": "bad_request", "message": "A request needs an id"},
        }
    finally:
        for ws in (viewer, watcher, boss):
            await ws.close()
    stored = Path(mass.storage_path) / "physualizer"
    assert (stored / "displays.json").exists()
    assert token not in caplog.text
    for path in stored.rglob("*"):
        if path.is_file():
            assert token.encode() not in path.read_bytes()


async def test_disabled_user_cannot_change_presets(
    mass: MusicAssistant, relay_url: str, session: aiohttp.ClientSession
) -> None:
    """A request after the account was disabled is refused, not run with a stale role."""
    user = await mass.webserver.auth.create_user("leaver")
    token = await mass.webserver.auth.create_token(user, "physualizer test", is_long_lived=True)
    ws = await _viewer(session, relay_url, token)
    try:
        admin = await mass.webserver.auth.create_user("remover", role=UserRole.ADMIN)
        with user_auth_context(admin):
            await mass.webserver.auth.disable_user(user.user_id)
        refused = await _ask(ws, **CLIENT["presets create"])
        assert refused["error"]["code"] == "forbidden"
    finally:
        await ws.close()


@pytest.mark.usefixtures("relay_url")
async def test_page_mode_presets(mass: MusicAssistant, session: aiohttp.ClientSession) -> None:
    """A provider page connection acts as the page's user."""
    user = await mass.webserver.auth.create_user("pageowner")
    provider = next(p for p in mass.providers if p.domain == DOMAIN)
    address = mass.webserver.provider_pages.create_address(
        user.user_id, provider, Scope.PLAYERS_READ
    )
    url = f"{mass.webserver.base_url}/{address}ws".replace("http", "ws", 1)
    async with session.ws_connect(url) as ws:
        await _receive(ws)
        await _send(ws, type="client/hello", protocol=[2], types=TYPES)
        await _receive(ws)
        created = await _ask(ws, **CLIENT["presets create"])
        assert created["data"]["owner"] == {"id": user.user_id, "name": "pageowner"}


def _fake_player(player_id: str, name: str, **state: Any) -> SimpleNamespace:
    """Return a stand-in player with the fields the relay reads."""
    fields = {"enabled": True, "available": True, "hide_in_ui": False, **state}
    return SimpleNamespace(
        player_id=player_id, name=name, current_media=None, attached_protocols={}, **fields
    )


@pytest.fixture
def players(mass: MusicAssistant, monkeypatch: pytest.MonkeyPatch) -> dict[str, SimpleNamespace]:
    """Replace the server's players with stand-ins; the kitchen one is playing."""
    found = {
        player.player_id: player
        for player in (
            _fake_player("office", "Office"),
            _fake_player("kitchen", "Kitchen"),
            _fake_player("attic", "attic"),
            _fake_player("hidden", "Hidden", hide_in_ui=True),
            _fake_player("off", "Off", enabled=False),
            _fake_player("gone", "Gone", available=False),
        )
    }
    playing_queue = SimpleNamespace(state=PlaybackState.PLAYING)
    monkeypatch.setattr(type(mass.players), "__iter__", lambda _self: iter(list(found.values())))
    monkeypatch.setattr(mass.players, "get_player", lambda pid, *_args, **_kwargs: found.get(pid))
    monkeypatch.setattr(
        mass.player_queues,
        "get_active_queue",
        lambda pid: playing_queue if pid == "kitchen" else None,
    )
    return found


@pytest.mark.usefixtures("players")
async def test_players_list_follows_music_assistant_access(
    mass: MusicAssistant, relay_url: str, session: aiohttp.ClientSession, token: str
) -> None:
    """The list holds the shown players a user may view, playing ones marked, by name."""
    limited_user = await mass.webserver.auth.create_user("limited", player_filter=["office"])
    limited = await mass.webserver.auth.create_token(limited_user, "test", is_long_lived=True)
    viewer = await _viewer(session, relay_url, token)
    narrow = await _viewer(session, relay_url, limited)
    try:
        listed = await _ask(viewer, **CLIENT["players list"])
        assert listed["data"] == {
            "players": [
                {"player_id": "attic", "name": "attic", "playing": False},
                {"player_id": "kitchen", "name": "Kitchen", "playing": True},
                {"player_id": "office", "name": "Office", "playing": False},
            ]
        }
        assert (await _ask(narrow, **CLIENT["players list"]))["data"] == {
            "players": [{"player_id": "office", "name": "Office", "playing": False}]
        }
        refused = await _ask(narrow, **CLIENT["player select"])
        assert refused["ok"] is False
        assert refused["error"] == {
            "code": "no_player",
            "message": "No such player",
            "player_id": "kitchen",
        }
        chosen = await _ask(viewer, **CLIENT["player select"])
        assert chosen["data"] == {"player_id": "kitchen", "name": "Kitchen"}
        followed = await _ask(viewer, **CLIENT["player follow"])
        assert followed["data"] == {"player_id": None}
    finally:
        await viewer.close()
        await narrow.close()


@pytest.mark.usefixtures("relay_url")
async def test_following_prefers_a_queue_then_a_live_source(
    mass: MusicAssistant, players: dict[str, SimpleNamespace], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Following playback picks a playing queue first, else a player playing a source of its own."""
    relay = cast("Any", mass.get_provider(DOMAIN))._relay
    user = await mass.webserver.auth.create_user("follower")
    players["attic"].playback_state = PlaybackState.PLAYING
    assert relay.resolve_player(None, user) == "kitchen"
    listed = {entry["player_id"]: entry["playing"] for entry in relay.viewable_players(user)}
    assert listed == {"attic": True, "kitchen": True, "office": False}
    monkeypatch.setattr(mass.player_queues, "get_active_queue", lambda _pid: None)
    assert relay.resolve_player(None, user) == "attic"


class OwnClient:
    """A connected app or browser of a user, with its own private player."""

    def __init__(self, user: Any, player_id: str) -> None:
        """Initialize the client."""
        self.authenticated_user = user
        self.player_id = player_id

    def is_own_private_player(self, player_id: str) -> bool:
        """Return whether a player is this client's own."""
        return player_id == self.player_id


@pytest.mark.usefixtures("players", "relay_url")
async def test_own_private_player_may_be_viewed(mass: MusicAssistant) -> None:
    """A user may view the private player of their own browser or app, and no one else's."""
    relay = cast("Any", mass.get_provider(DOMAIN))._relay
    owner = await mass.webserver.auth.create_user("owner", player_filter=["office"])
    stranger = await mass.webserver.auth.create_user("stranger", player_filter=["office"])
    client = OwnClient(owner, "attic")
    clients = cast("set[Any]", mass.webserver.clients)
    clients.add(client)
    try:
        assert relay.resolve_player("attic", owner) == "attic"
        assert relay.resolve_player("attic", stranger) is None
        assert relay.resolve_player("kitchen", owner) is None
    finally:
        clients.discard(client)


@pytest.mark.usefixtures("players")
async def test_hello_player_respects_access(
    mass: MusicAssistant, relay_url: str, session: aiohttp.ClientSession
) -> None:
    """A user limited to some players can not open another one by naming it."""
    user = await mass.webserver.auth.create_user("kid", player_filter=["office"])
    token = await mass.webserver.auth.create_token(user, "test", is_long_lived=True)
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token, player="kitchen")
        await _receive(ws)
        await _receive(ws)
        await _send(ws, type="client/hello", protocol=[2], types=TYPES)
        assert await _receive(ws) == {
            "type": "error",
            "code": "no_player",
            "message": "No such player",
            "player_id": "kitchen",
        }
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token)
        await _receive(ws)
        await _receive(ws)
        await _send(ws, type="client/hello", protocol=[2], types=TYPES)
        assert await _receive(ws) == {"type": "status", "state": "no_player"}


@pytest.fixture
def quick_follow(mass: MusicAssistant, relay_url: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """Poll the playing player quickly once the relay at relay_url runs."""
    assert relay_url
    monkeypatch.setattr(_relay_module(mass), "AUTO_PLAYER_POLL_SECONDS", 0.05)


@pytest.fixture
def live_attic(
    mass: MusicAssistant, players: dict[str, SimpleNamespace], monkeypatch: pytest.MonkeyPatch
) -> dict[str, Any]:
    """Let the attic play a live source while no queue plays; return the active queues."""
    players["attic"].playback_state = PlaybackState.PLAYING
    queues: dict[str, Any] = {}
    monkeypatch.setattr(mass.player_queues, "get_active_queue", queues.get)
    return queues


@pytest.mark.usefixtures("quick_follow")
async def test_following_moves_from_a_live_source_to_a_queue(
    mass: MusicAssistant,
    relay_url: str,
    session: aiohttp.ClientSession,
    token: str,
    live_attic: dict[str, Any],
) -> None:
    """A follower shows a live source while nothing else plays, and moves once a queue starts."""
    relay = cast("Any", mass.get_provider(DOMAIN))._relay
    viewer = await _viewer(session, relay_url, token)

    async def watched(player_id: str) -> None:
        for _ in range(250):
            if any(s.tap is not None and s.tap.player_id == player_id for s in relay._sessions):
                return
            await asyncio.sleep(0.02)
        pytest.fail(f"never followed {player_id}")

    try:
        await watched("attic")
        live_attic["kitchen"] = SimpleNamespace(state=PlaybackState.PLAYING)
        await watched("kitchen")
    finally:
        await viewer.close()


@pytest.mark.usefixtures("quick_follow")
async def test_follower_hears_how_many_players_play(
    relay_url: str,
    session: aiohttp.ClientSession,
    token: str,
    players: dict[str, SimpleNamespace],
) -> None:
    """A follower hears how many players it may view play, hidden ones too, once per change."""
    viewer = await _viewer(session, relay_url, token)

    async def counted() -> int:
        while True:
            msg = await viewer.receive(timeout=5)
            if (
                msg.type == aiohttp.WSMsgType.TEXT
                and (reply := loads(msg.data))["type"] == "playing"
            ):
                count: int = reply["count"]
                return count

    try:
        assert await counted() == 1
        players["attic"].playback_state = PlaybackState.PLAYING
        assert await counted() == 2
        players["attic"].playback_state = None
        assert await counted() == 1
        players["hidden"].playback_state = PlaybackState.PLAYING
        assert await counted() == 2
        players["off"].playback_state = PlaybackState.PLAYING
        players["hidden"].playback_state = None
        assert await counted() == 1
    finally:
        await viewer.close()


@pytest.mark.usefixtures("players", "quick_follow")
async def test_the_last_player_choice_wins(
    mass: MusicAssistant,
    relay_url: str,
    session: aiohttp.ClientSession,
    token: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Choices sent at once end on the last one, the viewer on that one tap alone."""
    relay = cast("Any", mass.get_provider(DOMAIN))._relay
    acquire = relay.taps.acquire

    async def slow_acquire(player_id: str) -> Any:
        if player_id == "attic":
            await asyncio.sleep(0.3)
        return await acquire(player_id)

    monkeypatch.setattr(relay.taps, "acquire", slow_acquire)
    viewer = await _viewer(session, relay_url, token)
    try:
        await _send(viewer, **{**CLIENT["player select"], "id": "r1", "player_id": "attic"})
        await _send(viewer, **{**CLIENT["player select"], "id": "r2", "player_id": "office"})
        await _send(viewer, **{**CLIENT["player select"], "id": "r3", "player_id": "attic"})
        await _send(viewer, **{**CLIENT["player select"], "id": "r4", "player_id": "office"})
        results: dict[str, dict[str, Any]] = {}
        while len(results) < 4:
            reply = await _next_text(viewer)
            if reply["type"] == "result":
                results[reply["id"]] = reply
        assert results["r4"]["data"] == {"player_id": "office", "name": "Office"}
        assert all(results[rid]["error"]["code"] == "superseded" for rid in ("r2", "r3"))
        (viewing,) = relay._sessions
        assert viewing.tap.player_id == "office"
        holding = [
            tap.player_id for tap in relay.taps._taps.values() if viewing.queue in tap.queues
        ]
        assert holding == ["office"]
    finally:
        await viewer.close()


@pytest.mark.usefixtures("players", "quick_follow")
async def test_a_refused_choice_does_not_overtake_a_valid_one(
    mass: MusicAssistant,
    relay_url: str,
    session: aiohttp.ClientSession,
    token: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A choice of a player that can not be viewed leaves the valid choice before it standing."""
    relay = cast("Any", mass.get_provider(DOMAIN))._relay
    acquire = relay.taps.acquire

    async def slow_acquire(player_id: str) -> Any:
        if player_id == "attic":
            await asyncio.sleep(0.3)
        return await acquire(player_id)

    monkeypatch.setattr(relay.taps, "acquire", slow_acquire)
    viewer = await _viewer(session, relay_url, token)
    try:
        await _send(viewer, **{**CLIENT["player select"], "id": "r1", "player_id": "attic"})
        await _send(viewer, **{**CLIENT["player select"], "id": "r2", "player_id": "gone"})
        await _send(viewer, **{**CLIENT["player select"], "id": "r3", "player_id": 7})
        results: dict[str, dict[str, Any]] = {}
        while len(results) < 3:
            reply = await _next_text(viewer)
            if reply["type"] == "result":
                results[reply["id"]] = reply
        assert results["r1"]["data"] == {"player_id": "attic", "name": "attic"}
        assert results["r2"]["error"]["code"] == "no_player"
        assert results["r3"]["error"]["code"] == "no_player"
        (viewing,) = relay._sessions
        assert viewing.tap.player_id == "attic"
    finally:
        await viewer.close()


@pytest.mark.usefixtures("quick_follow")
async def test_chosen_player_that_disappears_is_reported(
    relay_url: str,
    session: aiohttp.ClientSession,
    token: str,
    players: dict[str, SimpleNamespace],
) -> None:
    """Once a chosen player is removed, the viewer hears no_player and can fall back."""
    viewer = await _viewer(session, relay_url, token)
    try:
        chosen = await _ask(viewer, **{**CLIENT["player select"], "player_id": "office"})
        assert chosen["ok"] is True
        del players["office"]
        while (reply := await _next_text(viewer))["type"] != "error":
            pass
        assert reply["code"] == "no_player"
        assert reply["player_id"] == "office"
    finally:
        await viewer.close()


@pytest.mark.usefixtures("quick_follow")
async def test_chosen_player_that_turns_unavailable_is_reported(
    relay_url: str,
    session: aiohttp.ClientSession,
    token: str,
    players: dict[str, SimpleNamespace],
) -> None:
    """Players the list leaves out can not be chosen, and one that drops out is reported."""
    viewer = await _viewer(session, relay_url, token)
    try:
        for unlisted in ("off", "gone"):
            refused = await _ask(viewer, **{**CLIENT["player select"], "player_id": unlisted})
            assert refused["error"]["code"] == "no_player"
        chosen = await _ask(viewer, **{**CLIENT["player select"], "player_id": "office"})
        assert chosen["ok"] is True
        players["office"].available = False
        while (reply := await _next_text(viewer))["type"] != "error":
            pass
        assert reply["code"] == "no_player"
    finally:
        await viewer.close()


@pytest.mark.usefixtures("players", "quick_follow")
async def test_revoked_player_access_applies_mid_session(
    mass: MusicAssistant, relay_url: str, session: aiohttp.ClientSession
) -> None:
    """Taking a player away from a user ends their view of it within a poll."""
    auth = mass.webserver.auth
    user = await auth.create_user("revoked", player_filter=["office", "kitchen"])
    token = await auth.create_token(user, "test", is_long_lived=True)
    chooser = await _viewer(session, relay_url, token)
    follower = await _viewer(session, relay_url, token)
    try:
        chosen = await _ask(chooser, **{**CLIENT["player select"], "player_id": "office"})
        assert chosen["ok"] is True
        await auth.database.update(
            "users", {"user_id": user.user_id}, {"player_filter": dumps(["kitchen"]).decode()}
        )
        while (reply := await _next_text(chooser))["type"] != "error":
            pass
        assert reply["code"] == "no_player"
        await auth.database.update(
            "users", {"user_id": user.user_id}, {"player_filter": dumps(["office"]).decode()}
        )
        while (reply := await _next_text(follower)) != {"type": "status", "state": "no_player"}:
            pass
    finally:
        await chooser.close()
        await follower.close()


@pytest.mark.usefixtures("players")
async def test_player_choice_can_be_turned_off(
    mass: MusicAssistant, relay_url: str, session: aiohttp.ClientSession, token: str
) -> None:
    """With the flag off the server offers no players extension and refuses its requests."""
    relay = cast("Any", mass.get_provider(DOMAIN))._relay
    relay.flags = lambda: {"player_picker": False}
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token)
        await _receive(ws)
        greeting = await _receive(ws)
        assert greeting["extensions"] == OFFERED
        await _send(ws, type="client/hello", protocol=[2], types=TYPES)
        await _receive(ws)
        refused = await _ask(ws, **CLIENT["players list"])
        assert refused["error"]["code"] == "unsupported"


SERVER_DEFAULTS = {
    "preset": "bundled:demo",
    "mode": "timer",
    "timer_seconds": 30,
    "favourites_only": True,
    "safe_mode": "always",
}


async def test_server_defaults_reach_displays(
    mass: MusicAssistant, relay_url: str, session: aiohttp.ClientSession, token: str
) -> None:
    """Displays hear the defaults in hello and get them beneath their own display settings."""
    relay = cast("Any", mass.get_provider(DOMAIN))._relay
    relay.defaults = lambda: SERVER_DEFAULTS
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token)
        await _receive(ws)
        assert (await _receive(ws))["defaults"] == SERVER_DEFAULTS
        await _send(ws, type="client/hello", protocol=[2], types=TYPES)
        got = await _ask(ws, **{**CLIENT["display get"], "display_id": "fresh"})
        assert got["data"]["settings"] == {
            "mode": "timer",
            "timer_seconds": 30,
            "favourites_only": True,
            "sync_offset_ms": 0,
            "last_preset_id": "bundled:demo",
            "player_id": None,
        }
        own = {"type": "display/set", "id": "own", "display_id": "fresh"}
        chosen = await _ask(ws, **own, settings={"mode": "manual"})
        assert chosen["data"]["settings"]["mode"] == "manual"
        assert chosen["data"]["settings"]["timer_seconds"] == 30
        relay.defaults = lambda: {**SERVER_DEFAULTS, "timer_seconds": 90}
        again = await _ask(ws, **{**CLIENT["display get"], "display_id": "fresh"})
        assert again["data"]["settings"]["mode"] == "manual"
        assert again["data"]["settings"]["timer_seconds"] == 90
        reset = await _ask(ws, **{**CLIENT["display reset"], "display_id": "fresh"})
        assert reset["data"]["settings"]["mode"] == "timer"
        assert reset["data"]["settings"]["timer_seconds"] == 90
        refused = await _ask(ws, **{**CLIENT["display reset"], "settings": ["colour"]})
        assert refused["error"]["code"] == "bad_request"
        unknown = await _ask(ws, type="display/forget", id="later")
        assert (unknown["id"], unknown["ok"]) == ("later", False)
        assert unknown["error"]["code"] == "unsupported"


async def test_no_server_defaults_when_turned_off(
    mass: MusicAssistant, relay_url: str, session: aiohttp.ClientSession, token: str
) -> None:
    """Without server defaults hello has no defaults and displays get the built-in ones."""
    relay = cast("Any", mass.get_provider(DOMAIN))._relay
    relay.defaults = lambda: None
    async with session.ws_connect(relay_url) as ws:
        await _send(ws, type="auth", token=token)
        await _receive(ws)
        assert "defaults" not in await _receive(ws)
        await _send(ws, type="client/hello", protocol=[2], types=TYPES)
        got = await _ask(ws, **{**CLIENT["display get"], "display_id": "fresh"})
        assert got["data"]["settings"] == FIXTURES["presets"]["display_defaults"]
