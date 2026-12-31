"""Tests of the provider, loaded by a real server."""

import re
from typing import Any, cast

from music_assistant_models.enums import ProviderTier
from orjson import loads
from physualizer.config import FLAG_PREFIX, FLAGS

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
    assert set(entries) == {FLAG_PREFIX + name for name in FLAGS} == set(texts)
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
    assert provider._relay.flags() == {"imported_shaders": True, "debug_hud": False}


def test_flags_match_web_app() -> None:
    """The settings cover the web app's flags apart from the choice of audio feed."""
    source = (REPOSITORY / "web" / "src" / "flags.ts").read_text()
    block = source.split("FLAG_DEFINITIONS = {", 1)[1].split("} as const", 1)[0]
    names = set(re.findall(r"^  ([a-z_0-9]+): \{", block, re.MULTILINE))
    assert set(FLAGS) == names - {"feed_physualizer", "feed_milkdrop"}
