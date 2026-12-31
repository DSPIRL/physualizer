"""
Feature flags set in the plugin settings and sent to every display.

Each flag of the web app is a three-state setting: the web app's own default, on or off.
A display applies the flags that are on or off beneath its ``flags`` address parameter.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from music_assistant_models.config_entries import ConfigEntry, ConfigValueOption
from music_assistant_models.enums import ConfigEntryType

if TYPE_CHECKING:
    from collections.abc import Callable

FLAG_PREFIX = "flag_"
DEFAULT = "default"
ON = "on"
OFF = "off"
FLAGS = (
    "beat_estimation",
    "imported_shaders",
    "legacy_milkdrop",
    "preset_store",
    "particles",
    "text_labels",
    "spectrogram",
    "hud",
    "embed_mode",
    "safe_mode",
    "flash_limiter_v2",
    "tap_sync",
    "customizer",
    "preset_browser",
    "onboarding",
    "player_picker",
    "studio",
    "studio_listen",
    "studio_guide",
    "ingress",
    "frame_feed",
    "low_power",
    "debug_hud",
)


def flag_entries() -> tuple[ConfigEntry, ...]:
    """Return the settings of the feature flags."""
    return tuple(
        ConfigEntry(
            key=FLAG_PREFIX + name,
            type=ConfigEntryType.STRING,
            default_value=DEFAULT,
            required=False,
            options=[ConfigValueOption(value) for value in (DEFAULT, ON, OFF)],
            category="advanced",
            advanced=True,
        )
        for name in FLAGS
    )


def flag_overrides(get_value: Callable[[str], Any]) -> dict[str, bool]:
    """
    Return the flags the settings turn on or off.

    :param get_value: Reads a setting's current value by key.
    """
    overrides: dict[str, bool] = {}
    for name in FLAGS:
        value = get_value(FLAG_PREFIX + name)
        if value in (ON, OFF):
            overrides[name] = value == ON
    return overrides
