"""Tests of the provider, loaded by a real server."""

import re
from typing import Any, cast

from music_assistant_models.enums import ProviderTier
from orjson import loads
from physualizer.config import FLAG_PREFIX, FLAG_SETTINGS, FLAGS, WEB_FLAG_DEFAULTS

from music_assistant.mass import MusicAssistant
from music_assistant.models.plugin import PluginProvider
from tests import DOMAIN, REPOSITORY

PROVIDER = REPOSITORY / "providers" / "physualizer"


async def test_provider_loads(mass: MusicAssistant) -> None:
    """The server loads the provider from this repository as a community provider."""
    assert mass.get_provider_manifest(DOMAIN).tier == ProviderTier.COMMUNITY


async def test_provider_instance(mass: MusicAssistant) -> None:
    """An added provider instance is a plugin provider."""
    step = await mass.config.setup_provider(DOMAIN)
    assert step.result is not None
    assert isinstance(mass.get_provider(step.result["instance_id"]), PluginProvider)


async def test_flag_settings(mass: MusicAssistant) -> None:
    """Each web flag is a three-state advanced setting with texts, sent to displays when set."""
    step = await mass.config.setup_provider(DOMAIN)
    assert step.result is not None
    instance_id = step.result["instance_id"]
    entries = {
        entry.key: entry
        for entry in await mass.config.get_provider_config_entries(instance_id)
        if entry.key.startswith(FLAG_PREFIX)
    }
    texts = loads((PROVIDER / "strings.json").read_bytes())["config_entries"]
    flag_texts = {key for key in texts if key.startswith(FLAG_PREFIX)}
    assert set(entries) == {FLAG_PREFIX + name for name in FLAGS} == flag_texts
    for key, entry in entries.items():
        assert entry.category == "advanced"
        assert entry.default_value == "default"
        assert [option.value for option in entry.options] == ["default", "on", "off"]
        assert set(texts[key]["options"]) == {"default", "on", "off"}
    provider = cast("Any", mass.get_provider(instance_id))
    assert provider._relay.flags() == {}

    await mass.config.save_provider_config(
        DOMAIN, {"flag_imported_shaders": "on", "flag_debug_hud": "off"}, instance_id
    )
    provider = cast("Any", mass.get_provider(instance_id))
    assert provider._relay.flags() == {"debug_hud": False}

    await mass.config.save_provider_config(
        DOMAIN, {"flag_server_defaults": "off", "flag_imported_shaders": "on"}, instance_id
    )
    provider = cast("Any", mass.get_provider(instance_id))
    assert provider._relay.flags() == {
        "server_defaults": False,
        "imported_shaders": True,
        "debug_hud": False,
    }


def test_flags_match_web_app() -> None:
    """The settings cover the web app's flags apart from the choice of audio feed."""
    source = (REPOSITORY / "web" / "src" / "flags.ts").read_text()
    block = source.split("FLAG_DEFINITIONS = {", 1)[1].split("} as const", 1)[0]
    names = set(re.findall(r"^  ([a-z_0-9]+): \{", block, re.MULTILINE))
    assert set(FLAGS) == names - {"feed_physualizer", "feed_milkdrop"}


async def _entries(mass: MusicAssistant, instance_id: str) -> dict[str, Any]:
    """Return a provider instance's settings by key."""
    return {
        entry.key: entry for entry in await mass.config.get_provider_config_entries(instance_id)
    }


async def test_display_default_settings(mass: MusicAssistant) -> None:
    """Plain settings lead the page, each flag shows once and developer flags are hidden."""
    step = await mass.config.setup_provider(DOMAIN)
    assert step.result is not None
    instance_id = step.result["instance_id"]
    store = cast("Any", mass.get_provider(instance_id)).store
    await store.load()
    entries = await _entries(mass, instance_id)
    texts = loads((PROVIDER / "strings.json").read_bytes())["config_entries"]
    main = ["default_preset", "switch_mode", "switch_timer", "favourites_only", "safe_mode"]
    shown = [key for key, entry in entries.items() if key in texts and not entry.hidden]
    assert shown == [*main, *FLAG_SETTINGS]
    for key in shown:
        assert texts[key]["label"]
        assert texts[key]["description"]
        assert not entries[key].advanced or key not in [*main, "low_power"]
    assert entries["show_studio"].advanced
    assert entries["show_studio"].category == "advanced"
    presets = entries["default_preset"].options
    assert [o.value for o in presets] == ["none", *(pid for pid, _ in store.preset_names())]
    assert [o.title for o in presets[1:]] == [name for _, name in store.preset_names()]
    assert len(presets) > 1
    assert entries["default_preset"].default_value == "none"
    assert [o.value for o in entries["switch_mode"].options] == ["manual", "timer", "track"]
    assert set(texts["switch_mode"]["options"]) == {"manual", "timer", "track"}
    timer = entries["switch_timer"]
    assert (timer.range, timer.depends_on, timer.depends_on_value) == (
        (5, 3600),
        "switch_mode",
        "timer",
    )
    favourites = entries["favourites_only"]
    assert (favourites.depends_on, favourites.depends_on_value_not) == ("switch_mode", "manual")
    assert entries["safe_mode"].default_value == "device"
    assert set(texts["safe_mode"]["options"]) == {"off", "device", "always"}
    provider = cast("Any", mass.get_provider(instance_id))
    assert provider._relay.flags() == {}
    assert provider._relay.defaults() == {
        "preset": None,
        "mode": "manual",
        "timer_seconds": 60,
        "favourites_only": False,
        "safe_mode": "device",
    }

    await mass.config.save_provider_config(
        DOMAIN,
        {
            "default_preset": "bundled:orbit",
            "switch_mode": "timer",
            "switch_timer": 30,
            "safe_mode": "always",
            "low_power": True,
            "show_studio": False,
            "own_shaders": True,
        },
        instance_id,
    )
    provider = cast("Any", mass.get_provider(instance_id))
    assert provider._relay.defaults() == {
        "preset": "bundled:orbit",
        "mode": "timer",
        "timer_seconds": 30,
        "favourites_only": False,
        "safe_mode": "always",
    }
    assert provider._relay.flags() == {"low_power": True, "studio": False, "imported_shaders": True}


async def test_display_defaults_turned_off(mass: MusicAssistant) -> None:
    """With server_defaults off the page shows the flags as before and sends no defaults."""
    step = await mass.config.setup_provider(DOMAIN)
    assert step.result is not None
    instance_id = step.result["instance_id"]
    await mass.config.save_provider_config(
        DOMAIN,
        {"flag_imported_shaders": "on", "show_studio": False, "safe_mode": "always"},
        instance_id,
    )
    await mass.config.save_provider_config(DOMAIN, {"flag_server_defaults": "off"}, instance_id)
    entries = await _entries(mass, instance_id)
    assert [
        key for key, entry in entries.items() if key.startswith(FLAG_PREFIX) and entry.hidden
    ] == []
    assert all(entries[key].hidden for key in ("default_preset", "safe_mode", *FLAG_SETTINGS))
    provider = cast("Any", mass.get_provider(instance_id))
    assert provider._relay.defaults() is None
    assert provider._relay.flags() == {"imported_shaders": True, "server_defaults": False}


async def test_plain_settings_start_from_their_flags(mass: MusicAssistant) -> None:
    """A flag set before the plain settings existed carries over until the setting is changed."""
    step = await mass.config.setup_provider(DOMAIN)
    assert step.result is not None
    instance_id = step.result["instance_id"]
    await mass.config.save_provider_config(
        DOMAIN, {"flag_server_defaults": "off", "flag_imported_shaders": "on"}, instance_id
    )
    await mass.config.save_provider_config(DOMAIN, {"flag_server_defaults": "default"}, instance_id)
    entries = await _entries(mass, instance_id)
    assert entries["own_shaders"].default_value is True
    assert entries["flag_imported_shaders"].hidden
    provider = cast("Any", mass.get_provider(instance_id))
    assert provider._relay.flags() == {"imported_shaders": True}
    await mass.config.save_provider_config(DOMAIN, {"own_shaders": False}, instance_id)
    provider = cast("Any", mass.get_provider(instance_id))
    assert provider._relay.flags() == {}


def test_flag_setting_defaults_match_web_app() -> None:
    """The plain settings start from the web app's own flag defaults."""
    source = (REPOSITORY / "web" / "src" / "flags.ts").read_text()
    for name, default in WEB_FLAG_DEFAULTS.items():
        found = re.search(rf"^  {name}: {{\n    default: (true|false),", source, re.MULTILINE)
        assert found is not None, name
        assert (found.group(1) == "true") is default, name
    assert set(FLAG_SETTINGS.values()) == set(WEB_FLAG_DEFAULTS)
