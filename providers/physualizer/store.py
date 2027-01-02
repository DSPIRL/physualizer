"""
Server-side preset storage shared by every Physualizer display.

Bundled presets are read-only files shipped in the provider's ``presets`` folder. User
presets, favourites and display settings live under the server's storage path, written
atomically off the event loop. A preset body is opaque JSON apart from ``format`` and
``meta``; the web app validates the rest.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import re
import time
import unicodedata
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from orjson import JSONDecodeError, dumps, loads

if TYPE_CHECKING:
    import logging
    from collections.abc import Callable

BUNDLED_DIR = Path(__file__).parent / "presets"
SUFFIX = ".physualizer.json"
BUNDLED_PREFIX = "bundled:"
USER_PREFIX = "user:"
SUPPORTED_FORMAT = 1
MAX_PRESET_BYTES = 256 * 1024
MAX_USER_PRESETS = 2000
MAX_NAME = 120
MAX_TEXT = 200
MAX_TAGS = 16
MAX_TAG = 32
MAX_FAVOURITES = 500
MAX_DISPLAYS = 200
INTENSITIES = ("chill", "energetic", "high-flash")
SWITCH_MODES = ("manual", "timer", "track", "downbeat")
DISPLAY_ID = re.compile(r"[A-Za-z0-9_.:-]{1,64}")
MIN_TIMER_SECONDS = 5
MAX_TIMER_SECONDS = 3600
MAX_SYNC_OFFSET_MS = 5000
MAX_REF = 200
MAX_SLUG = 48
FALLBACK_SLUG = "preset"

DISPLAY_DEFAULTS: dict[str, Any] = {
    "mode": "manual",
    "timer_seconds": 60,
    "favourites_only": False,
    "sync_offset_ms": 0,
    "last_preset_id": None,
    "player_id": None,
}


class StoreError(Exception):
    """A preset request that failed, with a code the client can act on."""

    def __init__(self, code: str, message: str, **details: Any) -> None:
        """
        Initialize the error.

        :param code: A short machine-readable reason.
        :param message: A human-readable explanation.
        :param details: More fields for the client, such as the player it is about.
        """
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details


@dataclass(frozen=True)
class Actor:
    """The Music Assistant user a request acts for."""

    user_id: str
    name: str
    admin: bool


def preset_meta(body: Any) -> dict[str, Any]:
    """
    Check a preset's structure and return its metadata.

    :param body: The decoded preset.
    :raises StoreError: If the preset is not an object with a supported format and a name.
    """
    if not isinstance(body, dict):
        raise StoreError("invalid_preset", "A preset must be a JSON object")
    fmt = body.get("format")
    if not isinstance(fmt, int) or isinstance(fmt, bool) or fmt < 1:
        raise StoreError("invalid_preset", "A preset needs an integer format of at least 1")
    if fmt > SUPPORTED_FORMAT:
        raise StoreError(
            "unsupported_format",
            f"The preset uses format {fmt}; this server supports format {SUPPORTED_FORMAT}. "
            "Update the Physualizer plugin to use it.",
        )
    meta = body.get("meta")
    if not isinstance(meta, dict):
        raise StoreError("invalid_preset", "A preset needs a meta object")
    name = meta.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > MAX_NAME:
        raise StoreError("invalid_preset", f"meta.name must be text of 1 to {MAX_NAME} characters")
    return {"name": name.strip(), **_optional_meta(meta)}


def _optional_meta(meta: dict[str, Any]) -> dict[str, Any]:
    """Return a preset's checked optional metadata."""
    result: dict[str, Any] = {}
    for key in ("author", "licence"):
        value = meta.get(key)
        if value is None:
            continue
        if not isinstance(value, str) or len(value) > MAX_TEXT:
            raise StoreError("invalid_preset", f"meta.{key} must be text of up to {MAX_TEXT}")
        result[key] = value
    intensity = meta.get("intensity")
    if intensity is not None:
        if intensity not in INTENSITIES:
            raise StoreError("invalid_preset", f"meta.intensity must be one of {INTENSITIES}")
        result["intensity"] = intensity
    tags = meta.get("tags")
    if tags is not None:
        if (
            not isinstance(tags, list)
            or len(tags) > MAX_TAGS
            or not all(isinstance(tag, str) and 0 < len(tag) <= MAX_TAG for tag in tags)
        ):
            raise StoreError(
                "invalid_preset", f"meta.tags must be up to {MAX_TAGS} tags of {MAX_TAG} characters"
            )
        result["tags"] = list(tags)
    return result


def slug(name: str) -> str:
    """
    Return the readable part of a new preset's id: lowercase ASCII words joined by dashes.

    :param name: The preset's name.
    """
    ascii_name = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    words = re.findall(r"[a-z0-9]+", ascii_name.lower())
    result = ""
    for word in words:
        candidate = f"{result}-{word}" if result else word
        if len(candidate) > MAX_SLUG:
            if not result:
                result = word[:MAX_SLUG]
            break
        result = candidate
    return result or FALLBACK_SLUG


def unique_slug(base: str, taken: set[str]) -> str:
    """
    Return a slug not in use, adding ``-2``, ``-3`` and so on after a clash.

    :param base: The slug of the preset's name.
    :param taken: The slugs already in use.
    """
    if base not in taken:
        return base
    number = 2
    while True:
        suffix = f"-{number}"
        candidate = base[: MAX_SLUG - len(suffix)].rstrip("-") + suffix
        if candidate not in taken:
            return candidate
        number += 1


def encode_preset(body: Any) -> tuple[bytes, dict[str, Any]]:
    """
    Return a preset's stored bytes and metadata.

    :param body: The decoded preset.
    :raises StoreError: If the preset is too large or structurally invalid.
    """
    try:
        raw = dumps(body)
    except TypeError as err:
        raise StoreError("invalid_preset", "A preset must be plain JSON") from err
    if len(raw) > MAX_PRESET_BYTES:
        raise StoreError(
            "too_large", f"The preset is {len(raw)} bytes; the limit is {MAX_PRESET_BYTES}"
        )
    return raw, preset_meta(body)


def display_settings(current: dict[str, Any], changes: Any) -> dict[str, Any]:
    """
    Return display settings with validated changes applied.

    :param current: The stored settings.
    :param changes: The fields to change.
    :raises StoreError: If a field is unknown or out of range.
    """
    if not isinstance(changes, dict):
        raise StoreError("bad_request", "settings must be an object")
    result = {**DISPLAY_DEFAULTS, **current}
    for key, value in changes.items():
        if key == "mode":
            ok = value in SWITCH_MODES
        elif key == "timer_seconds":
            ok = _is_int(value) and MIN_TIMER_SECONDS <= value <= MAX_TIMER_SECONDS
        elif key == "favourites_only":
            ok = isinstance(value, bool)
        elif key == "sync_offset_ms":
            ok = _is_int(value) and abs(value) <= MAX_SYNC_OFFSET_MS
        elif key in {"last_preset_id", "player_id"}:
            ok = value is None or (isinstance(value, str) and 0 < len(value) <= MAX_REF)
        else:
            raise StoreError("bad_request", f"Unknown display setting {str(key)[:40]}")
        if not ok:
            raise StoreError("bad_request", f"Invalid value for {key}")
        result[key] = value
    return result


def _is_int(value: Any) -> bool:
    """Return whether a decoded JSON value is an integer."""
    return isinstance(value, int) and not isinstance(value, bool)


def write_atomic(path: Path, data: bytes) -> None:
    """
    Replace a file's content so readers see the old or the new content, never a part.

    :param path: The file to write.
    :param data: Its new content.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temp.open("wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        temp.replace(path)
    except BaseException:
        with contextlib.suppress(OSError):
            temp.unlink()
        raise


def _read_json(path: Path) -> Any:
    """Return a JSON file's content, or None when it does not exist."""
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return None
    return loads(raw)


class PresetStore:
    """Bundled and user presets, favourites and display settings."""

    def __init__(self, root: Path, logger: logging.Logger, bundled: Path | None = None) -> None:
        """
        Initialize the store; call load before use.

        :param root: The folder for user data, under the server's storage path.
        :param logger: The provider's logger.
        :param bundled: The folder of read-only bundled presets.
        """
        self.root = root
        self.preset_dir = root / "presets"
        self.bundled_dir = bundled or BUNDLED_DIR
        self.logger = logger.getChild("presets")
        self._lock = asyncio.Lock()
        self._bundled: dict[str, tuple[dict[str, Any], Path]] = {}
        self._index: dict[str, dict[str, Any]] = {}
        self._favourites: dict[str, list[str]] = {}
        self._displays: dict[str, dict[str, Any]] = {}
        self._broken: set[str] = set()

    @property
    def index_path(self) -> Path:
        """Return the file of user preset ownership and metadata."""
        return self.root / "index.json"

    @property
    def favourites_path(self) -> Path:
        """Return the file of favourites per user."""
        return self.root / "favourites.json"

    @property
    def displays_path(self) -> Path:
        """Return the file of settings per display."""
        return self.root / "displays.json"

    async def load(self) -> None:
        """Read the bundled presets and the stored user data."""
        async with self._lock:
            await asyncio.to_thread(self._load)

    def _load(self) -> None:
        """Read everything from disk; an unreadable file leaves its part read-only."""
        self._bundled = {}
        for path in sorted(self.bundled_dir.glob(f"*{SUFFIX}")):
            if path.name.startswith("."):
                continue
            preset_id = BUNDLED_PREFIX + path.name.removesuffix(SUFFIX)
            try:
                self._bundled[preset_id] = (preset_meta(loads(path.read_bytes())), path)
            except (OSError, JSONDecodeError, StoreError) as err:
                self.logger.warning("Skipped bundled preset %s: %s", path.name, err)
        for name, path in (
            ("index", self.index_path),
            ("favourites", self.favourites_path),
            ("displays", self.displays_path),
        ):
            try:
                data = _read_json(path)
            except (OSError, JSONDecodeError) as err:
                self.logger.error("Cannot read %s, keeping it read-only: %s", path, err)  # noqa: TRY400
                self._broken.add(name)
                continue
            if data is None:
                continue
            if not isinstance(data, dict):
                self.logger.error("Unexpected content in %s, keeping it read-only", path)
                self._broken.add(name)
                continue
            if name == "index":
                self._index = {k: v for k, v in data.items() if isinstance(v, dict)}
            elif name == "favourites":
                self._favourites = {k: v for k, v in data.items() if isinstance(v, list)}
            else:
                self._displays = {k: v for k, v in data.items() if isinstance(v, dict)}
        self.logger.debug(
            "Loaded %d bundled and %d user presets", len(self._bundled), len(self._index)
        )

    def _writable(self, part: str) -> None:
        """Refuse to overwrite a file that could not be read at start."""
        if part in self._broken:
            raise StoreError(
                "storage",
                f"The stored {part} could not be read at start; fix or remove the file "
                f"under {self.root} and reload the provider",
            )

    def _summary(self, preset_id: str, actor: Actor) -> dict[str, Any]:
        """Return the list entry of one preset."""
        favourite = preset_id in self._favourites.get(actor.user_id, [])
        if preset_id in self._bundled:
            return {
                "id": preset_id,
                "source": "bundled",
                "meta": self._bundled[preset_id][0],
                "owner": None,
                "created": None,
                "updated": None,
                "editable": False,
                "favourite": favourite,
            }
        entry = self._index[preset_id]
        return {
            "id": preset_id,
            "source": "user",
            "meta": entry["meta"],
            "owner": {"id": entry["owner_id"], "name": entry["owner_name"]},
            "created": entry["created"],
            "updated": entry["updated"],
            "editable": self._may_edit(entry, actor),
            "favourite": favourite,
        }

    @staticmethod
    def _may_edit(entry: dict[str, Any], actor: Actor) -> bool:
        """Return whether a user may change or delete a user preset."""
        return actor.admin or entry.get("owner_id") == actor.user_id

    def _favourite_ids(self, actor: Actor) -> list[str]:
        """Return a user's favourites that still exist."""
        return [
            preset_id
            for preset_id in self._favourites.get(actor.user_id, [])
            if preset_id in self._bundled or preset_id in self._index
        ]

    def list_presets(self, actor: Actor) -> dict[str, Any]:
        """
        Return every preset's summary and the user's favourites.

        :param actor: The user asking.
        """
        ids = [*self._bundled, *sorted(self._index, key=lambda k: self._index[k]["created"])]
        return {
            "presets": [self._summary(preset_id, actor) for preset_id in ids],
            "favourites": self._favourite_ids(actor),
        }

    async def get(self, actor: Actor, preset_id: Any) -> dict[str, Any]:
        """
        Return a preset's summary with its body.

        :param actor: The user asking.
        :param preset_id: The preset's id.
        :raises StoreError: If there is no such preset or it cannot be read.
        """
        path = self._path(preset_id)
        try:
            body = await asyncio.to_thread(lambda: loads(path.read_bytes()))
        except (OSError, JSONDecodeError) as err:
            self.logger.error("Cannot read preset %s: %s", preset_id, err)  # noqa: TRY400
            raise StoreError("storage", "The preset could not be read from storage") from err
        return {**self._summary(preset_id, actor), "preset": body}

    def _path(self, preset_id: Any) -> Path:
        """Return the file of an existing preset."""
        if isinstance(preset_id, str):
            if preset_id in self._bundled:
                return self._bundled[preset_id][1]
            if preset_id in self._index:
                return self.preset_dir / (preset_id.removeprefix(USER_PREFIX) + SUFFIX)
        raise StoreError("not_found", "No such preset")

    async def save(self, actor: Actor, preset_id: Any, body: Any) -> dict[str, Any]:
        """
        Create a user preset, or replace one the user may edit.

        :param actor: The user saving.
        :param preset_id: The preset to replace, or None to create one.
        :param body: The preset.
        :raises StoreError: If the preset is invalid, not the user's, or storage fails.
        """
        raw, meta = encode_preset(body)
        async with self._lock:
            self._writable("index")
            now = int(time.time())
            if preset_id is None:
                if len(self._index) >= MAX_USER_PRESETS:
                    raise StoreError("limit", f"The server holds {MAX_USER_PRESETS} presets")
                preset_id = USER_PREFIX + unique_slug(slug(meta["name"]), self._taken_slugs())
                previous = None
                entry = {
                    "owner_id": actor.user_id,
                    "owner_name": actor.name,
                    "created": now,
                    "updated": now,
                    "meta": meta,
                }
            else:
                self._check_editable(actor, preset_id)
                previous = self._index[preset_id]
                entry = {**previous, "updated": now, "meta": meta}
            path = self.preset_dir / (preset_id.removeprefix(USER_PREFIX) + SUFFIX)
            index = {**self._index, preset_id: entry}
            await self._store(lambda: self._write_preset(path, raw, index, created=not previous))
            self._index = index
            return self._summary(preset_id, actor)

    def _taken_slugs(self) -> set[str]:
        """Return the id slugs of every user and bundled preset, in any case."""
        ids = [
            *(k.removeprefix(USER_PREFIX) for k in self._index),
            *(k.removeprefix(BUNDLED_PREFIX) for k in self._bundled),
        ]
        return {k.lower() for k in ids}

    def _check_editable(self, actor: Actor, preset_id: Any) -> None:
        """Refuse a change to a bundled, missing or someone else's preset."""
        if isinstance(preset_id, str) and preset_id in self._bundled:
            raise StoreError("read_only", "Bundled presets are read-only; save a copy instead")
        if not isinstance(preset_id, str) or preset_id not in self._index:
            raise StoreError("not_found", "No such preset")
        if not self._may_edit(self._index[preset_id], actor):
            raise StoreError("forbidden", "Only its author or an administrator may change it")

    def _write_preset(
        self, path: Path, raw: bytes, index: dict[str, Any], *, created: bool
    ) -> None:
        """Write a preset and then the index; on failure, put the old preset back."""
        old = None if created else path.read_bytes()
        write_atomic(path, raw)
        try:
            write_atomic(self.index_path, dumps(index))
        except OSError:
            with contextlib.suppress(OSError):
                if old is None:
                    path.unlink()
                else:
                    write_atomic(path, old)
            raise

    async def delete(self, actor: Actor, preset_id: Any) -> None:
        """
        Delete a user preset the user may edit.

        :param actor: The user deleting.
        :param preset_id: The preset's id.
        :raises StoreError: If it is bundled, not the user's, or storage fails.
        """
        async with self._lock:
            self._writable("index")
            self._check_editable(actor, preset_id)
            index = {k: v for k, v in self._index.items() if k != preset_id}
            path = self.preset_dir / (preset_id.removeprefix(USER_PREFIX) + SUFFIX)

            def remove() -> None:
                write_atomic(self.index_path, dumps(index))
                with contextlib.suppress(FileNotFoundError):
                    path.unlink()

            await self._store(remove)
            self._index = index

    async def set_favourite(self, actor: Actor, preset_id: Any, favourite: Any) -> list[str]:
        """
        Add a preset to the user's favourites or remove it.

        :param actor: The user.
        :param preset_id: The preset's id.
        :param favourite: Whether it is a favourite.
        :raises StoreError: If the arguments are invalid or storage fails.
        """
        if not isinstance(favourite, bool):
            raise StoreError("bad_request", "favourite must be true or false")
        async with self._lock:
            self._writable("favourites")
            current = self._favourite_ids(actor)
            if favourite:
                if preset_id not in self._bundled and preset_id not in self._index:
                    raise StoreError("not_found", "No such preset")
                if preset_id not in current:
                    if len(current) >= MAX_FAVOURITES:
                        raise StoreError("limit", f"Up to {MAX_FAVOURITES} favourites")
                    current = [*current, preset_id]
            else:
                current = [k for k in current if k != preset_id]
            favourites = {**self._favourites, actor.user_id: current}
            await self._store(lambda: write_atomic(self.favourites_path, dumps(favourites)))
            self._favourites = favourites
            return current

    def preset_names(self) -> list[tuple[str, str]]:
        """Return the id and name of each bundled preset, then of each user preset by name."""
        bundled = [(pid, str(meta.get("name") or pid)) for pid, (meta, _) in self._bundled.items()]
        users = sorted(
            ((pid, str(entry["meta"].get("name") or pid)) for pid, entry in self._index.items()),
            key=lambda preset: preset[1].casefold(),
        )
        return [*bundled, *users]

    def _chosen(self, display_id: str) -> dict[str, Any]:
        """Return the settings a display chose itself."""
        stored = self._displays.get(display_id, {})
        return {key: stored[key] for key in DISPLAY_DEFAULTS if key in stored}

    def display(self, display_id: Any, defaults: dict[str, Any] | None = None) -> dict[str, Any]:
        """
        Return a display's settings, with defaults for those it never chose.

        :param display_id: The id the display chose for itself.
        :param defaults: The server-wide defaults, beneath the display's own choices.
        :raises StoreError: If the id is invalid.
        """
        _check_display_id(display_id)
        return {**DISPLAY_DEFAULTS, **(defaults or {}), **self._chosen(display_id)}

    async def set_display(
        self, display_id: Any, changes: Any, defaults: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """
        Change some of a display's settings and return all of them.

        :param display_id: The id the display chose for itself.
        :param changes: The settings to change.
        :param defaults: The server-wide defaults, beneath the display's own choices.
        :raises StoreError: If a setting is invalid or storage fails.
        """
        _check_display_id(display_id)
        async with self._lock:
            self._writable("displays")
            display_settings(self.display(display_id), changes)
            chosen = {**self._chosen(display_id), **changes}
            displays = {
                **{k: v for k, v in self._displays.items() if k != display_id},
                display_id: {**chosen, "seen": int(time.time())},
            }
            while len(displays) > MAX_DISPLAYS:
                oldest = min(displays, key=lambda k: displays[k].get("seen", 0))
                del displays[oldest]
            await self._store(lambda: write_atomic(self.displays_path, dumps(displays)))
            self._displays = displays
            return self.display(display_id, defaults)

    async def reset_display(
        self, display_id: Any, names: Any, defaults: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """
        Forget some settings a display chose, so it gets the defaults again, and return all of them.

        :param display_id: The id the display chose for itself.
        :param names: The settings to forget.
        :param defaults: The server-wide defaults, beneath the display's own choices.
        :raises StoreError: If a name is unknown or storage fails.
        """
        _check_display_id(display_id)
        if not isinstance(names, list) or not all(
            isinstance(name, str) and name in DISPLAY_DEFAULTS for name in names
        ):
            raise StoreError("bad_request", "settings must list display setting names")
        async with self._lock:
            self._writable("displays")
            stored = self._displays.get(display_id)
            if stored is None or not any(name in stored for name in names):
                return self.display(display_id, defaults)
            kept = {k: v for k, v in stored.items() if k not in names}
            displays = {**self._displays, display_id: {**kept, "seen": int(time.time())}}
            await self._store(lambda: write_atomic(self.displays_path, dumps(displays)))
            self._displays = displays
            return self.display(display_id, defaults)

    async def _store(self, write: Callable[[], None]) -> None:
        """Run a write in a worker thread, turning a disk failure into a storage error."""
        try:
            await asyncio.to_thread(write)
        except OSError as err:
            self.logger.error("Preset storage failed under %s: %s", self.root, err)  # noqa: TRY400
            raise StoreError("storage", "Saving to the server failed; nothing was saved") from err


def _check_display_id(display_id: Any) -> None:
    """Refuse a display id that is not a short opaque token."""
    if not isinstance(display_id, str) or not DISPLAY_ID.fullmatch(display_id):
        raise StoreError("bad_request", "display_id must be 1 to 64 letters, digits or _.:-")
