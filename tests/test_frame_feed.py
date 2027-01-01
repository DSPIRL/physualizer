"""The frame transport on a real server: the streamed GET and the posts of the app's frame."""

import asyncio
import itertools
import logging
import struct
import sys
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import suppress
from pathlib import Path
from typing import Any, cast

import aiohttp
import pytest
from music_assistant_models.auth import Scope
from orjson import dumps, loads
from physualizer.protocol import HANDSHAKE_TIMEOUT_CODE, WaveformFrame, pack_artwork, unpack
from physualizer.transport import (
    BINARY_RECORD,
    CLOSE_RECORD,
    KEEPALIVE_RECORD,
    MAX_POLL_BYTES,
    MAX_POLLED_ARTWORK_BYTES,
    OPEN_RECORD,
    REVISION_RECORD,
    STREAM_CONTENT_TYPE,
    TEXT_RECORD,
    PollChannel,
    close_record,
    record,
)

from music_assistant.mass import MusicAssistant
from tests import DOMAIN

FIXTURES = loads((Path(__file__).parent / "fixtures" / "protocol_v2.json").read_bytes())
FIXTURE_PRESETS = Path(__file__).parent / "fixtures" / "presets"


@pytest.fixture
async def session() -> AsyncGenerator[aiohttp.ClientSession]:
    """Return an HTTP client."""
    async with aiohttp.ClientSession() as client:
        yield client


@pytest.fixture
async def provider(mass: MusicAssistant) -> Any:
    """Add the provider with the fixture presets."""
    await mass.config.setup_provider(DOMAIN)
    loaded = cast("Any", mass.get_provider(DOMAIN))
    loaded.store.bundled_dir = FIXTURE_PRESETS
    await loaded.store.load()
    return loaded


PageFactory = Callable[[str], Awaitable[str]]


@pytest.fixture
def new_page(mass: MusicAssistant, provider: Any) -> PageFactory:
    """Return a factory of page addresses for new users."""

    async def create(name: str) -> str:
        user = await mass.webserver.auth.create_user(name)
        address = mass.webserver.provider_pages.create_address(
            user.user_id, provider, Scope.PLAYERS_READ
        )
        return f"{mass.webserver.base_url}/{address}"

    return create


class Stream:
    """A reader of the record stream."""

    def __init__(self, response: aiohttp.ClientResponse) -> None:
        """Initialize the reader."""
        self.response = response

    async def record(self) -> tuple[int, bytes]:
        """Return the next record, skipping keepalives."""
        while True:
            header = await asyncio.wait_for(self.response.content.readexactly(5), 10)
            kind, length = struct.unpack("<BI", header)
            payload = await self.response.content.readexactly(length) if length else b""
            if kind != KEEPALIVE_RECORD:
                return kind, payload

    async def text(self) -> dict[str, Any]:
        """Return the next text message, skipping binary frames."""
        while True:
            kind, payload = await self.record()
            if kind == TEXT_RECORD:
                result: dict[str, Any] = loads(payload)
                return result
            assert kind == BINARY_RECORD, (kind, payload)


async def _open(session: aiohttp.ClientSession, page: str) -> tuple[Stream, str]:
    """Open a stream and return its reader and id, after the hello."""
    response = await session.get(page + "stream", headers={"Accept": STREAM_CONTENT_TYPE})
    assert response.status == 200
    assert response.headers["Content-Type"] == STREAM_CONTENT_TYPE
    stream = Stream(response)
    kind, payload = await stream.record()
    assert kind == OPEN_RECORD
    hello = await stream.text()
    assert hello["type"] == "hello"
    return stream, payload.decode()


async def _post(session: aiohttp.ClientSession, page: str, stream_id: str, *messages: Any) -> int:
    """Post messages to a stream and return the status."""
    async with session.post(
        f"{page}send", params={"stream": stream_id}, data=dumps(list(messages))
    ) as response:
        return response.status


def _relay(provider: Any) -> Any:
    """Return the provider's relay."""
    return provider._relay


def test_records_match_the_shared_fixtures() -> None:
    """The record encoder writes the fixtures the web client decodes."""
    for entry in FIXTURES["stream"]["records"]:
        decoded = entry["decoded"]
        if decoded["kind"] == "close":
            encoded = close_record(decoded["code"], decoded["reason"])
        else:
            kind = {
                "open": OPEN_RECORD,
                "text": TEXT_RECORD,
                "binary": BINARY_RECORD,
                "revision": REVISION_RECORD,
            }.get(decoded["kind"], KEEPALIVE_RECORD)
            payload = (
                bytes.fromhex(decoded.get("hex", ""))
                or str(
                    decoded.get("text", decoded.get("stream", decoded.get("revision", "")))
                ).encode()
            )
            encoded = record(kind, payload)
        assert encoded.hex() == entry["hex"], entry["name"]
    assert FIXTURES["stream"]["content_type"] == STREAM_CONTENT_TYPE


async def test_messages_are_delivered(
    new_page: PageFactory, session: aiohttp.ClientSession
) -> None:
    """Posted messages reach the session and its replies come down the stream."""
    page = await new_page("framer")
    stream, stream_id = await _open(session, page)
    client = {entry["name"]: entry["message"] for entry in FIXTURES["client"]}
    status = await _post(session, page, stream_id, client["hello without player"], client["time"])
    assert status == 204
    replies = [await stream.text(), await stream.text(), await stream.text()]
    assert {reply["type"] for reply in replies} == {"status", "playing", "server/time"}
    assert await _post(session, page, stream_id, {"type": "presets/list", "id": 7}) == 204
    while (reply := await stream.text())["type"] != "result":
        pass
    assert reply["id"] == 7
    assert reply["ok"] is True
    assert reply["data"]["presets"]
    stream.response.close()


@pytest.mark.usefixtures("playing")
async def test_streams_waveform(new_page: PageFactory, session: aiohttp.ClientSession) -> None:
    """A playing player's waveform frames arrive as binary records, one window after another."""
    page = await new_page("listener")
    stream, stream_id = await _open(session, page)
    assert (
        await _post(
            session,
            page,
            stream_id,
            {"type": "client/hello", "protocol": [2], "types": ["waveform"], "player": "fake"},
        )
        == 204
    )
    frames: list[WaveformFrame] = []
    while len(frames) < 5:
        kind, payload = await stream.record()
        if kind == BINARY_RECORD and isinstance(frame := unpack(payload), WaveformFrame):
            frames.append(frame)
    step = round(1024 / frames[0].sample_rate * 1_000_000)
    assert all(abs(b.end_us - a.end_us - step) <= 1 for a, b in itertools.pairwise(frames))
    stream.response.close()


async def test_anonymous_and_foreign_access_is_refused(
    mass: MusicAssistant, new_page: PageFactory, session: aiohttp.ClientSession
) -> None:
    """Without a page session nothing opens; a stream takes posts only through its own page."""
    async with session.get(f"{mass.webserver.base_url}/provider_page/nope/stream") as response:
        assert response.status == 410
    page = await new_page("owner")
    other = await new_page("intruder")
    stream, stream_id = await _open(session, page)
    hello = {"type": "client/hello", "protocol": [2], "types": ["waveform"]}
    assert await _post(session, other, stream_id, hello) == 404
    assert await _post(session, page, "unknown", hello) == 404
    async with session.post(
        f"{mass.webserver.base_url}/physualizer/send", params={"stream": stream_id}
    ) as response:
        assert response.status in (404, 405)
    async with session.get(f"{mass.webserver.base_url}/physualizer/stream") as response:
        assert response.headers.get("Content-Type") != STREAM_CONTENT_TYPE
    stream.response.close()


async def test_posts_are_bounded(new_page: PageFactory, session: aiohttp.ClientSession) -> None:
    """Oversized, malformed and overlong posts are refused."""
    page = await new_page("sender")
    stream, stream_id = await _open(session, page)
    url = f"{page}send"
    params = {"stream": stream_id}
    async with session.post(url, params=params, data=b"x" * (600 * 1024)) as response:
        assert response.status == 413
    async with session.post(url, params=params, data=b"not json") as response:
        assert response.status == 400
    async with session.post(url, params=params, data=dumps([{}] * 33)) as response:
        assert response.status == 400
    async with session.post(url, params=params, data=b"{}") as response:
        assert response.status == 400
    stream.response.close()


async def test_disconnect_cleans_up(
    provider: Any,
    new_page: PageFactory,
    session: aiohttp.ClientSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A viewer that goes away is dropped with its session and stream id."""
    relay_module = sys.modules[type(provider._relay).__module__]
    monkeypatch.setattr(relay_module, "KEEPALIVE_SECONDS", 0.05)
    relay = _relay(provider)
    page = await new_page("leaver")
    stream, stream_id = await _open(session, page)
    assert stream_id in relay._streams
    assert len(relay._sessions) == 1
    stream.response.close()
    for _ in range(100):
        if not relay._streams and not relay._sessions:
            break
        await asyncio.sleep(0.05)
    assert not relay._streams
    assert not relay._sessions
    assert await _post(session, page, stream_id, {"type": "client/time"}) == 404


async def test_silent_viewer_is_closed(
    provider: Any,
    new_page: PageFactory,
    session: aiohttp.ClientSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stream that never says hello, as over Remote Access, soon ends with the close record."""
    relay_module = sys.modules[type(provider._relay).__module__]
    assert relay_module.STREAM_HELLO_SECONDS < relay_module.HANDSHAKE_TIMEOUT
    monkeypatch.setattr(relay_module, "STREAM_HELLO_SECONDS", 0.2)
    page = await new_page("mute")
    stream, _stream_id = await _open(session, page)
    kind, payload = await stream.record()
    assert kind == CLOSE_RECORD
    assert struct.unpack_from("<H", payload)[0] == HANDSHAKE_TIMEOUT_CODE
    assert await stream.response.content.read() == b""


async def test_streams_per_user_are_bounded(
    provider: Any,
    new_page: PageFactory,
    session: aiohttp.ClientSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A user can not hold more than the allowed number of streams open."""
    monkeypatch.setattr(sys.modules[type(provider._relay).__module__], "MAX_STREAMS_PER_USER", 1)
    page = await new_page("greedy")
    stream, _ = await _open(session, page)
    async with session.get(page + "stream") as response:
        assert response.status == 429
    stream.response.close()


async def test_setting_turns_the_endpoints_off(
    mass: MusicAssistant,
    provider: Any,
    session: aiohttp.ClientSession,
) -> None:
    """With the frame feed setting off the stream is not served."""
    await mass.config.save_provider_config(DOMAIN, {"flag_frame_feed": "off"}, provider.instance_id)
    reloaded = mass.get_provider(DOMAIN)
    assert reloaded is not None
    user = await mass.webserver.auth.create_user("switched off")
    address = mass.webserver.provider_pages.create_address(
        user.user_id, reloaded, Scope.PLAYERS_READ
    )
    async with session.get(f"{mass.webserver.base_url}/{address}stream") as response:
        assert response.status == 404


def _records(body: bytes) -> list[tuple[int, bytes]]:
    """Split a polled body into its records."""
    records = []
    offset = 0
    while offset < len(body):
        kind, length = struct.unpack_from("<BI", body, offset)
        records.append((kind, body[offset + 5 : offset + 5 + length]))
        offset += 5 + length
    return records


async def _poll(
    session: aiohttp.ClientSession, page: str, stream_id: str | None = None, after: int = 0
) -> tuple[int, list[tuple[int, bytes]]]:
    """Poll, or open a polled session, and return the status and the records."""
    params = {"stream": stream_id, "after": str(after)} if stream_id else {}
    async with session.get(page + "poll", params=params) as response:
        return response.status, _records(await response.read())


def _revision(records: list[tuple[int, bytes]]) -> int:
    """Return the revision a polled body leads with."""
    kind, payload = records[0]
    assert kind == REVISION_RECORD
    return int(payload)


async def _poll_until(
    session: aiohttp.ClientSession, page: str, stream_id: str, after: int, wanted: str
) -> tuple[int, list[dict[str, Any]], list[bytes]]:
    """Poll until a message of a type arrives; return the revision, texts and frames seen."""
    texts: list[dict[str, Any]] = []
    frames: list[bytes] = []
    for _ in range(100):
        status, records = await _poll(session, page, stream_id, after)
        if status == 200:
            after = _revision(records)
            texts += [loads(p) for kind, p in records if kind == TEXT_RECORD]
            frames += [p for kind, p in records if kind == BINARY_RECORD]
            if any(text["type"] == wanted for text in texts):
                return after, texts, frames
        else:
            assert status == 204
        await asyncio.sleep(0.05)
    raise AssertionError(f"no {wanted}")


@pytest.mark.usefixtures("playing")
async def test_polled_session_carries_no_audio(
    new_page: PageFactory, session: aiohttp.ClientSession
) -> None:
    """A polled session opens with its id and hello and answers requests, but sends no audio."""
    page = await new_page("remote")
    status, records = await _poll(session, page)
    assert status == 200
    assert records[1][0] == OPEN_RECORD
    assert loads(records[2][1])["type"] == "hello"
    stream_id = records[1][1].decode()
    after = _revision(records)
    hello = {"type": "client/hello", "protocol": [2], "types": ["waveform"], "player": "fake"}
    assert await _post(session, page, stream_id, hello, {"type": "presets/list", "id": 3}) == 204
    after, texts, frames = await _poll_until(session, page, stream_id, after, "result")
    assert {"player", "status", "track"} <= {text["type"] for text in texts}
    assert all(frame[0] == 3 for frame in frames)
    await asyncio.sleep(0.3)
    status, records = await _poll(session, page, stream_id, after)
    assert status == 204 or all(kind != BINARY_RECORD or p[0] == 3 for kind, p in records[1:])
    assert await _post(session, page, stream_id, {"type": "presets/list", "id": 4}) == 204
    answered, _texts, _frames = await _poll_until(session, page, stream_id, after, "result")
    status, again = await _poll(session, page, stream_id, after)
    assert status == 200
    assert _revision(again) >= answered


async def test_polls_are_checked(new_page: PageFactory, session: aiohttp.ClientSession) -> None:
    """A poll must name a revision and come through its own page."""
    page = await new_page("poller")
    other = await new_page("other poller")
    _status, records = await _poll(session, page)
    stream_id = records[1][1].decode()
    async with session.get(page + "poll", params={"stream": stream_id}) as response:
        assert response.status == 400
    assert (await _poll(session, other, stream_id))[0] == 404
    assert (await _poll(session, page, "unknown"))[0] == 404
    stream, streamed = await _open(session, page)
    assert (await _poll(session, page, streamed))[0] == 400
    stream.response.close()


async def test_idle_polled_session_is_dropped(
    provider: Any,
    new_page: PageFactory,
    session: aiohttp.ClientSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A polled session whose viewer stops polling ends, and its id is forgotten."""
    relay_module = sys.modules[type(provider._relay).__module__]
    monkeypatch.setattr(relay_module, "POLL_IDLE_SECONDS", 0.2)
    relay = _relay(provider)
    page = await new_page("gone")
    _status, records = await _poll(session, page)
    stream_id = records[1][1].decode()
    hello = {"type": "client/hello", "protocol": [2], "types": []}
    assert await _post(session, page, stream_id, hello) == 204
    for _ in range(100):
        if not relay._streams and not relay._sessions:
            break
        await asyncio.sleep(0.05)
    assert not relay._streams
    assert not relay._sessions
    assert (await _poll(session, page, stream_id))[0] == 404


async def test_polling_setting_turns_the_poll_off(
    mass: MusicAssistant, provider: Any, session: aiohttp.ClientSession
) -> None:
    """With the polling setting off only the stream is served."""
    await mass.config.save_provider_config(
        DOMAIN, {"flag_frame_polling": "off"}, provider.instance_id
    )
    reloaded = mass.get_provider(DOMAIN)
    assert reloaded is not None
    user = await mass.webserver.auth.create_user("no polls")
    address = mass.webserver.provider_pages.create_address(
        user.user_id, reloaded, Scope.PLAYERS_READ
    )
    async with session.get(f"{mass.webserver.base_url}/{address}poll") as response:
        assert response.status == 404


async def test_poll_channel_bounds_what_it_holds() -> None:
    """Polls are paged, large artwork goes as none, and a viewer far behind is dropped."""
    channel = PollChannel()
    chunk = "x" * (MAX_POLL_BYTES // 3)
    for _ in range(4):
        await channel.send_text(chunk)
    first = channel.take(0)
    assert first is not None
    records = _records(first)
    assert len(records) == 3
    revision = _revision(records)
    assert revision == 2
    second = channel.take(revision)
    assert second is not None
    assert _revision(_records(second)) == 4
    assert channel.take(4) is None
    art = pack_artwork(7, "jpeg", b"\xff" * (MAX_POLLED_ARTWORK_BYTES + 1))
    await channel.send_bytes(art)
    small = pack_artwork(8, "jpeg", b"\xff\xd8")
    await channel.send_bytes(small)
    body = channel.take(4)
    assert body is not None
    assert [p for _, p in _records(body)[1:]] == [pack_artwork(7, None), small]
    for _ in range(100):
        with suppress(ConnectionResetError):
            await channel.send_text("y" * 100_000)
    assert channel.closed
    with pytest.raises(ConnectionResetError):
        await channel.send_text("late")


async def test_poll_replies_never_pass_the_cap(caplog: pytest.LogCaptureFixture) -> None:
    """No reply passes the cap: an oversized reply goes as a too_large error, anything else as none."""
    caplog.set_level(logging.WARNING)
    channel = PollChannel(logging.getLogger("physualizer-test"))
    await channel.send_text(
        dumps({"type": "result", "id": "r7", "ok": True, "data": "x" * 400_000}).decode()
    )
    await channel.send_text(dumps({"type": "presets/changed", "padding": "y" * 400_000}).decode())
    await channel.send_bytes(bytes((9,)) + b"z" * MAX_POLL_BYTES)
    body = channel.take(0)
    assert body is not None
    assert len(body) <= MAX_POLL_BYTES
    records = _records(body)
    assert [kind for kind, _ in records] == [REVISION_RECORD, TEXT_RECORD]
    assert loads(records[1][1]) == {
        "type": "result",
        "id": "r7",
        "ok": False,
        "error": {"code": "too_large", "message": "This is too large to send over Remote Access"},
    }
    assert sum("Not sent to a polling display" in r.getMessage() for r in caplog.records) == 3
    revision = _revision(records)
    for size in (MAX_POLL_BYTES // 2, MAX_POLL_BYTES // 2, MAX_POLL_BYTES - 64, 10, 20):
        await channel.send_text("w" * size)
    while (reply := channel.take(revision)) is not None:
        assert len(reply) <= MAX_POLL_BYTES
        revision = _revision(_records(reply))
    assert revision == channel.revision
