"""The preset store on disk: structure checks, ownership, favourites, displays and failures."""

import json
import logging
from pathlib import Path
from typing import Any

import pytest
from orjson import dumps
from physualizer.store import (
    BUNDLED_DIR,
    DISPLAY_DEFAULTS,
    MAX_PRESET_BYTES,
    SUPPORTED_FORMAT,
    Actor,
    PresetStore,
    StoreError,
    preset_meta,
    slug,
)

FIXTURES = json.loads((Path(__file__).parent / "fixtures" / "protocol_v2.json").read_text())
PRESETS = FIXTURES["presets"]
CLIENT = {entry["name"]: entry["message"] for entry in FIXTURES["client"]}
SERVER = {entry["name"]: entry["message"] for entry in FIXTURES["server"]}
ADA = Actor("a" * 32, "Ada", admin=False)
BOB = Actor("b" * 32, "Bob", admin=False)
ADMIN = Actor("c" * 32, "Admin", admin=True)
PRESET = CLIENT["presets create"]["preset"]


@pytest.fixture
async def store(tmp_path: Path) -> PresetStore:
    """Return a loaded store with the provider's bundled presets."""
    store = PresetStore(tmp_path / "physualizer", logging.getLogger("test"))
    await store.load()
    return store


def test_limits_match_fixtures() -> None:
    """The server and the web client agree on the format and size limit."""
    assert PRESETS["supported_format"] == SUPPORTED_FORMAT
    assert PRESETS["max_bytes"] == MAX_PRESET_BYTES
    assert PRESETS["display_defaults"] == DISPLAY_DEFAULTS


@pytest.mark.parametrize("entry", PRESETS["valid"], ids=lambda entry: entry["name"])
def test_valid_presets(entry: dict[str, Any]) -> None:
    """A structurally valid preset yields its metadata."""
    assert preset_meta(entry["preset"]) == entry["meta"]


@pytest.mark.parametrize("entry", PRESETS["invalid"], ids=lambda entry: entry["name"])
def test_invalid_presets(entry: dict[str, Any]) -> None:
    """A preset without a supported format and a name is refused with a code."""
    with pytest.raises(StoreError) as err:
        preset_meta(entry["preset"])
    assert err.value.code == entry["code"]


async def test_display_server_defaults(store: PresetStore) -> None:
    """Server defaults fill only what a display never chose, and saving never stores them."""
    defaults = {"mode": "timer", "timer_seconds": 30, "last_preset_id": "bundled:demo"}
    assert store.display("wall-1", defaults) == {**DISPLAY_DEFAULTS, **defaults}
    saved = await store.set_display("wall-1", {"sync_offset_ms": 20, "mode": "manual"}, defaults)
    assert saved == {**DISPLAY_DEFAULTS, **defaults, "sync_offset_ms": 20, "mode": "manual"}
    later = {"mode": "track", "timer_seconds": 90, "last_preset_id": None}
    assert store.display("wall-1", later) == {
        **DISPLAY_DEFAULTS,
        "timer_seconds": 90,
        "sync_offset_ms": 20,
        "mode": "manual",
    }
    stored = json.loads(store.displays_path.read_text())["wall-1"]
    assert set(stored) == {"sync_offset_ms", "mode", "seen"}


async def test_older_display_rows_keep_every_choice(tmp_path: Path) -> None:
    """Rows written before server defaults keep every stored field as the display's own."""
    root = tmp_path / "data"
    root.mkdir()
    legacy = {**DISPLAY_DEFAULTS, "last_preset_id": "bundled:demo", "seen": 1}
    (root / "displays.json").write_bytes(dumps({"wall-1": legacy}))
    store = PresetStore(root, logging.getLogger("test"))
    await store.load()
    defaults = {"mode": "timer", "favourites_only": True, "last_preset_id": "bundled:other"}
    expected = {**DISPLAY_DEFAULTS, "last_preset_id": "bundled:demo"}
    assert store.display("wall-1", defaults) == expected
    assert await store.set_display("wall-1", {"sync_offset_ms": 20}, defaults) == {
        **expected,
        "sync_offset_ms": 20,
    }


async def test_reset_display(store: PresetStore) -> None:
    """Resetting forgets only the named choices, so the display follows the defaults again."""
    defaults = {"mode": "timer", "timer_seconds": 30, "last_preset_id": "bundled:demo"}
    await store.set_favourite(ADA, "bundled:demo", favourite=True)
    await store.set_display("wall-1", CLIENT["display set"]["settings"], defaults)
    names = CLIENT["display reset"]["settings"]
    assert await store.reset_display("wall-1", names, defaults) == {
        **DISPLAY_DEFAULTS,
        **defaults,
        "sync_offset_ms": -40,
        "player_id": "kitchen",
    }
    stored = json.loads(store.displays_path.read_text())["wall-1"]
    assert set(stored) == {"sync_offset_ms", "player_id", "seen"}
    assert store.list_presets(ADA)["favourites"] == ["bundled:demo"]
    assert await store.reset_display("wall-2", names, defaults) == {**DISPLAY_DEFAULTS, **defaults}
    assert "wall-2" not in json.loads(store.displays_path.read_text())
    for display_id, bad in (
        ("bad id", []),
        ("wall-1", ["colour"]),
        ("wall-1", "mode"),
        ("wall-1", [1]),
    ):
        with pytest.raises(StoreError) as err:
            await store.reset_display(display_id, bad)
        assert err.value.code == "bad_request"


async def test_reset_older_display_rows(tmp_path: Path) -> None:
    """Rows written before server defaults follow the defaults once reset."""
    root = tmp_path / "data"
    root.mkdir()
    legacy = {**DISPLAY_DEFAULTS, "sync_offset_ms": 20, "last_preset_id": "bundled:demo", "seen": 1}
    (root / "displays.json").write_bytes(dumps({"wall-1": legacy}))
    store = PresetStore(root, logging.getLogger("test"))
    await store.load()
    defaults = {"mode": "timer", "favourites_only": True, "last_preset_id": "bundled:other"}
    names = CLIENT["display reset"]["settings"]
    assert await store.reset_display("wall-1", names, defaults) == {
        **DISPLAY_DEFAULTS,
        **defaults,
        "sync_offset_ms": 20,
    }


async def test_preset_names(store: PresetStore) -> None:
    """Start preset choices list the bundled presets first, then user presets by name."""
    await store.save(ADA, None, {**PRESET, "meta": {**PRESET["meta"], "name": "zeta"}})
    await store.save(ADA, None, {**PRESET, "meta": {**PRESET["meta"], "name": "Alpha"}})
    names = [name for _, name in store.preset_names()]
    assert names == ["Demo", "Alpha", "zeta"]


async def test_bundled_presets(store: PresetStore) -> None:
    """Bundled presets are listed by file stem and are read-only."""
    listing = store.list_presets(ADA)
    demo = SERVER["result list"]["data"]["presets"][0]
    assert listing["presets"][0] == {**demo, "favourite": False}
    assert (await store.get(ADA, "bundled:demo"))["preset"]["meta"]["name"] == "Demo"
    for attempt in (store.save(ADMIN, "bundled:demo", PRESET), store.delete(ADMIN, "bundled:demo")):
        with pytest.raises(StoreError) as err:
            await attempt
        assert err.value.code == "read_only"
    assert sorted(path.name for path in store.bundled_dir.iterdir()) == ["demo.physualizer.json"]


async def test_shipped_presets(tmp_path: Path) -> None:
    """Every preset the provider ships loads as a read-only bundled preset."""
    store = PresetStore(tmp_path / "physualizer", logging.getLogger("test"), BUNDLED_DIR)
    await store.load()
    listed = [p["id"] for p in store.list_presets(ADA)["presets"]]
    shipped = sorted(BUNDLED_DIR.glob("*.physualizer.json"))
    assert shipped
    assert listed == [f"bundled:{path.name.removesuffix('.physualizer.json')}" for path in shipped]


async def test_ownership(store: PresetStore, tmp_path: Path) -> None:
    """Anyone creates; the author and admins edit and delete; others may not."""
    created = await store.save(ADA, None, PRESET)
    preset_id = created["id"]
    assert preset_id.startswith("user:")
    assert created["owner"] == {"id": ADA.user_id, "name": "Ada"}
    assert created["editable"] is True
    assert store.list_presets(BOB)["presets"][-1]["editable"] is False
    for attempt in (store.save(BOB, preset_id, PRESET), store.delete(BOB, preset_id)):
        with pytest.raises(StoreError) as err:
            await attempt
        assert err.value.code == "forbidden"
    renamed = {**PRESET, "meta": {**PRESET["meta"], "name": "Renamed"}}
    updated = await store.save(ADMIN, preset_id, renamed)
    assert updated["meta"]["name"] == "Renamed"
    assert updated["owner"]["name"] == "Ada"
    assert (await store.get(BOB, preset_id))["preset"] == renamed

    reloaded = PresetStore(store.root, logging.getLogger("test"))
    await reloaded.load()
    assert reloaded.list_presets(ADA)["presets"][-1]["meta"]["name"] == "Renamed"
    stored = (
        tmp_path
        / "physualizer"
        / "presets"
        / (preset_id.removeprefix("user:") + ".physualizer.json")
    )
    assert json.loads(stored.read_text()) == renamed
    assert ADA.user_id not in stored.read_text()

    await store.delete(ADA, preset_id)
    assert not stored.exists()
    with pytest.raises(StoreError) as err:
        await store.get(ADA, preset_id)
    assert err.value.code == "not_found"


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("Neon Tunnel", "neon-tunnel"),
        ("  Café  Crème!! ", "cafe-creme"),
        ("Tube Guy (custom)", "tube-guy-custom"),
        ("★★★", "preset"),
        ("", "preset"),
        ("word " * 30, "-".join(["word"] * 9)),
        ("x" * 80, "x" * 48),
    ],
)
def test_slug(name: str, expected: str) -> None:
    """A new preset's id is a short, readable form of its name."""
    assert slug(name) == expected


async def test_readable_ids(store: PresetStore) -> None:
    """New ids follow the name, number clashes with user and bundled ids, and never change."""
    first = await store.save(ADA, None, PRESET)
    second = await store.save(BOB, None, PRESET)
    assert first["id"] == "user:neon-tunnel"
    assert second["id"] == "user:neon-tunnel-2"
    demo = {**PRESET, "meta": {**PRESET["meta"], "name": "DEMO"}}
    assert (await store.save(ADA, None, demo))["id"] == "user:demo-2"
    renamed = {**PRESET, "meta": {**PRESET["meta"], "name": "Something Else"}}
    assert (await store.save(ADA, first["id"], renamed))["id"] == first["id"]
    await store.delete(BOB, second["id"])
    assert (await store.save(ADA, None, PRESET))["id"] == "user:neon-tunnel-2"
    long_name = {**PRESET, "meta": {**PRESET["meta"], "name": "y" * 80}}
    await store.save(ADA, None, long_name)
    assert (await store.save(ADA, None, long_name))["id"] == "user:" + "y" * 46 + "-2"


async def test_random_ids_keep_working(store: PresetStore) -> None:
    """Presets saved under the older random ids still load, update and delete."""
    legacy_id = "user:0123456789abcdef0123456789abcdef"
    store.preset_dir.mkdir(parents=True)
    (store.preset_dir / f"{legacy_id.removeprefix('user:')}.physualizer.json").write_bytes(
        dumps(PRESET)
    )
    entry = {"owner_id": ADA.user_id, "owner_name": "Ada", "created": 1, "updated": 1}
    store.index_path.write_bytes(dumps({legacy_id: {**entry, "meta": preset_meta(PRESET)}}))
    await store.load()
    assert (await store.get(ADA, legacy_id))["preset"] == PRESET
    assert (await store.save(ADA, legacy_id, PRESET))["id"] == legacy_id
    await store.delete(ADA, legacy_id)
    assert store.list_presets(ADA)["presets"][-1]["id"] == "bundled:demo"


async def test_size_limit(store: PresetStore) -> None:
    """A preset over 256 KiB is refused before anything is written."""
    big = {**PRESET, "blob": "x" * MAX_PRESET_BYTES}
    with pytest.raises(StoreError) as err:
        await store.save(ADA, None, big)
    assert err.value.code == "too_large"
    assert not store.root.exists()


async def test_favourites(store: PresetStore) -> None:
    """Favourites are per user and only name presets that exist."""
    created = await store.save(ADA, None, PRESET)
    assert await store.set_favourite(ADA, "bundled:demo", favourite=True) == ["bundled:demo"]
    assert await store.set_favourite(ADA, created["id"], favourite=True) == [
        "bundled:demo",
        created["id"],
    ]
    assert store.list_presets(BOB)["favourites"] == []
    await store.delete(ADA, created["id"])
    listing = store.list_presets(ADA)
    assert listing["favourites"] == ["bundled:demo"]
    assert listing["presets"][0]["favourite"] is True
    assert await store.set_favourite(ADA, "bundled:demo", favourite=False) == []
    with pytest.raises(StoreError) as err:
        await store.set_favourite(ADA, "bundled:nothing", favourite=True)
    assert err.value.code == "not_found"


async def test_displays(store: PresetStore) -> None:
    """Display settings start at the defaults and keep validated changes."""
    assert store.display("wall-1") == DISPLAY_DEFAULTS
    settings = CLIENT["display set"]["settings"]
    assert (
        await store.set_display("wall-1", settings) == SERVER["result display"]["data"]["settings"]
    )
    assert await store.set_display("wall-1", {"sync_offset_ms": 10}) == {
        **settings,
        "sync_offset_ms": 10,
    }
    assert store.display("wall-2") == DISPLAY_DEFAULTS
    for display_id, changes in (
        ("bad id", {}),
        ("x" * 65, {}),
        ("wall-1", {"mode": "loop"}),
        ("wall-1", {"timer_seconds": 1}),
        ("wall-1", {"favourites_only": 1}),
        ("wall-1", {"sync_offset_ms": True}),
        ("wall-1", {"colour": "red"}),
        ("wall-1", []),
    ):
        with pytest.raises(StoreError) as err:
            await store.set_display(display_id, changes)
        assert err.value.code == "bad_request"


async def test_storage_failure_saves_nothing(tmp_path: Path) -> None:
    """When the disk refuses a write, the request fails and the store is unchanged."""
    blocked = tmp_path / "blocked"
    blocked.write_text("a file where the folder should be")
    store = PresetStore(blocked / "physualizer", logging.getLogger("test"))
    await store.load()
    with pytest.raises(StoreError) as err:
        await store.save(ADA, None, PRESET)
    assert err.value.code == "storage"
    assert [p["source"] for p in store.list_presets(ADA)["presets"]] == ["bundled"]
    with pytest.raises(StoreError):
        await store.set_display("wall-1", {"mode": "timer"})
    assert store.display("wall-1") == DISPLAY_DEFAULTS


async def test_index_failure_restores_preset(
    store: PresetStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If the index cannot be written after the preset, the old preset is put back."""
    created = await store.save(ADA, None, PRESET)
    path = store.preset_dir / (created["id"].removeprefix("user:") + ".physualizer.json")
    before = path.read_bytes()
    index_before = store.index_path.read_bytes()
    original = Path.replace

    def refuse_index(self: Path, target: Path) -> Path:
        if Path(target) == store.index_path:
            raise OSError(28, "No space left on device")
        return original(self, target)

    monkeypatch.setattr(Path, "replace", refuse_index)
    renamed = {**PRESET, "meta": {**PRESET["meta"], "name": "Lost"}}
    with pytest.raises(StoreError) as err:
        await store.save(ADA, created["id"], renamed)
    assert err.value.code == "storage"
    with pytest.raises(StoreError):
        await store.save(ADA, None, PRESET)
    monkeypatch.undo()
    assert path.read_bytes() == before
    assert store.index_path.read_bytes() == index_before
    assert len(list(store.preset_dir.glob("*.physualizer.json"))) == 1
    assert not list(store.root.rglob("*.tmp"))
    assert store.list_presets(ADA)["presets"][-1]["meta"]["name"] == PRESET["meta"]["name"]


async def test_unreadable_index_is_never_overwritten(tmp_path: Path) -> None:
    """A corrupt index keeps user presets read-only instead of losing them."""
    root = tmp_path / "physualizer"
    root.mkdir()
    (root / "index.json").write_text("{not json")
    store = PresetStore(root, logging.getLogger("test"))
    await store.load()
    with pytest.raises(StoreError) as err:
        await store.save(ADA, None, PRESET)
    assert err.value.code == "storage"
    assert (root / "index.json").read_text() == "{not json"
    assert await store.set_favourite(ADA, "bundled:demo", favourite=True) == ["bundled:demo"]


async def test_hidden_bundled_files_are_ignored(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Hidden files such as macOS resource forks are not read as presets."""
    bundled = tmp_path / "bundled"
    bundled.mkdir()
    (bundled / "good.physualizer.json").write_bytes(dumps({"format": 1, "meta": {"name": "G"}}))
    (bundled / "._good.physualizer.json").write_bytes(b"\x00\x05\x16\x07\xff")
    store = PresetStore(tmp_path / "data", logging.getLogger("test"), bundled)
    await store.load()
    assert [p["id"] for p in store.list_presets(ADA)["presets"]] == ["bundled:good"]
    assert "Skipped" not in caplog.text


async def test_bad_bundled_preset_is_skipped(tmp_path: Path) -> None:
    """A broken bundled file is logged and left out."""
    bundled = tmp_path / "bundled"
    bundled.mkdir()
    (bundled / "good.physualizer.json").write_bytes(dumps({"format": 1, "meta": {"name": "G"}}))
    (bundled / "bad.physualizer.json").write_text("{")
    (bundled / "future.physualizer.json").write_bytes(dumps({"format": 9, "meta": {"name": "F"}}))
    store = PresetStore(tmp_path / "data", logging.getLogger("test"), bundled)
    await store.load()
    assert [p["id"] for p in store.list_presets(ADA)["presets"]] == ["bundled:good"]
