"""The provider page: the single-file document for the app's frame, the full app for a tab."""

import re
import sys
from collections.abc import AsyncGenerator
from pathlib import Path

import aiohttp
import pytest
from music_assistant_models.auth import Scope
from physualizer import provider

from music_assistant.mass import MusicAssistant
from tests import DOMAIN, REPOSITORY

FRAMED = "<!doctype html><title>framed</title>"
TAB = "<!doctype html><title>tab</title>"
BUILT_PAGE = REPOSITORY / "providers" / DOMAIN / "www" / provider.FRAMED_DOCUMENT


@pytest.fixture
async def www(mass: MusicAssistant, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Add the provider and have it serve the web app from a folder of stand-in documents."""
    await mass.config.setup_provider(DOMAIN)
    (tmp_path / "index.html").write_text(TAB)
    (tmp_path / provider.FRAMED_DOCUMENT).write_text(FRAMED)
    loaded = sys.modules[type(mass.get_provider(DOMAIN)).__module__]
    monkeypatch.setattr(loaded, "WWW", tmp_path)
    return tmp_path


@pytest.fixture
async def page_url(mass: MusicAssistant, www: Path) -> str:
    """Return a fresh address of the provider's page for a new user."""
    assert www.is_dir()
    user = await mass.webserver.auth.create_user("viewer")
    loaded = mass.get_provider(DOMAIN)
    assert loaded is not None
    address = mass.webserver.provider_pages.create_address(user.user_id, loaded, Scope.PLAYERS_READ)
    return f"{mass.webserver.base_url}/{address}"


@pytest.fixture
async def session() -> AsyncGenerator[aiohttp.ClientSession]:
    """Return an HTTP client."""
    async with aiohttp.ClientSession() as client:
        yield client


async def _get(session: aiohttp.ClientSession, url: str, mode: str | None) -> tuple[str, str]:
    """Return the body and content security policy of a page request in a fetch mode."""
    headers = {"Sec-Fetch-Mode": mode} if mode else {}
    async with session.get(url, headers=headers) as response:
        assert response.status == 200
        return await response.text(), ", ".join(response.headers.getall("Content-Security-Policy"))


async def test_frame_gets_single_file_document(
    page_url: str, session: aiohttp.ClientSession
) -> None:
    """The app's fetch of the page root, or a proxied one without fetch metadata, is framed."""
    for mode in ("cors", None):
        body, policy = await _get(session, page_url, mode)
        assert body == FRAMED
        assert "sandbox" in policy


async def test_tab_gets_full_app(page_url: str, session: aiohttp.ClientSession) -> None:
    """A tab that opens the page navigates to it and gets the multi-file app."""
    body, _policy = await _get(session, page_url, "navigate")
    assert body == TAB
    body, _policy = await _get(session, page_url + "index.html", "cors")
    assert body == TAB


async def test_frame_falls_back_to_full_app(
    www: Path, page_url: str, session: aiohttp.ClientSession
) -> None:
    """Without the single-file build the frame gets the multi-file app."""
    (www / provider.FRAMED_DOCUMENT).unlink()
    body, _policy = await _get(session, page_url, "cors")
    assert body == TAB


@pytest.mark.skipif(not BUILT_PAGE.is_file(), reason="the web app is not built")
def test_built_document_is_self_contained() -> None:
    """The built single-file document loads no script, style or font from elsewhere."""
    html = BUILT_PAGE.read_text()
    assert re.search(r"<script\b[^>]*\ssrc=", html, re.IGNORECASE) is None
    assert (
        re.search(r"<link\b[^>]*\srel=[\"']?(stylesheet|modulepreload)", html, re.IGNORECASE)
        is None
    )
    assert len(re.findall(r"<script\b", html, re.IGNORECASE)) == 1
    assert len(re.findall(r"</script", html, re.IGNORECASE)) == 1
    assert '<script type="module">' in html
