"""
Transports a viewer session runs over: the WebSocket, or the stream pair of the app's frame.

The stream pair is for the Music Assistant app's provider-page frame, which can not open a
WebSocket but whose ``fetch`` the app relays, streamed responses included. The viewer reads
one long streamed GET of length-prefixed records and posts its own messages in batches.
"""

from __future__ import annotations

import asyncio
import struct
from contextlib import suppress
from typing import TYPE_CHECKING, Any, Protocol

from aiohttp import WSMsgType, web
from orjson import loads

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
MAX_RECORD_BYTES = 1024 * 1024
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


class StreamChannel:
    """A session's streamed response, with the messages the viewer posts in an inbox."""

    carries_audio = True

    def __init__(self, response: web.StreamResponse, request: web.Request) -> None:
        """
        Initialize the channel.

        :param response: The prepared streamed response.
        :param request: The request the response answers.
        """
        self.response = response
        self.request = request
        self.inbox: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue(INBOX_MESSAGES)
        self._closed = False
        self._lock = asyncio.Lock()

    @property
    def closed(self) -> bool:
        """Return whether the stream has ended."""
        transport = self.request.transport
        return self._closed or transport is None or transport.is_closing()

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

    async def messages(self) -> AsyncIterator[dict[str, Any]]:
        """Yield the posted messages until the stream ends."""
        while not self.closed:
            item = await self.inbox.get()
            if item is None:
                return
            yield item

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

    def _shut(self) -> None:
        """Mark the stream ended and wake the message loop."""
        if self._closed:
            return
        self._closed = True
        if self.inbox.full():
            self.inbox.get_nowait()
        self.inbox.put_nowait(None)
