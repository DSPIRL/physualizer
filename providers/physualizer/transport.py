"""
Transports a viewer session runs over: the WebSocket, or the stream pair of the app's frame.

The stream pair is for the Music Assistant app's provider-page frame, which can not open a
WebSocket but whose ``fetch`` the app relays, streamed responses included. The viewer reads
one long streamed GET of length-prefixed records and posts its own messages in batches.

Over Remote Access the app relays whole responses only, so the frame polls instead: each GET
returns the records after the revision it names, led by a revision record, or 204 when there
are none. A polled session carries no audio, and artwork only while it is small.
"""

from __future__ import annotations

import asyncio
import logging
import struct
from collections import deque
from contextlib import suppress
from typing import TYPE_CHECKING, Any, Protocol

from aiohttp import WSMsgType, web
from orjson import loads

from .protocol import ARTWORK_KIND, ArtworkFrame, pack_artwork, result_error, unpack

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

STREAM_CONTENT_TYPE = "application/vnd.physualizer.stream"
RECORD_HEADER = struct.Struct("<BI")
CLOSE_HEADER = struct.Struct("<H")
KEEPALIVE_RECORD = 0
TEXT_RECORD = 1
BINARY_RECORD = 2
CLOSE_RECORD = 3
OPEN_RECORD = 4
REVISION_RECORD = 5
MAX_RECORD_BYTES = 1024 * 1024
MAX_POLL_BYTES = 256 * 1024
MAX_POLL_BACKLOG = 2 * 1024 * 1024
MAX_POLLED_ARTWORK_BYTES = 192 * 1024
REVISION_RESERVE = 32
MAX_POLLED_RECORD_BYTES = MAX_POLL_BYTES - REVISION_RESERVE
TOO_LARGE_TEXT = "This is too large to send over Remote Access"
INBOX_MESSAGES = 64
NORMAL_CLOSE = 1000


def parse_message(raw: Any) -> dict[str, Any]:
    """Return a JSON object message, or an empty dict for anything else."""
    with suppress(ValueError, TypeError):
        data = loads(raw)
        if isinstance(data, dict):
            return data
    return {}


def record(kind: int, payload: bytes = b"") -> bytes:
    """
    Return one record of the stream.

    :param kind: The record kind.
    :param payload: The record's body.
    """
    return RECORD_HEADER.pack(kind, len(payload)) + payload


def close_record(code: int, reason: str) -> bytes:
    """
    Return the record that ends a stream the way a WebSocket close frame would.

    :param code: The close code.
    :param reason: A short human-readable reason.
    """
    return record(CLOSE_RECORD, CLOSE_HEADER.pack(code) + reason.encode()[:123])


class Channel(Protocol):
    """What a viewer session needs from its transport."""

    carries_audio: bool

    @property
    def closed(self) -> bool:
        """Return whether the transport has closed."""

    async def send_text(self, text: str) -> None:
        """Send a text message."""

    async def send_bytes(self, data: bytes) -> None:
        """Send a binary frame."""

    async def close(self, code: int = NORMAL_CLOSE, reason: str = "") -> None:
        """Close the transport, telling the viewer why."""

    def messages(self) -> AsyncIterator[dict[str, Any]]:
        """Yield the viewer's messages until it leaves."""


class WebSocketChannel:
    """A session's WebSocket."""

    carries_audio = True

    def __init__(self, ws: web.WebSocketResponse) -> None:
        """
        Initialize the channel.

        :param ws: The prepared WebSocket.
        """
        self.ws = ws

    @property
    def closed(self) -> bool:
        """Return whether the WebSocket has closed."""
        return self.ws.closed

    async def send_text(self, text: str) -> None:
        """Send a text frame."""
        await self.ws.send_str(text)

    async def send_bytes(self, data: bytes) -> None:
        """Send a binary frame."""
        await self.ws.send_bytes(data)

    async def close(self, code: int = NORMAL_CLOSE, reason: str = "") -> None:
        """Close the WebSocket."""
        await self.ws.close(code=code, message=reason.encode())

    async def messages(self) -> AsyncIterator[dict[str, Any]]:
        """Yield the text messages of the WebSocket."""
        async for msg in self.ws:
            if msg.type == WSMsgType.TEXT:
                yield parse_message(msg.data)


class PostedChannel:
    """A channel whose viewer posts its messages, which wait in an inbox."""

    def __init__(self) -> None:
        """Initialize the inbox."""
        self.inbox: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue(INBOX_MESSAGES)
        self._closed = False

    @property
    def closed(self) -> bool:
        """Return whether the channel has ended."""
        return self._closed

    def accept(self, batch: list[dict[str, Any]]) -> bool:
        """
        Put posted messages in the inbox, all or none.

        :param batch: The messages of one post.
        :return: Whether they fit.
        """
        if self.closed or self.inbox.maxsize - self.inbox.qsize() < len(batch):
            return False
        for item in batch:
            self.inbox.put_nowait(item)
        return True

    async def messages(self) -> AsyncIterator[dict[str, Any]]:
        """Yield the posted messages until the channel ends."""
        while not self.closed:
            item = await self.inbox.get()
            if item is None:
                return
            yield item

    def _shut(self) -> None:
        """Mark the channel ended and wake the message loop."""
        if self._closed:
            return
        self._closed = True
        if self.inbox.full():
            self.inbox.get_nowait()
        self.inbox.put_nowait(None)


class StreamChannel(PostedChannel):
    """A session's streamed response, with the messages the viewer posts in an inbox."""

    carries_audio = True

    def __init__(self, response: web.StreamResponse, request: web.Request) -> None:
        """
        Initialize the channel.

        :param response: The prepared streamed response.
        :param request: The request the response answers.
        """
        super().__init__()
        self.response = response
        self.request = request
        self._lock = asyncio.Lock()

    @property
    def closed(self) -> bool:
        """Return whether the stream has ended."""
        transport = self.request.transport
        return self._closed or transport is None or transport.is_closing()

    async def send_text(self, text: str) -> None:
        """Send a text message."""
        await self._write(record(TEXT_RECORD, text.encode()))

    async def send_bytes(self, data: bytes) -> None:
        """Send a binary frame."""
        await self._write(record(BINARY_RECORD, data))

    async def send_open(self, stream_id: str) -> None:
        """Tell the viewer the id its posts must name."""
        await self._write(record(OPEN_RECORD, stream_id.encode()))

    async def keepalive(self) -> None:
        """Write an empty record, which finds out whether the viewer is still there."""
        await self._write(record(KEEPALIVE_RECORD))

    async def close(self, code: int = NORMAL_CLOSE, reason: str = "") -> None:
        """End the stream with a close record."""
        if self.closed:
            self._shut()
            return
        with suppress(ConnectionError, RuntimeError):
            await self._write(close_record(code, reason))
        self._shut()

    async def _write(self, data: bytes) -> None:
        """Write to the stream, or raise ConnectionError once it is gone."""
        if self.closed:
            self._shut()
            raise ConnectionResetError("The viewer left")
        async with self._lock:
            try:
                await self.response.write(data)
            except (ConnectionError, RuntimeError) as err:
                self._shut()
                raise ConnectionResetError("The viewer left") from err


class PollChannel(PostedChannel):
    """A session the viewer polls for, holding each record until a poll is past its revision."""

    carries_audio = False

    def __init__(self, logger: logging.Logger | None = None) -> None:
        """
        Initialize the channel.

        :param logger: Where to say why a record was not sent.
        """
        super().__init__()
        self.logger = logger
        self.revision = 0
        self.polled = asyncio.Event()
        self._outbox: deque[tuple[int, bytes]] = deque()
        self._backlog = 0

    async def send_text(self, text: str) -> None:
        """Send a text message, with a reply too large to poll for sent as a too_large error."""
        data = record(TEXT_RECORD, text.encode())
        if len(data) > MAX_POLLED_RECORD_BYTES:
            data = self._refuse(text, len(data))
        if data:
            self._put(data)

    async def send_bytes(self, data: bytes) -> None:
        """Send a binary frame, with artwork too large to poll for sent as no artwork."""
        if data[:1] == bytes((ARTWORK_KIND,)) and len(data) > MAX_POLLED_ARTWORK_BYTES:
            artwork = unpack(data)
            data = pack_artwork(
                artwork.artwork_id if isinstance(artwork, ArtworkFrame) else 0, None
            )
        framed = record(BINARY_RECORD, data)
        if len(framed) > MAX_POLLED_RECORD_BYTES:
            self._log_refused(len(framed))
            return
        self._put(framed)

    async def send_open(self, stream_id: str) -> None:
        """Tell the viewer the id its polls and posts must name."""
        self._put(record(OPEN_RECORD, stream_id.encode()))

    async def close(self, code: int = NORMAL_CLOSE, reason: str = "") -> None:
        """End the session, leaving the close record for the next poll."""
        if not self._closed:
            self._put(close_record(code, reason))
        self._shut()

    def take(self, after: int) -> bytes | None:
        """
        Return the records after a revision, led by the revision of the last, or None.

        :param after: The revision the viewer has read up to.
        """
        self.polled.set()
        while self._outbox and self._outbox[0][0] <= after:
            self._backlog -= len(self._outbox.popleft()[1])
        parts: list[bytes] = []
        size = 0
        last = after
        for revision, data in self._outbox:
            if size + len(data) > MAX_POLLED_RECORD_BYTES:
                break
            parts.append(data)
            size += len(data)
            last = revision
        if not parts:
            return None
        return record(REVISION_RECORD, str(last).encode()) + b"".join(parts)

    @property
    def drained(self) -> bool:
        """Return whether every record has been read."""
        return not self._outbox

    def _refuse(self, text: str, size: int) -> bytes:
        """Return the too_large error for an oversized reply, or nothing for another message."""
        self._log_refused(size)
        with suppress(ValueError):
            sent = loads(text)
            if isinstance(sent, dict) and sent.get("type") == "result":
                return record(
                    TEXT_RECORD, result_error(sent.get("id"), "too_large", TOO_LARGE_TEXT).encode()
                )
        return b""

    def _log_refused(self, size: int) -> None:
        """Say why a record was not sent."""
        if self.logger is not None:
            self.logger.warning(
                "Not sent to a polling display: %d bytes, over the %d-byte limit of a poll",
                size,
                MAX_POLLED_RECORD_BYTES,
            )

    def _put(self, data: bytes) -> None:
        """Hold a record for the next poll, ending a session whose viewer falls too far behind."""
        if self._closed:
            raise ConnectionResetError("The viewer left")
        self.revision += 1
        self._outbox.append((self.revision, data))
        self._backlog += len(data)
        if self._backlog > MAX_POLL_BACKLOG:
            self._shut()
            raise ConnectionResetError("The viewer polls too slowly")
