"""
Relay of the visualizer taps to Physualizer viewers over WebSocket, protocol version 2.

A connection opens with ``{"type": "auth", "token": ...}`` on the provider's own route; a
provider page or Home Assistant Ingress connection is already authenticated and skips it.
The server then sends ``hello``; the client answers ``client/hello`` with the protocol
versions it speaks, the visualizer ``types`` it takes and, optionally, the player to show.
Audio follows as binary frames.
Preset requests (``presets/*``, ``favourites/set``, ``display/*``) carry an ``id`` and are
answered with a ``result`` of the same id. With the ``players`` extension, ``players/list``
returns the players the user may view and ``player/select`` moves the viewer onto one of them,
or back to following playback.

The provider page also serves the same session over a streamed response and posts, for the
app's frame, which can not open a WebSocket, or over polls and posts where the app can not
stream either, as over Remote Access (see transport.py).
"""

from __future__ import annotations

import asyncio
import logging
import re
import secrets
from contextlib import suppress
from typing import TYPE_CHECKING, Any

from aiohttp import WSMsgType, web
from music_assistant_models.auth import Scope
from music_assistant_models.enums import PlaybackState
from orjson import JSONDecodeError, loads

from music_assistant.controllers.webserver.helpers.auth_middleware import (
    get_authenticated_user,
    has_player_access,
    has_scope,
    is_request_from_ingress,
)

from .config import display_defaults
from .protocol import (
    AUTH_FAILED_CODE,
    CLIENT_MESSAGES,
    DISPLAY_RESET_EXTENSION,
    EXTENSIONS,
    FEATURE_EXTENSIONS,
    HANDSHAKE_TIMEOUT_CODE,
    PLAYER_REQUEST_TYPES,
    PLAYERS_EXTENSION,
    PROTOCOL_MISMATCH_CODE,
    REQUEST_TYPES,
    SUPPORTED_PROTOCOLS,
    WAVEFORM_TYPE,
    accepts,
    hello,
    message,
    request_id,
    result_error,
    result_ok,
)
from .store import Actor, PresetStore, StoreError
from .tap import TapManager, ViewerQueue, offered_features, server_now_us
from .transport import (
    NORMAL_CLOSE,
    STREAM_CONTENT_TYPE,
    Channel,
    PollChannel,
    PostedChannel,
    StreamChannel,
    WebSocketChannel,
    parse_message,
)

if TYPE_CHECKING:
    from collections.abc import Callable

    from music_assistant_models.auth import User

    from music_assistant.mass import MusicAssistant

    from .tap import Tap

HANDSHAKE_TIMEOUT = 10
STREAM_HELLO_SECONDS = 3
POLL_IDLE_SECONDS = 60
HEARTBEAT_SECONDS = 30
AUTO_PLAYER_POLL_SECONDS = 2.0
MAX_REPORTS = 20
MAX_REPORT_FIELDS = 16
MAX_REPORT_VALUE = 300
MAX_PENDING_REQUESTS = 8
REPORT_KEY = re.compile(r"[a-z][a-z0-9_]{0,31}")
SECRET_KEYS = ("token", "auth", "password", "secret", "cookie")
KEEPALIVE_SECONDS = 15
MAX_STREAMS_PER_USER = 8
MAX_POST_BYTES = 512 * 1024
MAX_POST_MESSAGES = 32


def trim(value: object) -> str:
    """Cap a viewer-reported value and flatten newlines, so it cannot forge log lines."""
    return str(value).replace("\n", " ").replace("\r", " ")[:MAX_REPORT_VALUE]


def report_fields(report: Any) -> dict[str, str]:
    """
    Return the loggable fields of a client report.

    Keys must be short identifiers, values scalars; anything that might carry a secret is
    dropped.

    :param report: The ``report`` field of a ``client/report`` message.
    """
    if not isinstance(report, dict):
        return {}
    fields: dict[str, str] = {}
    for key, value in report.items():
        if len(fields) >= MAX_REPORT_FIELDS:
            break
        if not isinstance(key, str) or not REPORT_KEY.fullmatch(key):
            continue
        if any(secret in key for secret in SECRET_KEYS):
            continue
        if value is None or isinstance(value, bool | int | float | str):
            fields[key] = trim(value)
    return fields


class Relay:
    """Serves viewer connections from the shared audio taps."""

    def __init__(
        self,
        mass: MusicAssistant,
        logger: logging.Logger,
        store: PresetStore,
        flags: Callable[[], dict[str, bool]] = dict,
        defaults: Callable[[], dict[str, Any] | None] = lambda: None,
    ) -> None:
        """
        Initialize the relay.

        :param mass: The Music Assistant instance.
        :param logger: The provider's logger.
        :param store: The preset store the viewers share.
        :param flags: Returns the feature flags the settings turn on or off.
        :param defaults: Returns the starting choices for every display, or None when off.
        """
        self.mass = mass
        self.logger = logger.getChild("relay")
        self.taps = TapManager(mass, logger)
        self.store = store
        self.flags = flags
        self.defaults = defaults
        self._sessions: set[Session] = set()
        self._streams: dict[str, tuple[str, Session]] = {}
        self._polls: set[asyncio.Task[None]] = set()

    async def close(self) -> None:
        """Close every viewer and tear down the taps."""
        for session in list(self._sessions):
            with suppress(Exception):
                await session.channel.close()
        for task in list(self._polls):
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        await self.taps.close()

    async def serve(self, request: web.Request, user: User | None) -> web.WebSocketResponse:
        """
        Run one viewer connection.

        :param request: The upgrade request.
        :param user: The user of an already authenticated page session, else None.
        """
        ws = web.WebSocketResponse(heartbeat=HEARTBEAT_SECONDS)
        await ws.prepare(request)
        auth: dict[str, Any] = {}
        if user is None and is_request_from_ingress(request):
            user = await get_authenticated_user(request)
            if user is None:
                await self._reject(request, ws, "Ingress authentication failed")
                return ws
        if user is None:
            authed = await self._authenticate(request, ws)
            if authed is None:
                return ws
            user, auth = authed
        session = Session(self, WebSocketChannel(ws), request, auth, user)
        self._sessions.add(session)
        try:
            await ws.send_str(
                hello(
                    server_now_us(),
                    session.username,
                    self.mass.version,
                    {"flags": self.flags(), "defaults": self.defaults()},
                    self.extensions(),
                )
            )
            await session.run()
        finally:
            self._sessions.discard(session)
            if not ws.closed:
                await ws.close()
        return ws

    async def serve_stream(self, request: web.Request, user: User, page: str) -> web.StreamResponse:
        """
        Run one viewer connection over a streamed response, for the app's frame.

        :param request: The streamed GET.
        :param user: The user of the page session.
        :param page: The page address the stream belongs to; posts must come through it too.
        """
        if self._too_many(user):
            return web.Response(status=429, text="Too many open displays")
        response = web.StreamResponse(
            headers={"Content-Type": STREAM_CONTENT_TYPE, "Cache-Control": "no-store"}
        )
        await response.prepare(request)
        channel = StreamChannel(response, request)
        stream_id = secrets.token_urlsafe(24)
        session = Session(self, channel, request, {}, user)
        session.hello_seconds = STREAM_HELLO_SECONDS
        self._streams[stream_id] = (page, session)
        self._sessions.add(session)
        keepalive = asyncio.create_task(_keep_alive(channel))
        try:
            await channel.send_open(stream_id)
            await channel.send_text(
                hello(
                    server_now_us(),
                    session.username,
                    self.mass.version,
                    {"flags": self.flags(), "defaults": self.defaults()},
                    self.extensions(),
                )
            )
            await session.run()
        except ConnectionError:
            pass
        finally:
            keepalive.cancel()
            with suppress(asyncio.CancelledError):
                await keepalive
            self._streams.pop(stream_id, None)
            self._sessions.discard(session)
            await channel.close()
        return response

    async def poll(self, request: web.Request, user: User, page: str) -> web.Response:
        """
        Open a polled session for the app's frame, or answer a poll of one.

        :param request: The GET; a poll names its ``stream`` and the revision it has read
            ``after``, an open names neither.
        :param user: The user of the page session.
        :param page: The page address the polls and posts must come through.
        """
        stream_id = request.query.get("stream")
        if stream_id is None:
            return await self._open_poll(request, user, page)
        entry = self._streams.get(stream_id)
        if entry is None or entry[0] != page or entry[1].user_id != str(user.user_id):
            return web.Response(status=404, text="No such stream")
        channel = entry[1].channel
        after = request.query.get("after", "")
        if not isinstance(channel, PollChannel) or not after.isdigit():
            return web.Response(status=400, text="A poll names the revision it has read")
        return self._poll_answer(stream_id, channel, int(after))

    async def _open_poll(self, request: web.Request, user: User, page: str) -> web.Response:
        """Start a polled session and answer with its opening records."""
        if self._too_many(user):
            return web.Response(status=429, text="Too many open displays")
        channel = PollChannel(self.logger)
        stream_id = secrets.token_urlsafe(24)
        session = Session(self, channel, request, {}, user)
        self._streams[stream_id] = (page, session)
        self._sessions.add(session)
        await channel.send_open(stream_id)
        await channel.send_text(
            hello(
                server_now_us(),
                session.username,
                self.mass.version,
                {"flags": self.flags(), "defaults": self.defaults()},
                self.extensions(),
            )
        )
        for run in (self._run_poll(session), self._expire_poll(stream_id, channel)):
            task = asyncio.create_task(run)
            self._polls.add(task)
            task.add_done_callback(self._polls.discard)
        return self._poll_answer(stream_id, channel, 0)

    def _poll_answer(self, stream_id: str, channel: PollChannel, after: int) -> web.Response:
        """Answer a poll with the records after a revision, 204 without any."""
        body = channel.take(after)
        if body is None:
            if channel.closed:
                self._streams.pop(stream_id, None)
                return web.Response(status=404, text="No such stream")
            return web.Response(status=204, headers={"Cache-Control": "no-store"})
        return web.Response(
            body=body, content_type=STREAM_CONTENT_TYPE, headers={"Cache-Control": "no-store"}
        )

    async def _run_poll(self, session: Session) -> None:
        """Run a polled session until it ends."""
        try:
            await session.run()
        except ConnectionError:
            pass
        finally:
            self._sessions.discard(session)
            await session.channel.close()

    async def _expire_poll(self, stream_id: str, channel: PollChannel) -> None:
        """Forget a polled session once its viewer stops polling."""
        try:
            with suppress(TimeoutError):
                while True:
                    channel.polled.clear()
                    await asyncio.wait_for(channel.polled.wait(), POLL_IDLE_SECONDS)
        finally:
            self._streams.pop(stream_id, None)
            await channel.close()

    def _too_many(self, user: User) -> bool:
        """Return whether a user has as many frame sessions open as one may."""
        user_id = str(user.user_id)
        open_streams = sum(1 for _, other in self._streams.values() if other.user_id == user_id)
        return open_streams >= MAX_STREAMS_PER_USER

    async def deliver(self, request: web.Request, user: User, page: str) -> web.Response:
        """
        Hand the messages a frame posts to its stream's session.

        :param request: The POST, naming its stream in the ``stream`` parameter.
        :param user: The user of the page session.
        :param page: The page address the post came through.
        """
        entry = self._streams.get(request.query.get("stream", ""))
        if entry is None or entry[0] != page or entry[1].user_id != str(user.user_id):
            return web.Response(status=404, text="No such stream")
        length = request.content_length
        if length is None or length > MAX_POST_BYTES:
            return web.Response(status=413, text="The post is too large")
        try:
            batch = loads(await request.read())
        except JSONDecodeError:
            return web.Response(status=400, text="The post is not JSON")
        if not isinstance(batch, list) or not 0 < len(batch) <= MAX_POST_MESSAGES:
            return web.Response(status=400, text="The post must be a list of messages")
        messages = [item if isinstance(item, dict) else {} for item in batch]
        channel = entry[1].channel
        if not isinstance(channel, PostedChannel) or not channel.accept(messages):
            return web.Response(status=429, text="The display sends too fast")
        return web.Response(status=204)

    async def actor(self, user_id: str) -> Actor:
        """
        Return who a request acts for, with the user's current role.

        :param user_id: The connected user's id.
        :raises StoreError: If the account was removed or disabled since it connected.
        """
        user = await self.mass.webserver.auth.get_user(user_id)
        if user is None:
            raise StoreError("forbidden", "Your Music Assistant account is disabled or removed")
        return Actor(
            user_id=str(user.user_id),
            name=str(user.display_name or user.username),
            admin=has_scope(user, Scope.ALL),
        )

    async def answer(self, actor: Actor, kind: str, data: dict[str, Any]) -> Any:
        """
        Run one preset request and return its reply's payload.

        :param actor: The user the request acts for.
        :param kind: The request type.
        :param data: The request.
        :raises StoreError: If the request fails.
        """
        store = self.store
        preset_id = data.get("preset_id")
        display_id = data.get("display_id")
        if kind == "presets/list":
            result: Any = store.list_presets(actor)
        elif kind == "presets/get":
            result = await store.get(actor, preset_id)
        elif kind == "presets/save":
            result = await store.save(actor, preset_id, data.get("preset"))
            self.broadcast(message("presets/changed", change="saved", id=result["id"]))
        elif kind == "presets/delete":
            await store.delete(actor, preset_id)
            self.broadcast(message("presets/changed", change="deleted", id=preset_id))
            result = {"id": preset_id}
        elif kind == "favourites/set":
            favourites = await store.set_favourite(actor, preset_id, data.get("favourite"))
            self.broadcast(message("favourites/changed", favourites=favourites), actor.user_id)
            result = {"favourites": favourites}
        elif kind == "display/get":
            defaults = display_defaults(self.defaults())
            result = {"display_id": display_id, "settings": store.display(display_id, defaults)}
        elif kind == "display/reset":
            defaults = display_defaults(self.defaults())
            settings = await store.reset_display(display_id, data.get("settings"), defaults)
            result = {"display_id": display_id, "settings": settings}
        else:
            defaults = display_defaults(self.defaults())
            settings = await store.set_display(display_id, data.get("settings"), defaults)
            result = {"display_id": display_id, "settings": settings}
        return result

    def broadcast(self, text: str, user_id: str | None = None) -> None:
        """
        Send a message to every greeted viewer, or to one user's viewers.

        :param text: The message.
        :param user_id: Only viewers of this user, when given.
        """
        for session in self._sessions:
            if session.greeted and (user_id is None or session.user_id == user_id):
                session.queue.push(text)

    async def _reject(self, request: web.Request, ws: web.WebSocketResponse, reason: str) -> None:
        """Log and close a connection that failed authentication."""
        self.logger.warning("Rejected viewer from %s: %s", request.remote, reason)
        await ws.close(code=AUTH_FAILED_CODE, message=reason.encode())

    async def _authenticate(
        self, request: web.Request, ws: web.WebSocketResponse
    ) -> tuple[User, dict[str, Any]] | None:
        """
        Read the auth message and validate its token.

        :param request: The upgrade request.
        :param ws: The prepared WebSocket.
        :return: The user and auth message, or None after closing the connection.
        """
        try:
            msg = await ws.receive(timeout=HANDSHAKE_TIMEOUT)
        except TimeoutError:
            await self._reject(request, ws, "Authentication timed out")
            return None
        data = parse_message(msg.data) if msg.type == WSMsgType.TEXT else {}
        token = data.get("token") if data.get("type") == "auth" else None
        if not isinstance(token, str) or not token:
            await self._reject(request, ws, "First message must be auth with a token")
            return None
        user = await self.mass.webserver.auth.authenticate_with_token(token)
        if user is None:
            await self._reject(request, ws, "Invalid or expired token")
            return None
        await ws.send_str(message("auth_ok"))
        return user, data

    def players_enabled(self) -> bool:
        """Return whether viewers may list and choose players."""
        return self.flags().get("player_picker", True)

    def extensions(self) -> tuple[str, ...]:
        """Return the optional features offered to viewers."""
        players = (PLAYERS_EXTENSION,) if self.players_enabled() else ()
        return (*EXTENSIONS, DISPLAY_RESET_EXTENSION, *offered_features(self.mass), *players)

    def may_view(self, user: User, player: Any) -> bool:
        """
        Return whether a user may view a player, as Music Assistant itself decides.

        The user's own browser or app counts as a player they may view, as it does for the
        server's own visualizer.

        :param user: The connected user.
        :param player: The player.
        """
        if not has_scope(user, Scope.PLAYERS_READ):
            return False
        player_id = str(player.player_id)
        return has_player_access(user, player_id, player) or self.own_private_player(
            user, player_id
        )

    def own_private_player(self, user: User, player_id: str) -> bool:
        """
        Return whether a player is the private player of one of the user's own clients.

        :param user: The connected user.
        :param player_id: The player's id.
        """
        for client in getattr(self.mass.webserver, "clients", ()):
            owner = getattr(client, "authenticated_user", None)
            if owner is None or owner.user_id != user.user_id:
                continue
            check = getattr(client, "is_own_private_player", None)
            if callable(check) and check(player_id):
                return True
        return False

    def queue_playing(self, player_id: str) -> bool:
        """Return whether a player's active queue is playing."""
        queue = self.mass.player_queues.get_active_queue(player_id)
        return queue is not None and queue.state == PlaybackState.PLAYING

    def is_playing(self, player_id: str) -> bool:
        """Return whether a player plays, from its queue or from a source of its own."""
        if self.queue_playing(player_id):
            return True
        player = self.mass.players.get_player(player_id)
        return getattr(player, "playback_state", None) == PlaybackState.PLAYING

    def viewable_players(self, user: User) -> list[dict[str, Any]]:
        """
        Return the enabled, available and shown players a user may view, by name.

        :param user: The connected user.
        """
        found = [
            {
                "player_id": str(player.player_id),
                "name": str(player.name),
                "playing": self.is_playing(str(player.player_id)),
            }
            for player in self.mass.players
            if self.usable(user, player) and not getattr(player, "hide_in_ui", False)
        ]
        return sorted(found, key=lambda entry: (entry["name"].casefold(), entry["player_id"]))

    def playing_count(self, user: User) -> int:
        """
        Return how many players the user may view are playing, hidden ones too, as any can be followed.

        :param user: The connected user.
        """
        return sum(
            1
            for player in self.mass.players
            if self.usable(user, player) and self.is_playing(str(player.player_id))
        )

    def usable(self, user: User, player: Any) -> bool:
        """
        Return whether a player is enabled and available, and the user may view it.

        :param user: The connected user.
        :param player: The player.
        """
        return (
            bool(getattr(player, "enabled", True))
            and bool(getattr(player, "available", True))
            and self.may_view(user, player)
        )

    def resolve_player(self, query: str | None, user: User) -> str | None:
        """
        Return the id of the player to show, among those the user may view.

        :param query: The player the viewer asked for; without one, whichever player is playing,
            one that plays a queue before one that plays a source of its own.
        :param user: The connected user.
        """
        if query:
            player = self.mass.players.get_player(query)
            if player is None or not self.usable(user, player):
                return None
            return str(player.player_id)
        for playing in (self.queue_playing, self.is_playing):
            for player in self.mass.players:
                if playing(str(player.player_id)) and self.usable(user, player):
                    return str(player.player_id)
        return None

    def player_name(self, player_id: str) -> str:
        """Return a player's display name."""
        player = self.mass.players.get_player(player_id)
        return str(player.name) if player is not None else player_id

    def log_report(self, source: str, fields: dict[str, str]) -> None:
        """
        Write a viewer's capability or error report to the server log.

        :param source: Who sent it, for telling displays apart.
        :param fields: The trimmed report fields.
        """
        failed = bool(fields.get("error")) or fields.get("webgl2") == "False"
        summary = " ".join(f"{key}={value}" for key, value in sorted(fields.items()))
        self.logger.log(
            logging.WARNING if failed else logging.INFO,
            "Viewer report from %s: %s",
            trim(source),
            summary,
        )


class Session:
    """One viewer's connection after authentication."""

    def __init__(
        self,
        relay: Relay,
        channel: Channel,
        request: web.Request,
        auth: dict[str, Any],
        user: User,
    ) -> None:
        """
        Initialize the session.

        :param relay: The relay serving it.
        :param channel: The viewer's transport.
        :param request: The upgrade request.
        :param auth: The auth message, empty when the connection skipped it.
        :param user: The connected user.
        """
        self.relay = relay
        self.channel = channel
        self.request = request
        self.auth = auth
        self.user = user
        self.username = str(user.username)
        self.user_id = str(user.user_id)
        self.requests: set[asyncio.Task[None]] = set()
        self.queue = ViewerQueue()
        self.tap: Tap | None = None
        self.auto = False
        self.playing: int | None = None
        self.reports = 0
        self.greeted = False
        self.hello_seconds: float = HANDSHAKE_TIMEOUT
        self._tasks: list[asyncio.Task[None]] = []
        self._moving = asyncio.Lock()
        self._arrivals = 0
        self._selection = 0

    async def run(self) -> None:
        """Answer the viewer's messages until it leaves, streaming once it has said hello."""
        self._tasks.append(asyncio.create_task(self._pump()))
        self._tasks.append(asyncio.create_task(self._expect_hello()))
        try:
            async for data in self.channel.messages():
                kind = data.get("type")
                if kind == "client/goodbye":
                    break
                await self._handle(kind, data)
        finally:
            for task in [*self._tasks, *self.requests]:
                task.cancel()
            for task in [*self._tasks, *self.requests]:
                with suppress(asyncio.CancelledError, ConnectionError, RuntimeError):
                    await task
            await self._detach()

    async def _handle(self, kind: Any, data: dict[str, Any]) -> None:
        """Answer one text message."""
        if kind == "client/time":
            received = server_now_us()
            client_us = data.get("client_us")
            if isinstance(client_us, int | float):
                self.queue.push(
                    message(
                        "server/time",
                        client_us=client_us,
                        received_us=received,
                        sent_us=server_now_us(),
                    )
                )
        elif kind == "client/hello" and not self.greeted:
            await self._greet(data)
        elif kind == "client/report":
            self._report(data.get("report"))
        elif kind in REQUEST_TYPES or kind in PLAYER_REQUEST_TYPES:
            self._start_request(kind, data)
        elif kind not in CLIENT_MESSAGES and (rid := request_id(data.get("id"))) is not None:
            self.queue.push(
                result_error(rid, "unsupported", "This server does not know that request")
            )

    def _start_request(self, kind: str, data: dict[str, Any]) -> None:
        """Answer a preset request in the background, a bounded number at a time."""
        rid = request_id(data.get("id"))
        if rid is None:
            self.queue.push(result_error(None, "bad_request", "A request needs an id"))
            return
        if len(self.requests) >= MAX_PENDING_REQUESTS:
            self.queue.push(result_error(rid, "busy", "Too many requests at once"))
            return
        task = asyncio.create_task(self._request(rid, kind, data))
        self.requests.add(task)
        task.add_done_callback(self.requests.discard)

    async def _request(self, rid: str | int, kind: str, data: dict[str, Any]) -> None:
        """Run one preset request and queue its result."""
        try:
            if kind in PLAYER_REQUEST_TYPES:
                payload = await self._player_request(kind, data)
            else:
                actor = await self.relay.actor(self.user_id)
                payload = await asyncio.shield(self.relay.answer(actor, kind, data))
        except StoreError as err:
            self.queue.push(result_error(rid, err.code, err.message, **err.details))
        except asyncio.CancelledError:
            raise
        except Exception:
            self.relay.logger.exception("Preset request %s failed", kind)
            self.queue.push(result_error(rid, "internal", "The server failed to answer"))
        else:
            self.queue.push(result_ok(rid, payload))

    async def _player_request(self, kind: str, data: dict[str, Any]) -> Any:
        """
        List the players the user may view, or move the viewer onto one of them.

        :param kind: ``players/list`` or ``player/select``.
        :param data: The request; ``player/select`` names a ``player_id``, or none to follow.
        :raises StoreError: If players can not be chosen, the player can not be viewed, or a
            later choice came first.
        """
        if kind == "player/select":
            self._arrivals += 1
        ticket = self._arrivals
        if not self.relay.players_enabled():
            raise StoreError("unsupported", "Choosing a player is turned off")
        if not self.greeted:
            raise StoreError("bad_request", "Say hello first")
        user = await self._refresh_user()
        if user is None:
            raise StoreError("forbidden", "Your Music Assistant account is disabled or removed")
        if kind == "players/list":
            return {"players": self.relay.viewable_players(user)}
        query = data.get("player_id")
        if query is None or query == "":
            self._selection = max(self._selection, ticket)
            async with self._moving:
                self._still_chosen(ticket)
                self.auto = True
                self.playing = None
                player_id = self.relay.resolve_player(None, user)
                if player_id is not None and (self.tap is None or self.tap.player_id != player_id):
                    await self._attach(player_id)
                self._count_playing(user)
            return {"player_id": None}
        player_id = self.relay.resolve_player(query, user) if isinstance(query, str) else None
        if player_id is None:
            about = {"player_id": query} if isinstance(query, str) else {}
            raise StoreError("no_player", "No such player", **about)
        self._selection = max(self._selection, ticket)
        async with self._moving:
            self._still_chosen(ticket)
            self.auto = False
            if self.tap is None or self.tap.player_id != player_id:
                await self._attach(player_id)
        return {"player_id": player_id, "name": self.relay.player_name(player_id)}

    def _still_chosen(self, ticket: int) -> None:
        """
        Refuse a player choice that a later one came after, so the last one the viewer sent wins.

        :param ticket: The number of choices the viewer had sent with this one.
        :raises StoreError: If the viewer sent another valid choice since.
        """
        if ticket != self._selection:
            raise StoreError("superseded", "Another player was chosen since")

    async def _expect_hello(self) -> None:
        """Close a connection that does not say hello in time."""
        await asyncio.sleep(self.hello_seconds)
        if not self.greeted:
            await self.channel.close(HANDSHAKE_TIMEOUT_CODE, "No client/hello")

    async def _greet(self, data: dict[str, Any]) -> None:
        """Agree on a protocol version and attach the viewer to its player."""
        version = accepts(data.get("protocol"))
        if version is None:
            supported = list(SUPPORTED_PROTOCOLS)
            self.relay.logger.warning(
                "Viewer speaks protocol %s, the provider speaks %s",
                trim(data.get("protocol")),
                supported,
            )
            await self.channel.send_text(
                message(
                    "error",
                    code="protocol",
                    supported=supported,
                    server_version=self.relay.mass.version,
                    message="Unsupported protocol version",
                )
            )
            await self.channel.close(PROTOCOL_MISMATCH_CODE, "Unsupported protocol")
            return
        self.greeted = True
        types = data.get("types")
        audio = self.channel.carries_audio and (
            not isinstance(types, list) or WAVEFORM_TYPE in types
        )
        types = (
            {kind for kind in types if isinstance(kind, str)} if isinstance(types, list) else set()
        )
        self.queue.audio = audio
        self.queue.features = (
            frozenset(types) & frozenset(FEATURE_EXTENSIONS) if audio else frozenset()
        )
        query = self.request.query.get("player") or data.get("player") or self.auth.get("player")
        query = query if isinstance(query, str) and query else None
        self.auto = query is None
        player_id = self.relay.resolve_player(query, self.user)
        if player_id is not None:
            async with self._moving:
                await self._attach(player_id)
        elif self.auto:
            self.queue.push(message("status", state="no_player"))
        else:
            self.queue.push(
                message("error", code="no_player", message="No such player", player_id=query)
            )
        self._count_playing(self.user)
        self._tasks.append(asyncio.create_task(self._follow_playing()))

    async def _attach(self, player_id: str) -> None:
        """Move the viewer onto a player's tap."""
        await self._detach()
        tap = await self.relay.taps.acquire(player_id)
        self.tap = tap
        self.queue.push(
            message("player", player_id=player_id, name=self.relay.player_name(player_id))
        )
        self.relay.taps.attach(tap, self.queue)

    async def _detach(self) -> None:
        """Leave the current tap, ending the viewer's stream on it."""
        tap = self.tap
        if tap is None:
            return
        self.tap = None
        self.relay.taps.detach(tap, self.queue)
        if tap.streaming:
            self.queue.push(message("stream/end", generation=tap.generation))

    async def _follow_playing(self) -> None:
        """
        Without a named player, switch to whichever player plays once the current one stops.

        With one, tell the viewer when that player is gone or no longer visible to the user.
        """
        while True:
            await asyncio.sleep(AUTO_PLAYER_POLL_SECONDS)
            user = await self._refresh_user()
            async with self._moving:
                await self._follow_once(user)

    async def _follow_once(self, user: User | None) -> None:
        """Check a chosen player, or move a follower onto whichever player plays now."""
        if not self.auto:
            await self._check_chosen(user)
            return
        self._count_playing(user)
        if self.tap is not None and not self._viewable(self.tap.player_id, user):
            await self._detach()
            self.queue.push(message("status", state="no_player"))
        if user is None or (self.tap is not None and self.relay.queue_playing(self.tap.player_id)):
            return
        player_id = self.relay.resolve_player(None, user)
        if player_id is not None and (self.tap is None or player_id != self.tap.player_id):
            await self._attach(player_id)

    def _count_playing(self, user: User | None) -> None:
        """While following whichever player plays, tell the viewer how many players play."""
        if not self.auto or user is None:
            return
        playing = self.relay.playing_count(user)
        if playing != self.playing:
            self.playing = playing
            self.queue.push(message("playing", count=playing))

    async def _refresh_user(self) -> User | None:
        """Look the connected user up again, so permission changes apply to this connection."""
        user = await self.relay.mass.webserver.auth.get_user(self.user_id)
        if user is not None:
            self.user = user
        return user

    def _viewable(self, player_id: str, user: User | None) -> bool:
        """Return whether the user still exists and may view a player."""
        return user is not None and self.relay.resolve_player(player_id, user) is not None

    async def _check_chosen(self, user: User | None) -> None:
        """Detach from a chosen player that was removed or that the user may no longer view."""
        tap = self.tap
        if tap is None or self._viewable(tap.player_id, user):
            return
        await self._detach()
        self.queue.push(
            message("error", code="no_player", message="No such player", player_id=tap.player_id)
        )

    def _report(self, report: Any) -> None:
        """Log a client report, a bounded number of times per connection."""
        self.reports += 1
        if self.reports > MAX_REPORTS:
            return
        fields = report_fields(report)
        if fields:
            self.relay.log_report(f"{self.username}@{self.request.remote}", fields)

    async def _pump(self) -> None:
        """Send queued items to the viewer."""
        while True:
            item = await self.queue.get()
            if isinstance(item, str):
                await self.channel.send_text(item)
            else:
                await self.channel.send_bytes(item)


async def _keep_alive(channel: StreamChannel) -> None:
    """Write a keepalive now and then, which ends the stream once the viewer has gone."""
    with suppress(ConnectionError):
        while not channel.closed:
            await asyncio.sleep(KEEPALIVE_SECONDS)
            await channel.keepalive()
    await channel.close(NORMAL_CLOSE)
