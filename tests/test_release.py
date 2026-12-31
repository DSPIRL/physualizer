"""Checks of the release script, which refuses a release the catalog or the owner would not ship."""

import importlib.util
import json
import shutil
from pathlib import Path
from types import ModuleType

import pytest

from tests import DOMAIN, REPOSITORY


def _load() -> ModuleType:
    """Import scripts/release.py, which is no package."""
    spec = importlib.util.spec_from_file_location("release", REPOSITORY / "scripts" / "release.py")
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


release = _load()


@pytest.fixture
def folder(tmp_path: Path) -> Path:
    """Return a release folder with the provider's manifest and a small built web app."""
    target = tmp_path / DOMAIN
    target.mkdir()
    shutil.copy2(REPOSITORY / "providers" / DOMAIN / "manifest.json", target / "manifest.json")
    for name in release.EXTRAS:
        shutil.copy2(REPOSITORY / name, target / name)
    (target / "www" / "assets").mkdir(parents=True)
    (target / "www" / "assets" / "app.js").write_text("console.log(1);\n", encoding="utf-8")
    for page in release.PAGES:
        body = (
            "<script>console.log(1);</script>"
            if page in release.INLINE_PAGES
            else '<script type="module" src="./assets/app.js"></script>'
        )
        (target / "www" / page).write_text(f"<!doctype html>{body}\n", encoding="utf-8")
    return target


def test_valid_release_passes(folder: Path) -> None:
    """A complete folder passes."""
    assert release.check(folder) == 0


def test_framed_page_must_be_inline(folder: Path) -> None:
    """The framed page fails when it loads a script by file."""
    (folder / "www" / "page.html").write_text(
        '<!doctype html><script type="module" src="./assets/app.js"></script>\n', encoding="utf-8"
    )
    assert release.check(folder) == 1


@pytest.mark.parametrize(
    ("name", "content"),
    [
        ("www/assets/app.js.map", "{}"),
        ("www/assets/leak.js", "const t = 'ghp_" + "a" * 36 + "';\n"),
        ("www/assets/jwt.js", "const t = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.x';\n"),
        (".data/settings.json", "{}"),
        ("__pycache__/x.cpython-314.pyc", "x"),
        ("presets/._tube-guy.physualizer.json", "x"),
        ("www/.DS_Store", "x"),
    ],
)
def test_unwanted_files_fail(folder: Path, name: str, content: str) -> None:
    """Source maps, tokens, server data and caches fail the release."""
    path = folder / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    assert release.check(folder) == 1


def test_missing_web_app_fails(folder: Path) -> None:
    """A release without the built web app fails."""
    shutil.rmtree(folder / "www")
    assert release.check(folder) == 1


def test_missing_asset_fails(folder: Path) -> None:
    """A page that loads a file the release does not hold fails."""
    (folder / "www" / "assets" / "app.js").unlink()
    assert release.check(folder) == 1


def test_manifest_version_fails(folder: Path) -> None:
    """The version comes from the tag, so a manifest that sets one fails."""
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    manifest["version"] = "0.1.0"
    (folder / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    assert release.check(folder) == 1


def test_tag_must_name_the_version() -> None:
    """A tag passes only when it names the version in pyproject.toml, with or without v."""
    current = release.project_version()
    assert release.version(f"v{current}") == 0
    assert release.version(current) == 0
    assert release.version("v9.9.9") == 1


def test_content_hash_ignores_caches(folder: Path) -> None:
    """The content hash, as the catalog computes it, skips caches."""
    before = release.content_hash(folder)
    (folder / "__pycache__").mkdir()
    (folder / "__pycache__" / "x.pyc").write_bytes(b"\0")
    assert release.content_hash(folder) == before
