"""Provider implementation for the Physualizer plugin."""

from __future__ import annotations

import asyncio
import json
import mimetypes
from pathlib import Path
from typing import TYPE_CHECKING, Any

from aiohttp import web

from music_assistant.controllers.webserver.helpers.auth_middleware import get_current_user
from music_assistant.models.plugin import PluginProvider

from .config import config_entries, flag_overrides, server_defaults
from .relay import Relay
from .store import PresetStore

if TYPE_CHECKING:
    from collections.abc import Callable

    from music_assistant_models.config_entries import ConfigEntry, ProviderConfig
    from music_assistant_models.enums import ProviderFeature
    from music_assistant_models.provider import ProviderManifest

    from music_assistant.mass import MusicAssistant

ROUTE = "/physualizer"
WWW = Path(__file__).parent / "www"
FRAMED_DOCUMENT = "page.html"
STREAM_PATH = "stream"
SEND_PATH = "send"
POLL_PATH = "poll"
FRAME_FEED_FLAG = "frame_feed"
FRAME_POLLING_FLAG = "frame_polling"
HEAD = b"<head>"
POLICY_ESCAPES = {"<": "\\u003c", ">": "\\u003e", "&": "\\u0026"}


class PhysualizerProvider(PluginProvider):
    """Relays the audio a player is playing to Physualizer viewers."""

    def __init__(
        self,
        mass: MusicAssistant,
        manifest: ProviderManifest,
        config: ProviderConfig,
        supported_features: set[ProviderFeature],
    ) -> None:
        """Initialize the provider."""
        super().__init__(mass, manifest, config, supported_features)
        self._unregister: list[Callable[[], None]] = []
        self.store = PresetStore(Path(mass.storage_path) / "physualizer", self.logger)
        self._relay = Relay(
            mass,
            self.logger,
            self.store,
            lambda: flag_overrides(self.config.get_value),
            lambda: server_defaults(self.config.get_value),
        )

    async def get_config_entries(self) -> tuple[ConfigEntry, ...]:
        """Return the display defaults and the feature flag settings."""
        return config_entries(self.config.get_value, self.store.preset_names())

    async def loaded_in_mass(self) -> None:
        """Register the viewer routes once the provider is loaded."""
        await super().loaded_in_mass()
        await self.store.load()
        webserver = self.mass.webserver
        self._unregister = [
            webserver.register_dynamic_route(f"{ROUTE}/ws", self._handle_route_ws, "GET"),
            webserver.register_dynamic_route(f"{ROUTE}/*", self._handle_route_static, "GET"),
        ]
        self.logger.info("Physualizer viewer available on %s/", ROUTE)

    async def unload(self, is_removed: bool = False) -> None:  # noqa: FBT001, FBT002
        """Unregister the viewer routes."""
        for unregister in self._unregister:
            unregister()
        self._unregister = []
        await self._relay.close()
        await super().unload(is_removed)

    async def handle_page_request(self, request: web.Request, path: str) -> web.StreamResponse:
        """
        Serve the Physualizer web app as this provider's page.

        :param request: The request to the page.
        :param path: The part of the address after the page's root.
        """
        if path in ("ws", STREAM_PATH, SEND_PATH, POLL_PATH):
            return await self._feed_request(request, path)
        if path == "" and _framed(request) and await asyncio.to_thread(_has_framed_document):
            return await _static_response(FRAMED_DOCUMENT, self._policy())
        return await _static_response(path, self._policy())

    async def _feed_request(self, request: web.Request, path: str) -> web.StreamResponse:
        """
        Serve the page's WebSocket, or the stream pair or polls of the app's frame, to its user.

        :param request: The request to the page.
        :param path: ``ws``, ``stream``, ``send`` or ``poll``.
        """
        user = get_current_user()
        if user is None:
            return web.Response(status=401)
        if path == "ws":
            return await self._relay.serve(request, user)
        if not self._frame_feed() or (path == POLL_PATH and not self._frame_polling()):
            return web.Response(status=404)
        routes = {
            (STREAM_PATH, "GET"): self._relay.serve_stream,
            (SEND_PATH, "POST"): self._relay.deliver,
            (POLL_PATH, "GET"): self._relay.poll,
        }
        handler = routes.get((path, request.method))
        if handler is None:
            return web.Response(status=405)
        return await handler(request, user, request.match_info.get("session", ""))

    def _frame_feed(self) -> bool:
        """Return whether the settings leave the app frame's stream transport on."""
        return flag_overrides(self.config.get_value).get(FRAME_FEED_FLAG, True)

    def _frame_polling(self) -> bool:
        """Return whether the settings let the app's frame poll where it can not stream."""
        return flag_overrides(self.config.get_value).get(FRAME_POLLING_FLAG, True)

    async def _handle_route_static(self, request: web.Request) -> web.StreamResponse:
        """Serve the web app on the provider's own route, for kiosk and bookmarked displays."""
        return await _static_response(request.path.removeprefix(ROUTE).lstrip("/"), self._policy())

    def _policy(self) -> dict[str, Any]:
        """Return the server policy a served page reads before its first frame."""
        return {
            "defaults": server_defaults(self.config.get_value),
            "flags": flag_overrides(self.config.get_value),
        }

    async def _handle_route_ws(self, request: web.Request) -> web.WebSocketResponse:
        """Serve the viewer WebSocket on the provider's own route; the first message is auth."""
        return await self._relay.serve(request, None)


def _framed(request: web.Request) -> bool:
    """
    Return whether the app fetches the page for its own frame rather than a tab navigating to it.

    :param request: The request to the page's root.
    """
    return request.headers.get("Sec-Fetch-Mode", "").lower() != "navigate"


def _has_framed_document() -> bool:
    """Return whether the single-file build of the web app exists."""
    return (WWW / FRAMED_DOCUMENT).is_file()


def policy_script(policy: dict[str, Any]) -> bytes:
    """
    Return the server policy as a JSON script element that no value can break out of.

    :param policy: The policy to embed.
    """
    text = json.dumps(policy, separators=(",", ":"))
    for char, escaped in POLICY_ESCAPES.items():
        text = text.replace(char, escaped)
    return f'<script type="application/json" id="server-policy">{text}</script>'.encode()


async def _static_response(path: str, policy: dict[str, Any]) -> web.StreamResponse:
    """
    Return a file of the built web app, or its index for the root, with the policy in documents.

    :param path: The path inside the web app.
    :param policy: The server policy to embed in each HTML document.
    """
    target = (WWW / (path or "index.html")).resolve()
    if not target.is_relative_to(WWW.resolve()) or not await asyncio.to_thread(target.is_file):
        return web.Response(status=404)
    content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    body = await asyncio.to_thread(target.read_bytes)
    if content_type != "text/html":
        return web.Response(body=body, content_type=content_type)
    body = body.replace(HEAD, HEAD + policy_script(policy), 1)
    return web.Response(body=body, content_type=content_type, headers={"Cache-Control": "no-store"})
